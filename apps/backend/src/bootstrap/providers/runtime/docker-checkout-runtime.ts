import { createHash, randomUUID } from "node:crypto";
import type {
  ProvisionPlan,
  ExecutionPort,
} from "@hitchlet/execution-contract";
import {
  DockerCheckoutRuntime,
  sameDockerImageReference,
  type DockerCheckoutAllocation,
  type DockerCheckoutControlPort,
  type DockerCheckoutStoragePort,
  type DockerDiskBinding,
  type DockerWorkspaceInput,
  type DockerEngineTransport,
} from "@hitchlet/provider-docker";
import type {
  CapturePlan,
  CheckoutOperationFence,
  StoppedCheckoutProof,
  RuntimeDockerCheckoutRequest,
  RuntimeDockerCheckoutResult,
} from "@hitchlet/contracts/internal";
import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteCheckoutStorage,
  type StorageContentSource,
} from "@hitchlet/sqlite/checkout-storage";
import { posix } from "node:path";
import type { DockerAllocationBinding } from "@hitchlet/runtime-client";
import {
  dockerStageReplicaId,
  type DockerRegistryStagePort,
  type StagedDockerReplica,
} from "./docker-registry-staging.js";

type Transfer = { replicaId: string; stopPointId: string; evidenceId: string };
type BlankSeed = NonNullable<DockerWorkspaceInput["blankSeed"]>;
/** Shared Storage/Execution authority provides immutable selection and native stop receipt;
 * this adapter owns only authenticated Docker-specific operations. */
export interface DockerCheckoutComposition {
  readonly storage: SQLiteCheckoutStorage;
  readonly db: Storage;
  readonly registryStage?: DockerRegistryStagePort;
  resolveCapturePlan(fence: CheckoutOperationFence): Promise<ProvisionPlan>;
  recordCapturedReplicas(result: {
    identity: ProvisionPlan["identity"];
    proof: StoppedCheckoutProof;
    replicas: readonly {
      replicaId: string;
      locationRef: string;
      chargedBytes: number;
      blankSeed?: BlankSeed;
    }[];
  }): Promise<void>;
}
export function createDockerCheckoutComposition(
  db: Storage,
  coordinator: {
    resolveCaptureAllocation(
      fence: CheckoutOperationFence,
    ): Promise<ProvisionPlan>;
    recordCapturedReplicas: DockerCheckoutComposition["recordCapturedReplicas"];
  },
  registryStage?: DockerRegistryStagePort,
): DockerCheckoutComposition {
  return {
    db,
    ...(registryStage && { registryStage }),
    storage: new SQLiteCheckoutStorage(db),
    resolveCapturePlan: coordinator.resolveCaptureAllocation,
    recordCapturedReplicas: coordinator.recordCapturedReplicas,
  };
}
function stableId(value: string) {
  const b = createHash("sha256").update(value).digest().subarray(0, 16);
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
const equal = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
type Input =
  | {
      action: "checkout.prepare" | "checkout.inspect";
      fence: CheckoutOperationFence;
      input: DockerWorkspaceInput;
    }
  | {
      action: "checkout.protect";
      fence: CheckoutOperationFence;
      input: DockerWorkspaceInput;
      target: CapturePlan["targets"][number];
      stopPointId: string;
    }
  | {
      action: "checkout.settle";
      fence: CheckoutOperationFence;
      input: DockerWorkspaceInput;
      transfer?: Transfer;
    };
export async function bindDockerCheckoutRuntime(
  authority: DockerCheckoutComposition,
  plan: ProvisionPlan,
  row: DockerAllocationBinding,
  runtime: {
    transport: DockerEngineTransport;
    runtimeNetwork: {
      checkoutWorkspace(
        request: RuntimeDockerCheckoutRequest,
        signal?: AbortSignal,
      ): Promise<RuntimeDockerCheckoutResult>;
    };
  },
  provider: Pick<ExecutionPort, "revokeStop">,
) {
  const { identity } = plan;
  const backing = plan.engineStorage;
  if (!backing?.backingId || backing.kind !== "local")
    throw Error("Docker checkout local storage is unavailable");
  const storage = { ...backing, backingId: backing.backingId };
  const selected = plan.resolved.checkout!;
  const root = posix.join(
    backing.path,
    ".hitchlet-checkout-" + identity.runtimeIdentityId,
  );
  const sources = await authority.storage.placementSources(
    selected.consumerId,
    selected.disks,
  );
  const byId = new Map(sources.map((s) => [s.version.view.versionId, s]));
  const allocation = await authority.db.get<{ node_id: string }>(
    "SELECT node_id FROM allocations WHERE id=? AND runtime_identity_id=? AND generation=?",
    [identity.allocationId, identity.runtimeIdentityId, identity.generation],
  );
  if (!allocation)
    throw Error("Docker checkout original allocation is unavailable");
  const nodeId = allocation.node_id;
  const cleanupOnly =
    plan.executionPhase === "cleanup" && Boolean(plan.cleanupAuthorization);
  let staged: readonly Pick<
    StagedDockerReplica,
    "replicaId" | "versionId" | "locationRef"
  >[] = [];
  if (authority.registryStage) {
    staged =
      plan.provisionClaim &&
      !plan.cleanupAuthorization &&
      plan.executionPhase !== "observe" &&
      plan.executionPhase !== "cleanup"
        ? await authority.registryStage.stage({
            plan,
            row,
            nodeId: allocation.node_id,
            sources,
            transport: runtime.transport,
          })
        : cleanupOnly
          ? (await authority.registryStage.readCleanup(identity)).map(
              (e) => e.receipt ?? e.prepared.replica,
            )
          : await authority.registryStage.read(identity);
  }
  const replica = (source: StorageContentSource) =>
    source.replicas.find((r) => {
      if (r.kind !== "local") return false;
      const e = JSON.parse(r.evidence_json);
      return (
        e.replicaId === r.id &&
        e.locationRef === r.location_ref &&
        e.runtimeIdentityId === identity.runtimeIdentityId &&
        e.nodeId === allocation.node_id
      );
    }) ??
    (() => {
      const r = staged.find(
        (x) => x.versionId === source.version.view.versionId,
      );
      return r
        ? {
            id: r.replicaId,
            kind: "local" as const,
            version_id: r.versionId,
            location_ref: r.locationRef,
            evidence_json: "",
          }
        : undefined;
    })();
  const native = async (path: string) => {
    const r = await runtime.transport.send({
      method: "GET",
      path,
      timeoutMs: 15000,
    });
    if (!r.ok) throw Error("Docker checkout native identity unavailable");
    return (await r.json()) as Record<string, any>;
  };
  const system = byId.get(selected.disks.systemVersionId);
  if (!system || system.version.view.kind !== "system")
    throw Error("Docker checkout system version is unavailable");
  const saved = replica(system);
  let imageId: string;
  if (saved) {
    if (!/^docker-image:sha256:[a-f0-9]{64}$/u.test(saved.location_ref))
      throw Error("Docker system replica is not native image");
    imageId = saved.location_ref.slice("docker-image:".length);
    if (!cleanupOnly || !staged.some((r) => r.replicaId === saved.id)) {
      const observed = await native(
        "images/" +
          encodeURIComponent("hitchlet-checkout-" + saved.id + ":captured") +
          "/json",
      );
      if (observed.Id !== imageId)
        throw Error("Docker protected image changed");
    }
  } else if (cleanupOnly && system.version.view.parentVersionIds.length) {
    // No prepared native System stage ever existed. The cleanup-only binding
    // can inventory absent workloads but cannot capture or claim a native image.
    imageId = "";
  } else {
    if (
      system.version.view.parentVersionIds.length ||
      !system.version.digests.includes(plan.artifact.digest)
    )
      throw Error("Docker original manifest is not the selected system seed");
    const ref = plan.artifact.ref.includes("@")
      ? plan.artifact.ref
      : plan.artifact.ref.replace(/:[^/:]+$/u, "") + "@" + plan.artifact.digest;
    const response = await runtime.transport.send({
      method: "GET",
      path: "images/" + encodeURIComponent(ref) + "/json",
      timeoutMs: 15000,
    });
    if (cleanupOnly && response.status === 404) {
      imageId = "";
    } else {
      if (!response.ok)
        throw Error("Docker selected image manifest is unavailable");
      const observed = (await response.json()) as Record<string, any>;
      if (
        !Array.isArray(observed.RepoDigests) ||
        !observed.RepoDigests.some(
          (x: unknown) =>
            typeof x === "string" && sameDockerImageReference(x, ref),
        )
      )
        throw Error("Docker selected image manifest is unavailable");
      imageId = observed.Id;
    }
  }
  if (
    !(cleanupOnly && imageId === "") &&
    !/^sha256:[a-f0-9]{64}$/u.test(imageId)
  )
    throw Error("Docker system image identity is unavailable");
  function layers(
    versionId: string,
    slotId: string,
    seen = new Set<string>(),
  ): string[] {
    if (seen.has(versionId)) throw Error("Docker workspace closure cycle");
    seen.add(versionId);
    const source = byId.get(versionId);
    if (
      !source ||
      source.version.view.kind !== "workspace" ||
      source.version.view.slotId !== slotId
    )
      throw Error("Docker workspace selected version mismatch");
    const r = replica(source);
    const parents = source.version.view.parentVersionIds;
    if (r) {
      const expected = posix.join(root, "replicas", r.id, "upper");
      if (
        r.location_ref !== "docker-overlay:" + expected ||
        parents.length !== 1
      )
        throw Error("Docker workspace replica closure unavailable");
      return [expected, ...layers(parents[0]!, slotId, seen)];
    }
    if (cleanupOnly && parents.length === 1) {
      const frozen = selected.registrySources?.find(
        (x) => x.versionId === versionId,
      );
      if (frozen) {
        const candidate = dockerStageReplicaId(
          plan,
          selected.consumerId,
          versionId,
          nodeId,
          frozen.replicaId,
        );
        return [
          posix.join(root, "replicas", candidate, "upper"),
          ...layers(parents[0]!, slotId, seen),
        ];
      }
    }
    if (
      parents.length ||
      !source.version.digests.every((d) => d === "blank:workspace")
    )
      throw Error("Docker workspace mother has not been staged");
    return [posix.join(root, "blank")];
  }
  const disks: DockerDiskBinding = {
    systemVersionId: selected.disks.systemVersionId,
    imageId,
    workspaces: selected.disks.workspaces.map((w) => ({
      slotId: w.slotId,
      versionId: w.versionId,
      volumeName:
        "hitchlet-" +
        identity.allocationId +
        "-" +
        identity.generation +
        "-" +
        w.slotId,
      target: "/workspace/" + w.slotId,
      lowerDirs: layers(w.versionId, w.slotId),
      ...(byId.get(w.versionId)?.version.view.parentVersionIds.length === 0 &&
        byId
          .get(w.versionId)
          ?.version.digests.every((d) => d === "blank:workspace") && {
          blankSeed: {
            ownerId: selected.consumerId,
            versionId: w.versionId,
            replicaId: w.versionId,
            slotId: w.slotId,
            relativeDir:
              ".hitchlet-checkout-" + identity.runtimeIdentityId + "/blank",
          },
        }),
    })),
  };
  const captureLocations = new Map<
    string,
    {
      replicaId: string;
      locationRef: string;
      chargedBytes: number;
      blankSeed?: BlankSeed;
    }
  >();
  const live = () => {
    plan.cleanupAuthorization?.liveClaim?.signal.throwIfAborted();
    plan.provisionClaim?.signal.throwIfAborted();
  };
  async function originalCapture(fence: CheckoutOperationFence) {
    const original = await authority.resolveCapturePlan(fence);
    if (
      original.identity.allocationId !== identity.allocationId ||
      original.identity.runtimeIdentityId !== identity.runtimeIdentityId ||
      !original.cleanupAuthorization?.cleanupOperationId ||
      original.cleanupAuthorization.cleanupOperationId !==
        plan.cleanupAuthorization?.cleanupOperationId
    )
      throw Error("Docker capture no longer owns cleanup");
    live();
  }

  const send = (request: Input) =>
    runtime.runtimeNetwork.checkoutWorkspace(
      {
        ...request,
        input: { ...request.input, lowerDirs: [...request.input.lowerDirs] },
        requestId: randomUUID(),
        installationId: identity.installationId,
        runtimeIdentityId: identity.runtimeIdentityId,
        nativeEngineId: row.nativeEngineId,
        storage,
      } as RuntimeDockerCheckoutRequest,
      plan.provisionClaim?.signal,
    );
  const diskStorage: DockerCheckoutStoragePort = {
    async inspectWorkspace(fence, input) {
      const r = await send({ action: "checkout.inspect", fence, input });
      if (r.action !== "checkout.inspect")
        throw Error("Unexpected checkout inspection");
      return r.branch;
    },
    async prepareWorkspace(fence, input) {
      const r = await send({ action: "checkout.prepare", fence, input });
      if (r.action !== "checkout.prepare")
        throw Error("Unexpected checkout preparation");
      return r.branch;
    },
    async protectWorkspace(fence, input, target, stopPointId) {
      const r = await send({
        action: "checkout.protect",
        fence,
        input,
        target,
        stopPointId,
      });
      if (r.action !== "checkout.protect")
        throw Error("Unexpected checkout custody receipt");
      captureLocations.set(target.replicaId, {
        replicaId: target.replicaId,
        locationRef:
          "docker-overlay:" +
          posix.join(root, "replicas", target.replicaId, "upper"),
        chargedBytes: r.logicalBytes,
        ...(r.blankSeed && { blankSeed: r.blankSeed }),
      });
      return { logicalBytes: r.logicalBytes, evidenceId: r.evidenceId };
    },
    async protectSystem(fence, target, stopPointId, imageId, logicalBytes) {
      await originalCapture(fence);
      const r = await native(
        "images/" +
          encodeURIComponent(
            "hitchlet-checkout-" + target.replicaId + ":captured",
          ) +
          "/json",
      );
      if (
        r.Id !== imageId ||
        r.Size !== logicalBytes ||
        !Array.isArray(r.RepoTags) ||
        !r.RepoTags.includes(
          "hitchlet-checkout-" + target.replicaId + ":captured",
        )
      )
        throw Error("Docker system replica pin unavailable");
      const source = await native(
        "images/" + encodeURIComponent(disks.imageId) + "/json",
      );
      if (
        !Number.isSafeInteger(source.Size) ||
        source.Size > logicalBytes ||
        source.Size < 0
      )
        throw Error("Docker image delta accounting unavailable");
      captureLocations.set(target.replicaId, {
        replicaId: target.replicaId,
        locationRef: "docker-image:" + imageId,
        chargedBytes: logicalBytes - source.Size,
      });
      return {
        evidenceId: stableId(
          JSON.stringify([fence, stopPointId, target, imageId]),
        ),
      };
    },
  };
  async function stoppedFingerprint(a: DockerCheckoutAllocation) {
    await originalCapture(a.fence);
    const evidence = [];
    for (const id of a.nativeIds) {
      const r = await native("containers/" + id + "/json");
      if (
        r.Id !== id ||
        r.State?.Running !== false ||
        r.State?.Pid !== 0 ||
        r.State?.Restarting !== false ||
        typeof r.State?.FinishedAt !== "string"
      )
        throw Error("Docker stopped native identity unconfirmed");
      evidence.push([id, r.State.FinishedAt, r.RestartCount]);
    }
    return stableId(JSON.stringify([a.fence, evidence]));
  }
  const control: DockerCheckoutControlPort = {
    async resolveCapture(fence) {
      await originalCapture(fence);
      if (!/^sha256:[a-f0-9]{64}$/u.test(disks.imageId))
        throw Error("Docker capture native image identity unavailable");
      if (
        saved &&
        authority.registryStage &&
        staged.some((r) => r.replicaId === saved.id)
      ) {
        const confirmed = (await authority.registryStage.read(identity)).find(
          (r) =>
            r.replicaId === saved.id && r.locationRef === saved.location_ref,
        );
        if (!confirmed)
          throw Error("Docker capture staged original receipt unavailable");
        const observed = await native(
          "images/" +
            encodeURIComponent("hitchlet-checkout-" + saved.id + ":captured") +
            "/json",
        );
        if (observed.Id !== disks.imageId)
          throw Error("Docker capture staged system changed");
      }
      const containers =
        plan.cleanupResources?.filter(
          (r) => r.kind === "container" && r.ownership === "owned",
        ) ?? [];
      if (containers.length !== 1 || plan.accessProtocol === "rdp")
        throw Error("Docker group checkout capture is not qualified");
      const branches = [];
      for (const input of disks.workspaces) {
        const branch = await diskStorage.inspectWorkspace!(
          selected.fence,
          input,
        );
        if (!branch)
          throw Error("Docker workspace original branch unavailable");
        branches.push(branch);
      }
      return {
        fence,
        identity,
        contractHash: plan.resolved.contractHash,
        engineId: row.nativeEngineId,
        workloadId: containers[0]!.id,
        nativeIds: containers.map((r) => r.id),
        accessProtocol: plan.accessProtocol,
        disks,
        branches,
      };
    },
    async stopAndFence(a) {
      await originalCapture(a.fence);
      await provider.revokeStop(plan);
      return stoppedFingerprint(a);
    },
    async assertFenced(a, stopPoint) {
      if ((await stoppedFingerprint(a)) !== stopPoint)
        throw Error("Docker stopped point changed");
    },
    async assertNewBranch(fence, candidate) {
      live();
      if (
        !equal(fence, selected.fence) ||
        !equal(candidate, disks) ||
        plan.executionPhase === "cleanup"
      )
        throw Error("Docker checkout branch authority changed");
    },
    async ensureVolume() {
      throw Error(
        "Docker checkout volume requires the original provision journal",
      );
    },
  };
  const checkoutRuntime = new DockerCheckoutRuntime(
    runtime.transport,
    row.nativeEngineId,
    diskStorage,
    control,
  );
  return {
    checkoutRuntime,
    checkoutDisks: disks,
    ...(cleanupOnly &&
      authority.registryStage && {
        settleCheckoutStage: () =>
          authority.registryStage!.cleanup({
            plan,
            row,
            nodeId: allocation.node_id,
            transport: runtime.transport,
          }),
      }),
    async recordCapture(proof: StoppedCheckoutProof) {
      await originalCapture(proof.fence);
      await authority.recordCapturedReplicas({
        identity,
        proof,
        replicas: [...captureLocations.values()],
      });
    },
    async settleCheckoutWorkspace(input: DockerWorkspaceInput) {
      live();
      let fence = selected.fence,
        transfer: Transfer | undefined;
      const cleanupId = plan.cleanupAuthorization?.cleanupOperationId;
      const original =
        cleanupId &&
        (await authority.db.get<{ save_operation_id: string | null }>(
          "SELECT json_extract(intent_json,'$.saveOperationId') AS save_operation_id FROM operations WHERE id=? AND kind='allocation.cleanup' AND allocation_id=? AND generation=? AND control_version=?",
          [
            cleanupId,
            identity.allocationId,
            identity.generation,
            identity.controlVersion,
          ],
        ));
      const operationId = original && original.save_operation_id;
      if (operationId) {
        const saved = await authority.storage.getSaveReceipt(
          selected.consumerId,
          operationId,
        );
        if (!saved) throw Error("Docker checkout save is not committed");
        {
          const captured = saved.workspaces.find(
            (w) => w.slotId === input.slotId,
          );
          if (captured) {
            const capture = await authority.storage.capturePlan(
              selected.consumerId,
              operationId,
            );
            const target = capture.targets.find(
              (t) =>
                t.slot.kind === "workspace" && t.slot.slotId === input.slotId,
            );
            if (!target)
              throw Error("Docker saved workspace target is missing");
            const r = await authority.db.get<{ evidence_json: string }>(
              "SELECT evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND version_id=?",
              [selected.consumerId, target.replicaId, captured.versionId],
            );
            if (!r) throw Error("Docker saved workspace receipt is missing");
            const e = JSON.parse(r.evidence_json);
            if (typeof e.evidenceId !== "string")
              throw Error("Docker saved workspace evidence unavailable");
            fence = capture.fence;
            transfer = {
              replicaId: target.replicaId,
              stopPointId: saved.stopPointId,
              evidenceId: e.evidenceId,
            };
          }
        }
      }
      const r = await send({
        action: "checkout.settle",
        fence,
        input,
        ...(transfer && { transfer }),
      });
      if (r.action !== "checkout.settle" || !r.settled)
        throw Error("Docker checkout branch settlement unconfirmed");
    },
  };
}
