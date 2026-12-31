import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, lstat, realpath, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  DockerCheckoutRuntime,
  DockerCheckoutWorkspaces,
  type DockerCheckoutAllocation,
  type DockerCheckoutControlPort,
  type DockerDiskBinding,
  type DockerCheckoutStoragePort,
  type DockerEngineTransport,
} from "@hitchlet/provider-docker";
type ProvisionIdentity = DockerCheckoutAllocation["identity"];
import type {
  CapturePlan,
  CheckoutOperationFence,
  DockerNativeCheckoutVerification,
  RuntimeDockerCheckoutMaintenanceRequest,
} from "@hitchlet/contracts/internal";

type Request = RuntimeDockerCheckoutMaintenanceRequest;
type Qualify = Extract<Request, { action: "checkout.qualify" }>;
type Reclaim = Extract<Request, { action: "checkout.reclaim" }>;
type Json = Record<string, any>;
const uuid = () => randomUUID();
function stableId(text: string) {
  const b = createHash("sha256").update(text).digest().subarray(0, 16);
  b[6] = (b[6]! & 15) | 64;
  b[8] = (b[8]! & 63) | 128;
  const h = b.toString("hex");
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    h.slice(12, 16),
    h.slice(16, 20),
    h.slice(20),
  ].join("-");
}
const absent = (e: NodeJS.ErrnoException) => {
  if (e.code !== "ENOENT") throw e;
  return undefined;
};
const matches = (value: Json, labels: Record<string, string>) =>
  Object.entries(labels).every(([k, v]) => value?.[k] === v);
const label = (r: Qualify) => ({
  "io.hitchlet.checkout-verification": r.challenge.verificationId,
});
const ownership = (i: ProvisionIdentity, hash: string) => ({
  "io.hitchlet.purpose": i.purpose,
  "io.hitchlet.installation": i.installationId,
  "io.hitchlet.runtime": i.runtimeIdentityId,
  "io.hitchlet.allocation": i.allocationId,
  "io.hitchlet.generation": String(i.generation),
  "io.hitchlet.operation": i.operationId,
  "io.hitchlet.contract": hash,
});

/** Native action executing only a Controller-bound qualification or original Storage-grant scoped deletion. */
export class DockerCheckoutMaintenance {
  constructor(
    private readonly transport: DockerEngineTransport,
    private readonly root: string,
    private readonly hostMountInfo: () => Promise<string>,
  ) {}
  private async native(
    method: string,
    path: string,
    body?: unknown,
    allowed: readonly number[] = [],
  ): Promise<Json | undefined> {
    const r = await this.transport.send({
      method,
      path,
      timeoutMs: 60000,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    if (allowed.includes(r.status)) {
      await r.body?.cancel();
      return undefined;
    }
    if (!r.ok) {
      await r.body?.cancel();
      throw Error(
        "Docker checkout maintenance " + method + " failed " + r.status,
      );
    }
    const result = await r.text();
    return result ? JSON.parse(result) : {};
  }
  private async engine(id: string) {
    const r = await this.native("GET", "info");
    if (r?.ID !== id) throw Error("Docker checkout native Engine changed");
    return r;
  }
  private async unmounted(path: string) {
    const rows = await this.hostMountInfo();
    if (rows.split("\n").some((line) => line.includes(path)))
      throw Error("Docker checkout storage is still mounted");
  }
  private async rootReady() {
    await mkdir(this.root, { mode: 0o700 }).catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      },
    );
    const info = await lstat(this.root);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      (await realpath(this.root)) !== this.root
    )
      throw Error("Docker checkout storage is not private");
  }
  private async tagImage(target: CapturePlan["targets"][number]) {
    return this.native(
      "GET",
      "images/" +
        encodeURIComponent(
          "hitchlet-checkout-" + target.replicaId + ":captured",
        ) +
        "/json",
      undefined,
      [404],
    );
  }
  async qualify(r: Qualify): Promise<DockerNativeCheckoutVerification> {
    const { challenge } = r;
    if (
      challenge.installationId !== r.installationId ||
      challenge.runtimeIdentityId !== r.runtimeIdentityId ||
      challenge.nativeRuntimeId !== r.nativeEngineId
    )
      throw Error("Checkout challenge scope mismatch");
    const info = await this.engine(r.nativeEngineId),
      architecture =
        info.Architecture === "aarch64"
          ? "arm64"
          : info.Architecture === "x86_64"
            ? "amd64"
            : info.Architecture;
    const parent = await this.native(
      "GET",
      "images/" + encodeURIComponent(r.imageId) + "/json",
    );
    if (
      parent?.Id !== r.imageId ||
      parent.Os !== "linux" ||
      parent.Architecture !== architecture ||
      (architecture !== "arm64" && architecture !== "amd64")
    )
      throw Error("Checkout qualification image is unavailable");
    await this.rootReady();
    const root = join(this.root, "qualification-" + challenge.verificationId);
    await mkdir(root, { mode: 0o700 }); // Never reuse an unknown prior challenge.
    const blank = join(root, "blank");
    await mkdir(blank, { mode: 0o555 });
    const networkName = "hitchlet-checkout-qualify-" + challenge.verificationId;
    const boxes = new Map<string, Record<string, string>>(),
      volumes = new Map<string, Record<string, string>>();
    const images = new Map<string, string | undefined>();
    const receipt: DockerNativeCheckoutVerification["combinations"] = [];
    let primary: unknown;
    const cleanup = async () => {
      for (const [name, labels] of [...boxes].reverse()) {
        const current = await this.native(
          "GET",
          "containers/" + encodeURIComponent(name) + "/json",
          undefined,
          [404],
        );
        if (current) {
          if (!matches(current.Config?.Labels, labels))
            throw Error("Qualification container ownership changed");
          await this.native(
            "DELETE",
            "containers/" +
              encodeURIComponent(current.Id) +
              "?force=true&v=false",
          );
        }
        if (
          await this.native(
            "GET",
            "containers/" + encodeURIComponent(name) + "/json",
            undefined,
            [404],
          )
        )
          throw Error("Qualification container still exists");
      }
      for (const [name, labels] of [...volumes].reverse()) {
        const p = "volumes/" + encodeURIComponent(name),
          v = await this.native("GET", p, undefined, [404]);
        if (v) {
          if (!matches(v.Labels, labels))
            throw Error("Qualification volume ownership changed");
          await this.native("DELETE", p);
        }
        if (await this.native("GET", p, undefined, [404]))
          throw Error("Qualification volume still exists");
      }
      for (const [tag, expected] of images) {
        const path = "images/" + encodeURIComponent(tag) + "/json",
          i = await this.native("GET", path, undefined, [404]);
        if (i) {
          if (
            expected === undefined ||
            i.Id !== expected ||
            typeof i.Config?.Labels?.["io.hitchlet.checkout-capture"] !==
              "string"
          )
            throw Error("Qualification image custody unknown");
          await this.native("DELETE", "images/" + encodeURIComponent(tag));
        }
        if (await this.native("GET", path, undefined, [404]))
          throw Error("Qualification image still exists");
      }
      const net = await this.native(
        "GET",
        "networks/" + networkName,
        undefined,
        [404],
      );
      if (net) {
        if (
          !matches(net.Labels, label(r)) ||
          Object.keys(net.Containers ?? {}).length
        )
          throw Error("Qualification bridge custody changed");
        await this.native("DELETE", "networks/" + net.Id);
      }
      if (await this.native("GET", "networks/" + networkName, undefined, [404]))
        throw Error("Qualification bridge still exists");
      await this.unmounted(root);
      await rm(root, { recursive: true, force: false });
      if (await lstat(root).catch(absent))
        throw Error("Qualification storage remains");
    };
    try {
      const created = await this.native("POST", "networks/create", {
        Name: networkName,
        Driver: "bridge",
        Internal: false,
        EnableIPv6: false,
        Labels: label(r),
      });
      const networkId = created?.Id;
      if (typeof networkId !== "string")
        throw Error("Qualification native bridge absent");
      const ws = new DockerCheckoutWorkspaces(
        root,
        async (_f, w) => {
          const vol = await this.native(
            "GET",
            "volumes/" + w.volumeName,
            undefined,
            [404],
          );
          if (vol?.Mountpoint) await this.unmounted(vol.Mountpoint);
          await this.unmounted(
            join(root, "branches", _f.allocationId + "-" + w.slotId),
          );
        },
        async (_f, w) => {
          if (
            await this.native("GET", "volumes/" + w.volumeName, undefined, [
              404,
            ])
          )
            throw Error("Qualification volume exists");
        },
      );
      const store: DockerCheckoutStoragePort = {
        inspectWorkspace: ws.inspectWorkspace.bind(ws),
        prepareWorkspace: ws.prepareWorkspace.bind(ws),
        protectWorkspace: ws.protectWorkspace.bind(ws),
        protectSystem: async (_f, t, _point, imageId, logicalBytes) => {
          const i = await this.tagImage(t),
            tag = "hitchlet-checkout-" + t.replicaId + ":captured";
          if (i?.Id !== imageId || i.Size !== logicalBytes)
            throw Error("Qualification retained image changed");
          images.set(tag, imageId);
          return { evidenceId: uuid() };
        },
      };
      const create = async (
        disks: DockerDiskBinding,
        f: CheckoutOperationFence,
        command: string,
      ) => {
        const identity: ProvisionIdentity = {
          installationId: r.installationId,
          runtimeIdentityId: r.runtimeIdentityId,
          connectionRevisionId: challenge.connectionRevisionId,
          operationId: f.operationId,
          allocationId: f.allocationId,
          generation: 1,
          controlVersion: 1,
          purpose: "validation",
        };
        const hash = createHash("sha256")
          .update(JSON.stringify([challenge, f, disks]))
          .digest("hex");
        const labels = { ...ownership(identity, hash), ...label(r) };
        const name = "hitchlet-checkout-qualify-" + f.allocationId;
        let allocation: DockerCheckoutAllocation | undefined;
        const points = new Map<string, string>();
        const control: DockerCheckoutControlPort = {
          async resolveCapture(next) {
            if (next.operationId !== f.operationId || !allocation)
              throw Error("Qualification capture fence changed");
            return allocation;
          },
          stopAndFence: async (a) => {
            await this.native(
              "POST",
              "containers/" + a.workloadId + "/stop?t=1",
            );
            const state = (
              await this.native("GET", "containers/" + a.workloadId + "/json")
            )?.State;
            if (!state || state.Running !== false || state.Pid !== 0)
              throw Error("Qualification stop failed");
            const id = uuid();
            points.set(id, state.FinishedAt);
            return id;
          },
          assertFenced: async (a, point) => {
            const state = (
              await this.native("GET", "containers/" + a.workloadId + "/json")
            )?.State;
            if (
              !state ||
              state.Running !== false ||
              state.Pid !== 0 ||
              state.FinishedAt !== points.get(point)
            )
              throw Error("Qualification stop changed");
          },
          ensureVolume: async (_f, request) => {
            volumes.set(request.Name, request.Labels);
            await this.native("POST", "volumes/create", request);
          },
          async assertNewBranch(next, d) {
            if (
              next.operationId !== f.operationId ||
              JSON.stringify(d) !== JSON.stringify(disks)
            )
              throw Error("Qualification branch changed");
          },
        };
        const runtime = new DockerCheckoutRuntime(
          this.transport,
          r.nativeEngineId,
          store,
          control,
        );
        const prepared = await runtime.prepareCold(f, disks, identity, hash);
        boxes.set(name, labels);
        const native = await this.native(
          "POST",
          "containers/create?name=" + name,
          {
            Image: disks.imageId,
            Entrypoint: ["/bin/sh", "-ec"],
            Cmd: [command],
            User: "1000:1000",
            Tty: true,
            Labels: labels,
            HostConfig: {
              NetworkMode: networkName,
              Mounts: prepared.mounts,
              Memory: 128 * 1024 * 1024,
              NanoCpus: 250000000,
              CapDrop: ["ALL"],
              SecurityOpt: ["no-new-privileges:true"],
              RestartPolicy: { Name: "no" },
            },
          },
        );
        const id = native?.Id;
        if (typeof id !== "string")
          throw Error("Qualification container identity unavailable");
        await this.native("POST", "containers/" + id + "/start");
        const c = await this.native("GET", "containers/" + id + "/json");
        if (
          c?.State?.Running !== true ||
          c.NetworkSettings?.Networks?.[networkName]?.NetworkID !== networkId ||
          c.HostConfig?.Memory !== 128 * 1024 * 1024 ||
          c.HostConfig?.NanoCpus !== 250000000
        )
          throw Error("Qualification native limits/network mismatch");
        for (let i = 0; i < 60; i++) {
          const logs = await this.transport.send({
            method: "GET",
            path: "containers/" + id + "/logs?stdout=true&stderr=true&tail=10",
            timeoutMs: 5000,
          });
          if (
            logs.ok &&
            (await logs.text()).includes("HITCHLET_CHECKOUT_QUALIFIED")
          )
            break;
          if (i === 59)
            throw Error("Qualification native disk readback failed");
          await delay(100);
        }
        allocation = {
          fence: f,
          identity,
          contractHash: hash,
          engineId: r.nativeEngineId,
          workloadId: id,
          nativeIds: [id],
          accessProtocol: "none",
          disks,
          branches: prepared.branches,
        };
        return { runtime, allocation, name };
      };
      const newFence = (): CheckoutOperationFence => ({
        operationId: uuid(),
        ticketId: uuid(),
        leaseId: uuid(),
        allocationId: uuid(),
        generation: 1,
        controlVersion: 1,
      });
      for (const count of [0, 2]) {
        const f = newFence(),
          mk = (
            f: CheckoutOperationFence,
            imageId: string,
            previous?: DockerDiskBinding,
            targets?: CapturePlan["targets"],
          ): DockerDiskBinding => ({
            systemVersionId: uuid(),
            imageId,
            workspaces: Array.from({ length: count }, (_, i) => ({
              slotId: previous?.workspaces[i]?.slotId ?? uuid(),
              versionId: uuid(),
              volumeName:
                "hitchlet-checkout-qualify-" + f.allocationId + "-" + i,
              target: "/workspace/" + i,
              lowerDirs: targets
                ? [
                    join(root, "replicas", targets[i + 1]!.replicaId, "upper"),
                    blank,
                  ]
                : [blank],
            })),
          });
        const disks = mk(f, r.imageId);
        const marker = "hitchlet-" + f.allocationId;
        const source = await create(
          disks,
          f,
          "echo " +
            marker +
            " >/tmp/hitchlet-checkout; " +
            disks.workspaces
              .map(
                (w, i) =>
                  "echo " +
                  marker +
                  "-" +
                  i +
                  " >" +
                  w.target +
                  "/proof; chmod " +
                  (i === 0 ? "600" : "640") +
                  " " +
                  w.target +
                  "/proof;",
              )
              .join(" ") +
            " echo HITCHLET_CHECKOUT_QUALIFIED; sleep 120",
        );
        const targets: CapturePlan["targets"] = [
          {
            slot: { kind: "system" },
            replicaId: uuid(),
            parentVersionId: disks.systemVersionId,
          },
          ...disks.workspaces.map((w) => ({
            slot: { kind: "workspace" as const, slotId: w.slotId },
            replicaId: uuid(),
            parentVersionId: w.versionId,
          })),
        ];
        const capturePlan = {
          fence: f,
          targets,
          checkoutId: uuid(),
          retainExecution: false,
        };
        images.set(
          "hitchlet-checkout-" + targets[0]!.replicaId + ":captured",
          undefined,
        );
        const stopped =
          await source.runtime.captureStoppedCheckout(capturePlan);
        const saved = await this.tagImage(targets[0]!);
        if (typeof saved?.Id !== "string")
          throw Error("Qualification captured image absent");
        const nextFence = newFence(),
          next = mk(nextFence, saved.Id, disks, targets);
        const restored = await create(
          next,
          nextFence,
          'test "$(cat /tmp/hitchlet-checkout)" = ' +
            marker +
            "; " +
            next.workspaces
              .map(
                (w, i) =>
                  'test "$(cat ' +
                  w.target +
                  '/proof)" = ' +
                  marker +
                  "-" +
                  i +
                  '; test "$(stat -c %a ' +
                  w.target +
                  '/proof)" = ' +
                  (i === 0 ? "600" : "640") +
                  "; echo next >" +
                  w.target +
                  "/proof;",
              )
              .join(" ") +
            " echo HITCHLET_CHECKOUT_QUALIFIED; sleep 120",
        );
        for (const [i, w] of next.workspaces.entries()) {
          const original = join(
            root,
            "replicas",
            targets[i + 1]!.replicaId,
            "upper",
            "proof",
          );
          if ((await readFile(original, "utf8")).trim() !== marker + "-" + i)
            throw Error("Qualification parent changed after restored write");
        }
        // Source and restore are disposable, scoped native readback has succeeded.
        const restoredDisks = stopped.disks.map((t) => ({
          replicaId: t.replicaId,
          evidenceId: uuid(),
        }));
        receipt.push({
          capabilityId: uuid(),
          evidenceId: uuid(),
          kind: "container",
          architecture,
          guestOs: "linux",
          accelerators: [],
          network: {
            isolation: "trusted",
            enforcePolicy: false,
            managedProject: false,
          },
          networkEvidenceId: uuid(),
          capturePlan,
          stopped,
          restoredDisks,
          cleanupEvidenceId: uuid(),
        });
        void restored;
      }
    } catch (error) {
      primary = error;
    }
    await cleanup();
    if (primary) throw primary;
    return {
      source: challenge,
      completionEvidenceId: uuid(),
      combinations: receipt,
    };
  }
  async reclaim(r: Reclaim): Promise<string> {
    await this.engine(r.nativeEngineId);
    await this.rootReady();
    if (r.target.slot.kind === "workspace") {
      if (
        r.system ||
        r.locationRef !==
          "docker-overlay:" +
            join(this.root, "replicas", r.target.replicaId, "upper")
      )
        throw Error("Checkout reclaim workspace locator mismatch");
      const ws = new DockerCheckoutWorkspaces(this.root, async () => {
        throw Error("Unexpected capture");
      });
      await ws.reclaimWorkspace(
        r.fence,
        r.target,
        r.stopPointId,
        r.evidenceId,
        (path) => this.unmounted(path),
      );
    } else {
      const s = r.system;
      if (
        !s ||
        r.locationRef !== "docker-image:" + s.imageId ||
        stableId(
          JSON.stringify([r.fence, r.stopPointId, r.target, s.imageId]),
        ) !== r.evidenceId
      )
        throw Error("Checkout reclaim system locator mismatch");
      const tag = "hitchlet-checkout-" + r.target.replicaId + ":captured";
      const i = await this.tagImage(r.target);
      if (i) {
        const f = r.fence;
        const fingerprint = createHash("sha256")
          .update(
            JSON.stringify([
              f.operationId,
              f.ticketId,
              f.leaseId,
              f.allocationId,
              f.generation,
              f.controlVersion,
              "system",
              r.target.parentVersionId,
              r.target.replicaId,
              r.stopPointId,
              s.workloadId,
              s.parentImageId,
            ]),
          )
          .digest("hex");
        if (
          i.Id !== s.imageId ||
          i.Config?.Labels?.["io.hitchlet.checkout-capture"] !== fingerprint
        )
          throw Error("Checkout reclaim image custody changed");
        await this.native("DELETE", "images/" + encodeURIComponent(tag));
      }
      if (await this.tagImage(r.target))
        throw Error("Checkout reclaim image still tagged");
    }
    return stableId(JSON.stringify([r.grantId, r.locationRef, r.evidenceId]));
  }
}
