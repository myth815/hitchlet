import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  lstat,
  mkdtemp,
  realpath,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  matchesCapturePlan,
  type CapturePlan,
  type CheckoutOperationFence,
} from "@hitchlet/contracts/internal";
import type {
  ProvisionIdentity,
  ProvisionPlan,
  CreateEffect,
  OwnedResource,
} from "@hitchlet/execution-contract";
import {
  DockerCheckoutRuntime,
  type DockerCheckoutAllocation,
  type DockerDiskBinding,
  type DockerWorkspaceInput,
} from "../src/docker-checkout.js";
import { DockerCheckoutWorkspaces } from "../src/docker-checkout-workspaces.js";
import {
  containerOwnership,
  DockerEngineProvider,
} from "../src/docker-provider.js";
import type { DockerEngineTransport } from "../src/docker-transport.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
function fence(): CheckoutOperationFence {
  return {
    operationId: randomUUID(),
    ticketId: randomUUID(),
    leaseId: randomUUID(),
    allocationId: randomUUID(),
    generation: 1,
    controlVersion: 1,
  };
}
const oldImage = "sha256:" + "a".repeat(64),
  savedImage = "sha256:" + "b".repeat(64),
  container = "c".repeat(64),
  engine = "fixture-engine";
const identity = (f: CheckoutOperationFence): ProvisionIdentity => ({
  installationId: "fixture-install",
  runtimeIdentityId: "fixture-runtime",
  connectionRevisionId: "fixture-connection",
  allocationId: f.allocationId,
  generation: f.generation,
  operationId: f.operationId,
  controlVersion: f.controlVersion,
  purpose: "tenant",
});
const ownershipHash = "fixture-contract";
const target = (input: DockerWorkspaceInput) => ({
  slot: { kind: "workspace" as const, slotId: input.slotId },
  parentVersionId: input.versionId,
  replicaId: randomUUID(),
});
const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });

async function fixture() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-docker-checkout-")),
  );
  roots.push(root);
  const storageRoot = join(root, "storage"),
    base = join(root, "base");
  await mkdir(storageRoot, { mode: 0o700 });
  await mkdir(base);
  await writeFile(join(base, "immutable"), "original");
  const first = fence(),
    capture = { ...first, operationId: randomUUID(), controlVersion: 2 },
    stopPointId = randomUUID();
  const nativeIdentity = identity(first);
  const inputs = ["one", "two"].map((name) => ({
    slotId: randomUUID(),
    versionId: randomUUID(),
    volumeName: `hitchlet-${name}-${first.allocationId}`,
    target: `/workspaces/${name}`,
    lowerDirs: [base],
  }));
  const disks: DockerDiskBinding = {
    systemVersionId: randomUUID(),
    imageId: oldImage,
    workspaces: inputs,
  };
  const images = new Map<string, Record<string, unknown>>([
    [
      oldImage,
      {
        Id: oldImage,
        Config: { Labels: { trusted: "base" }, Cmd: ["/bin/sh"] },
        RootFS: { Layers: ["parent-layer"] },
        Size: 100,
      },
    ],
  ]);
  const volumes = new Map<string, Record<string, unknown>>();
  let nativeMounts: unknown[] = [];
  let allocation: DockerCheckoutAllocation;
  let stopped = false,
    commits = 0,
    stopCalls = 0,
    failSlot: string | undefined;
  let loseCommit = false;
  const managedClears: string[] = [];
  const workspace = new DockerCheckoutWorkspaces(
    storageRoot,
    async (_f, input) => {
      if (!stopped || failSlot === input.slotId) throw Error("not unmounted");
    },
    async (_f, input) => {
      if (volumes.has(input.volumeName)) throw Error("volume still present");
    },
  );
  const transport: DockerEngineTransport = {
    async send(request) {
      if (request.path === "info") return reply({ ID: engine });
      if (request.path.startsWith("images/")) {
        const key = decodeURIComponent(request.path.slice(7, -5));
        return images.has(key) ? reply(images.get(key)) : reply({}, 404);
      }
      if (request.path.startsWith("volumes/")) {
        const key = decodeURIComponent(request.path.slice(8));
        return volumes.has(key) ? reply(volumes.get(key)) : reply({}, 404);
      }
      if (request.path === `containers/${container}/json`)
        return reply({
          Id: container,
          Image: oldImage,
          Config: { Labels: containerOwnership(nativeIdentity, ownershipHash) },
          State: {
            Running: !stopped,
            Pid: stopped ? 0 : 123,
            Restarting: false,
          },
          Mounts: nativeMounts,
        });
      if (request.method === "PUT" && request.path.includes("/archive?")) {
        expect(stopped).toBe(true);
        const archive = Buffer.from(request.body as Uint8Array);
        const name = archive.subarray(0, 100).toString().replace(/\0.*$/, "");
        const size = Number.parseInt(
          archive.subarray(124, 136).toString().replace(/\0.*$/, "").trim(),
          8,
        );
        expect(size).toBe(0);
        managedClears.push(decodeURIComponent(request.path) + "/" + name);
        return new Response(null, { status: 200 });
      }
      if (request.method === "HEAD" && request.path.includes("/archive?")) {
        expect(managedClears).toContain(decodeURIComponent(request.path));
        return new Response(null, {
          status: 200,
          headers: {
            "x-docker-container-path-stat": Buffer.from(
              JSON.stringify({ size: 0 }),
            ).toString("base64"),
          },
        });
      }
      if (request.path.startsWith("commit?")) {
        commits++;
        expect(stopped).toBe(true);
        const q = new URLSearchParams(request.path.slice(7));
        expect(q.get("pause")).toBe("false");
        expect(q.get("container")).toBe(container);
        expect(JSON.parse(String(request.body))).toEqual(
          images.get(oldImage)!.Config,
        );
        const fingerprint = q.get("changes")!.split("=")[1];
        const stored = {
          Id: savedImage,
          Config: { Labels: { "io.hitchlet.checkout-capture": fingerprint } },
          RootFS: { Layers: ["parent-layer", "new-layer"] },
          Size: 105,
        };
        images.set(q.get("repo") + ":" + q.get("tag"), stored);
        images.set(savedImage, stored);
        if (loseCommit) {
          loseCommit = false;
          throw Error("commit reply lost");
        }
        return reply({ Id: savedImage });
      }
      throw Error("unexpected fixture native call: " + request.path);
    },
  };
  const systemEvidence = randomUUID();
  const runtime = new DockerCheckoutRuntime(
    transport,
    engine,
    {
      inspectWorkspace: workspace.inspectWorkspace.bind(workspace),
      prepareWorkspace: workspace.prepareWorkspace.bind(workspace),
      protectWorkspace: workspace.protectWorkspace.bind(workspace),
      async protectSystem(_f, target, stop, id, size) {
        expect(stop).toBe(stopPointId);
        expect(id).toBe(savedImage);
        expect(size).toBe(105);
        expect(images.get(id)).toBeDefined();
        expect(target.slot.kind).toBe("system");
        return { evidenceId: systemEvidence };
      },
    },
    {
      async resolveCapture(f) {
        expect(f).toEqual(capture);
        return allocation;
      },
      async stopAndFence() {
        stopped = true;
        stopCalls++;
        return stopPointId;
      },
      async assertFenced() {
        expect(stopped).toBe(true);
      },
      async assertNewBranch() {},
      async ensureVolume(_f, v) {
        volumes.set(v.Name, {
          Name: v.Name,
          Driver: v.Driver,
          Labels: v.Labels,
          Options: v.DriverOpts,
        });
      },
    },
  );
  const prepared = await runtime.prepareCold(
    first,
    disks,
    nativeIdentity,
    ownershipHash,
  );
  nativeMounts = prepared.mounts.map((m) => ({
    Type: "volume",
    Name: m.Source,
    Destination: m.Target,
    RW: true,
  }));
  allocation = {
    fence: capture,
    identity: { ...nativeIdentity, controlVersion: 2 },
    contractHash: ownershipHash,
    engineId: engine,
    workloadId: container,
    nativeIds: [container],
    accessProtocol: "none",
    disks,
    branches: prepared.branches,
  };
  const plan: CapturePlan = {
    fence: capture,
    checkoutId: randomUUID(),
    retainExecution: true,
    targets: [
      {
        slot: { kind: "system" },
        parentVersionId: disks.systemVersionId,
        replicaId: randomUUID(),
      },
      ...inputs.map(target),
    ],
  };
  const uppers = prepared.branches.map(
    (b) => b.options.o.split(",upperdir=")[1]!.split(",workdir=")[0]!,
  );
  await Promise.all(
    uppers.map((p, i) => writeFile(join(p, "changed"), `value-${i}`)),
  );
  return {
    root,
    base,
    workspace,
    runtime,
    first,
    capture,
    inputs,
    disks,
    prepared,
    plan,
    uppers,
    volumes,
    images,
    stopPointId,
    get commits() {
      return commits;
    },
    get stopCalls() {
      return stopCalls;
    },
    setFail(slot: string | undefined) {
      failSlot = slot;
    },
    loseNextCommit() {
      loseCommit = true;
    },
    setSshCapture() {
      allocation = { ...allocation, accessProtocol: "ssh" };
    },
    managedClears,
  };
}

describe("Docker checkout storage", () => {
  it("opens zero explicit workspaces without a user disk and transfers system+two slots at one stopped generation", async () => {
    const f = await fixture();
    const empty = fence();
    const noMounts = await f.runtime.prepareCold(
      empty,
      { ...f.disks, workspaces: [] },
      identity(empty),
      ownershipHash,
    );
    expect(noMounts.mounts).toEqual([]);
    expect(f.volumes.size).toBe(2);
    expect(f.uppers[0]).not.toBe(f.uppers[1]);
    const proof = await f.runtime.captureStoppedCheckout(f.plan);
    expect(matchesCapturePlan(f.plan, proof)).toBe(true);
    expect(proof.nativeCheckpoint).toBeUndefined();
    expect(proof.disks).toHaveLength(3);
    expect(new Set(proof.disks.map((d) => d.stopPointId))).toEqual(
      new Set([f.stopPointId]),
    );
    expect(f.commits).toBe(1);
    expect(await f.runtime.captureStoppedCheckout(f.plan)).toEqual(proof);
    expect(f.commits).toBe(1);
    const saved = await Promise.all(
      f.plan.targets
        .slice(1)
        .map((t) => f.workspace.inspectReplica(t.replicaId)),
    );
    expect(await readFile(join(saved[0]!.path, "changed"), "utf8")).toBe(
      "value-0",
    );
    expect(await readFile(join(saved[1]!.path, "changed"), "utf8")).toBe(
      "value-1",
    );
    expect(await readFile(join(f.base, "immutable"), "utf8")).toBe("original");
    const next = fence();
    const restored = {
      systemVersionId: randomUUID(),
      imageId: savedImage,
      workspaces: f.inputs.map((w, i) => ({
        ...w,
        versionId: randomUUID(),
        volumeName: `hitchlet-restored-${i}-${next.allocationId}`,
        lowerDirs: [saved[i]!.path, f.base],
      })),
    };
    const cold = await f.runtime.prepareCold(
      next,
      restored,
      identity(next),
      ownershipHash,
    );
    expect(cold.imageId).toBe(savedImage);
    expect(cold.mounts).toHaveLength(2);
    const newUpper =
      cold.branches[0]!.options.o.split(",upperdir=")[1]!.split(
        ",workdir=",
      )[0]!;
    await writeFile(join(newUpper, "changed"), "new branch");
    expect(await readFile(join(saved[0]!.path, "changed"), "utf8")).toBe(
      "value-0",
    );
    expect(cold.branches[0]!.options.o).toContain(
      `lowerdir=${saved[0]!.path}:${f.base}`,
    );
    await expect(
      f.workspace.prepareWorkspace(f.first, f.inputs[0]!),
    ).rejects.toThrow("already_captured");
    const slot = proof.disks[1]!;
    f.volumes.delete(f.inputs[0]!.volumeName);
    await expect(
      f.workspace.settleWorkspace(f.capture, f.inputs[0]!, {
        replicaId: slot.replicaId,
        stopPointId: slot.stopPointId,
        evidenceId: randomUUID(),
      }),
    ).rejects.toThrow("unconfirmed");
    await f.workspace.settleWorkspace(f.capture, f.inputs[0]!, {
      replicaId: slot.replicaId,
      stopPointId: slot.stopPointId,
      evidenceId: slot.evidenceId,
    });
    expect(await f.workspace.inspectReplica(slot.replicaId)).toEqual(saved[0]);
  });
  it("reconciles lost native commit reply and partial stopped capture without reusing another target", async () => {
    const f = await fixture();
    f.loseNextCommit();
    await expect(f.runtime.captureStoppedCheckout(f.plan)).rejects.toThrow(
      "commit reply lost",
    );
    f.setFail(f.inputs[1]!.slotId);
    await expect(f.runtime.captureStoppedCheckout(f.plan)).rejects.toThrow(
      "not unmounted",
    );
    const firstTarget = f.plan.targets[1]!;
    const protectedFirst = await f.workspace.inspectReplica(
      firstTarget.replicaId,
    );
    expect(protectedFirst).toBeDefined();
    expect(f.commits).toBe(1);
    const wrong = {
      ...f.plan,
      targets: f.plan.targets.map((t, i) =>
        i === 1 ? { ...t, replicaId: randomUUID() } : t,
      ),
    };
    f.setFail(undefined);
    await expect(f.runtime.captureStoppedCheckout(wrong)).rejects.toThrow(
      "replay_conflict",
    );
    const proof = await f.runtime.captureStoppedCheckout(f.plan);
    expect(matchesCapturePlan(f.plan, proof)).toBe(true);
    expect(proof.disks[1]!.evidenceId).toBe(protectedFirst!.receipt.evidenceId);
    expect(f.commits).toBe(1);
  });
  it("rejects an incomplete full checkout or changed native volume before publishing", async () => {
    const f = await fixture();
    await expect(
      f.runtime.captureStoppedCheckout({
        ...f.plan,
        targets: f.plan.targets.slice(0, 2),
      }),
    ).rejects.toThrow("targets_mismatch");
    expect(f.stopCalls).toBe(0);
    const volume = f.volumes.get(f.inputs[0]!.volumeName)!;
    volume.Options = { type: "bind" };
    await expect(f.runtime.captureStoppedCheckout(f.plan)).rejects.toThrow(
      "workspace_changed",
    );
    expect(f.commits).toBe(0);
  });
});

it.each([0, 2])(
  "delivers a native-bridge checkout with exactly %i workspace volumes through the existing create and ready journal",
  async (count) => {
    const f = await fixture();
    const ticket = fence(),
      owner = identity(ticket),
      networkId = "d".repeat(64),
      nativeId = "e".repeat(64);
    const name = `hitchlet-${ticket.allocationId.slice(0, 35)}-1`;
    const disks: DockerDiskBinding = {
      systemVersionId: randomUUID(),
      imageId: oldImage,
      workspaces: f.inputs.slice(0, count).map((w, i) => ({
        ...w,
        slotId: randomUUID(),
        versionId: randomUUID(),
        volumeName: `hitchlet-provision-${i}-${ticket.allocationId}`,
      })),
    };
    const plan = {
      deadlineMs: Date.now() + 60000,
      executionPhase: "provision",
      identity: owner,
      artifact: {
        id: "artifact",
        ref: `docker.io/fixture/image@${oldImage}`,
        digest: oldImage,
      },
      resources: {
        request: { cpuMillis: 1000, memoryMiB: 128, scratchMiB: 0 },
        limit: { cpuMillis: 1000, memoryMiB: 128, scratchMiB: 0 },
        scratchEnforcement: "best_effort",
        isolation: "shared_kernel",
        accelerators: [],
      },
      resolved: {
        id: "contract",
        contractHash: ownershipHash,
        selectionHash: "selection",
        network: {
          grantId: "grant",
          revisionId: "network",
          frozenPlatformDenyRevisionId: "deny",
          platformDenyRevisionId: "deny",
          mode: "isolated_bridge",
          ipv6: "disabled",
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          managementDenyRules: [],
          enforcement: "docker_bridge",
          verificationRequired: false,
        },
        mounts: [],
        checkout: {
          fence: ticket,
          disks: {
            systemVersionId: disks.systemVersionId,
            workspaces: disks.workspaces.map((w) => ({
              slotId: w.slotId,
              versionId: w.versionId,
              name: w.target,
            })),
          },
          restoreExecution: "off",
        },
      },
      accessProtocol: "none",
      bootstrap: {
        mechanism: "hitchlet-container-entrypoint-v1",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: [],
        ports: [],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: "none",
        readiness: "container-running",
      },
    } as unknown as ProvisionPlan;
    let net: Record<string, unknown> | undefined,
      body: Record<string, unknown> | undefined,
      running = false;
    const effects: CreateEffect[] = [],
      created: OwnedResource[] = [];
    const network = () => ({
      ...net,
      Containers: running ? { [nativeId]: {} } : {},
    });
    const detail = () => ({
      Id: nativeId,
      Name: `/${name}`,
      Image: disks.imageId,
      Config: body,
      HostConfig: body?.HostConfig,
      State: {
        Running: running,
        Status: running ? "running" : "created",
        Pid: running ? 123 : 0,
        Restarting: false,
      },
      Mounts: (
        (body?.HostConfig as { Mounts: Record<string, unknown>[] })?.Mounts ??
        []
      ).map((m) => ({
        Type: m.Type,
        Name: m.Source,
        Destination: m.Target,
        RW: !m.ReadOnly,
      })),
      NetworkSettings: {
        Ports: {},
        Networks: {
          [name]: {
            NetworkID: networkId,
            IPAddress: running ? "172.30.1.2" : "",
            IPPrefixLen: 24,
          },
        },
      },
    });
    const transport: DockerEngineTransport = {
      async send(request) {
        const { method, path } = request;
        if (path === "info")
          return reply({
            ID: engine,
            ServerVersion: "29",
            Architecture: "amd64",
          });
        if (path === "containers/json?all=true")
          return reply(
            body
              ? [{ Id: nativeId, Names: [`/${name}`], Labels: body.Labels }]
              : [],
          );
        if (path === "networks") return reply(net ? [network()] : []);
        if (path === "volumes")
          return reply({ Volumes: [...f.volumes.values()] });
        if (path === "networks/create") {
          expect(effects.at(-1)?.kind).toBe("network_policy");
          net = {
            ...JSON.parse(String(request.body)),
            Id: networkId,
            IPAM: {
              Config: [{ Subnet: "172.30.1.0/24", Gateway: "172.30.1.1" }],
            },
            Options: {},
          };
          return reply({ Id: networkId });
        }
        if (path === `networks/${networkId}`) return reply(network());
        if (path === "volumes/create") {
          const v = JSON.parse(String(request.body));
          expect(effects.at(-1)?.name).toBe(v.Name);
          f.volumes.set(v.Name, {
            Name: v.Name,
            Driver: v.Driver,
            Labels: v.Labels,
            Options: v.DriverOpts,
          });
          return reply({ Name: v.Name });
        }
        if (path.startsWith("volumes/")) {
          const v = f.volumes.get(decodeURIComponent(path.slice(8)));
          return v ? reply(v) : reply({}, 404);
        }
        if (path.startsWith("images/"))
          return reply({
            ...f.images.get(disks.imageId),
            Os: "linux",
            Architecture: "amd64",
          });
        if (path.startsWith("containers/create?")) {
          expect(effects.at(-1)?.kind).toBe("container");
          body = JSON.parse(String(request.body));
          return reply({ Id: nativeId });
        }
        if (path === `containers/${nativeId}/json`) return reply(detail());
        if (path === `containers/${nativeId}/start`) {
          running = true;
          return reply({});
        }
        throw Error(`unexpected provider fixture ${method} ${path}`);
      },
    };
    const fail = async () => {
      throw Error("unexpected network management");
    };
    const provider = new DockerEngineProvider(
      async () => ({
        engineId: engine,
        providerEvidence: { dockerVersion: "29" },
        transport,
        agentId: "agent",
        controllerEpoch: 1,
        networkCidrBase: "172.30.0.0/16",
        ingressSourceCidrs: [],
        effectiveDenyRevisionId: "deny",
        accessHost: "192.0.2.1",
        userlandProxy: false,
        managementDenyRules: [],
        runtimeNetwork: {
          ensure: fail,
          inspect: fail,
          revoke: fail,
          remove: fail,
        },
        checkoutDisks: disks,
      }),
      { getOrCreate: fail },
      undefined,
      undefined,
      undefined,
      undefined,
      f.runtime,
    );
    const resources = await provider.create(plan, {
      beforeCreate: async (item) => {
        effects.push(item);
      },
      recordCreated: async (item) => {
        created.push(item);
      },
    });
    expect(resources.filter((r) => r.kind === "volume")).toHaveLength(count);
    expect(effects.filter((e) => e.kind === "volume")).toHaveLength(count);
    expect((body?.HostConfig as { Mounts: unknown[] }).Mounts).toHaveLength(
      count,
    );
    expect(body?.Image).toBe(oldImage);
    expect(
      created.find((r) => r.kind === "container")?.details?.workspaceVolumes,
    ).toEqual(disks.workspaces.map((w) => w.volumeName));
    const inspection = await provider.inspect(plan);
    expect(inspection.presence).toBe("present");
    if (inspection.presence !== "present") throw Error("missing inventory");
    const ready = await provider.ready(plan, inspection.evidence);
    expect(ready.bootstrapComplete).toBe(true);
    expect(ready.objectIds).toHaveLength(count + 2);
  },
);

it("clears and reads back only the original managed SSH host identity before system capture", async () => {
  const f = await fixture();
  f.setSshCapture();
  await f.runtime.captureStoppedCheckout(f.plan);
  expect(f.managedClears).toHaveLength(6);
  expect(f.managedClears.every((p) => p.includes("/etc/ssh/ssh_host_"))).toBe(
    true,
  );
  await f.runtime.captureStoppedCheckout(f.plan);
  expect(f.managedClears).toHaveLength(6);
});

it("reclaims only the exact retired workspace after all restored writable branches are gone", async () => {
  const f = await fixture();
  const proof = await f.runtime.captureStoppedCheckout(f.plan);
  const target = f.plan.targets[1]!,
    disk = proof.disks[1]!;
  const saved = await f.workspace.inspectReplica(target.replicaId);
  expect(saved).toBeDefined();
  f.volumes.delete(f.inputs[0]!.volumeName);
  await f.workspace.settleWorkspace(f.capture, f.inputs[0]!, {
    replicaId: disk.replicaId,
    stopPointId: disk.stopPointId,
    evidenceId: disk.evidenceId,
  });
  const branch = fence();
  const next = {
    ...f.inputs[0]!,
    versionId: randomUUID(),
    volumeName: "hitchlet-reclaim-test-" + branch.allocationId,
    lowerDirs: [saved!.path, f.base],
  };
  await f.workspace.prepareWorkspace(branch, next);
  await expect(
    f.workspace.reclaimWorkspace(
      f.capture,
      target,
      disk.stopPointId,
      disk.evidenceId,
      async () => {},
    ),
  ).rejects.toThrow("live_branch");
  await f.workspace.settleWorkspace(branch, next);
  await expect(
    f.workspace.reclaimWorkspace(
      f.capture,
      target,
      disk.stopPointId,
      randomUUID(),
      async () => {},
    ),
  ).rejects.toThrow("receipt_changed");
  await f.workspace.reclaimWorkspace(
    f.capture,
    target,
    disk.stopPointId,
    disk.evidenceId,
    async () => {},
  );
  expect(await f.workspace.inspectReplica(target.replicaId)).toBeUndefined();
  await f.workspace.reclaimWorkspace(
    f.capture,
    target,
    disk.stopPointId,
    disk.evidenceId,
    async () => {},
  );
  expect(await readFile(join(f.base, "immutable"), "utf8")).toBe("original");
});

it("persists the exact direct blank seed marker and retains ordinary reclaim authority", async () => {
  const parent = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-native-blank-seed-")),
  );
  roots.push(parent);
  const namespace = ".hitchlet-checkout-" + randomUUID(),
    root = join(parent, namespace),
    blank = join(root, "blank");
  await mkdir(root, { mode: 0o700 });
  await mkdir(blank, { mode: 0o555 });
  const storage = new DockerCheckoutWorkspaces(
    root,
    async () => {},
    async () => {},
  );
  const f = fence(),
    capture = { ...f, operationId: randomUUID(), controlVersion: 2 },
    versionId = randomUUID(),
    slotId = randomUUID();
  const seed = {
    ownerId: randomUUID(),
    versionId,
    replicaId: versionId,
    slotId,
    relativeDir: namespace + "/blank",
  };
  const input = {
    slotId,
    versionId,
    volumeName: "hitchlet-" + f.allocationId,
    target: "/workspace/" + slotId,
    lowerDirs: [blank],
    blankSeed: seed,
  };
  await storage.prepareWorkspace(f, input);
  const target = {
    slot: { kind: "workspace" as const, slotId },
    parentVersionId: versionId,
    replicaId: randomUUID(),
  };
  const stopPointId = randomUUID();
  const receipt = await storage.protectWorkspace(
    capture,
    input,
    target,
    stopPointId,
  );
  expect(receipt.blankSeed).toEqual(seed);
  expect(
    (await storage.inspectReplica(target.replicaId))?.receipt.blankSeed,
  ).toEqual(seed);
  expect(
    await storage.protectWorkspace(capture, input, target, stopPointId),
  ).toEqual(receipt);
  await storage.settleWorkspace(capture, input, {
    replicaId: target.replicaId,
    stopPointId,
    evidenceId: receipt.evidenceId,
  });
  await storage.reclaimWorkspace(
    capture,
    target,
    stopPointId,
    receipt.evidenceId,
    async () => {},
  );
  expect(await storage.inspectReplica(target.replicaId)).toBeUndefined();
  expect(await realpath(blank)).toBe(blank);
});

it("reads a Registry-staged overlay only through its exact private target marker, never a captured stop", async () => {
  const backing = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-staged-source-")),
  );
  roots.push(backing);
  const runtime = "fixture-runtime",
    root = join(backing, ".hitchlet-checkout-" + runtime);
  const replicaId = randomUUID(),
    dir = join(root, "replicas", replicaId),
    upper = join(dir, "upper");
  await mkdir(upper, { recursive: true, mode: 0o700 });
  const storage = new DockerCheckoutWorkspaces(
    root,
    async () => {},
    async () => {},
  );
  const hash = (s: string) =>
    "sha256:" + createHash("sha256").update(s).digest("hex");
  const stat = await lstat(upper, { bigint: true });
  const request = {
    replicaId,
    runtimeIdentityId: runtime,
    backingPathDigest: hash(backing),
    kind: "workspace",
    format: "docker-overlay-pax",
    slotId: randomUUID(),
    versionId: randomUUID(),
    ownerId: randomUUID(),
    operationId: randomUUID(),
    sourceReplicaId: randomUUID(),
    parentVersionIds: [randomUUID()],
  };
  const receipt = {
    status: "staged",
    locationRef: "docker-overlay:" + upper,
    nativeIdentity: hash("overlay:" + stat.dev + ":" + stat.ino),
    evidenceId: randomUUID(),
    chargedBytes: 0,
  };
  const file = join(dir, "staged.json");
  await writeFile(file, JSON.stringify({ request, receipt }), { mode: 0o600 });
  expect(
    await storage.inspectStagedReplica(replicaId, runtime, backing),
  ).toEqual({ path: upper, receipt, request });
  expect(await storage.inspectReplica(replicaId)).toBeUndefined();
  await expect(
    storage.inspectStagedReplica(replicaId, "foreign-runtime", backing),
  ).rejects.toThrow("staged_replica_changed");
  await writeFile(
    file,
    JSON.stringify({
      request,
      receipt: { ...receipt, nativeIdentity: hash("different") },
    }),
  );
  await expect(
    storage.inspectStagedReplica(replicaId, runtime, backing),
  ).rejects.toThrow("staged_replica_changed");
});
