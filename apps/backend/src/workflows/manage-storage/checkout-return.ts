import type {
  CapturePlan,
  CheckoutOperationFence,
  StoppedCheckoutProof,
} from "@hitchlet/contracts/internal";
import { createHash } from "node:crypto";
import type {
  TartRuntimeCheckout,
  HyperVStorageAcceptance,
  HyperVLocalCheckoutReplica,
} from "@hitchlet/contracts/internal";
import {
  matchesCapturePlan,
  hyperVStorageAcceptanceSchema,
  hyperVCheckoutProvisionSchema,
  hyperVWorkspaceSeedSchema,
  hyperVVhdxChainSchema,
  hyperVWorkspaceIdentitySchema,
} from "@hitchlet/contracts/internal";
import type {
  CleanupReceipt,
  ExecutionPort,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import type {
  StorageReturnPort,
  StorageReturnProgress,
  StorageReturnRequest,
} from "@hitchlet/environment-lifecycle";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteCheckoutStorage } from "@hitchlet/sqlite/checkout-storage";

import type { VmRegistryStaging } from "../../bootstrap/providers/runtime/vm-registry-staging.js";
import type { HyperVCheckoutProvisionResolver } from "../../bootstrap/providers/hyperv/hyperv-runtime-resolver.js";

function slotGuid(label: string): string {
  const h = createHash("sha256").update(label).digest().subarray(0, 16);
  h[6] = (h[6]! & 15) | 64;
  h[8] = (h[8]! & 63) | 128;
  const v = h.toString("hex");
  return (
    v.slice(0, 8) +
    "-" +
    v.slice(8, 12) +
    "-" +
    v.slice(12, 16) +
    "-" +
    v.slice(16, 20) +
    "-" +
    v.slice(20)
  );
}

type NativeCapture = {
  identity: ProvisionPlan["identity"];
  capturedIdentity?: ProvisionPlan["identity"];
  vmId?: string;
  proof: StoppedCheckoutProof;
  replicas: readonly {
    replicaId: string;
    locationRef: string;
    chargedBytes: number;
    blankSeed?: import("@hitchlet/contracts/internal").DockerBlankSeedWitness;
  }[];
};
type CaptureProvider = ExecutionPort & {
  captureStoppedCheckout(plan: CapturePlan): Promise<StoppedCheckoutProof>;
  acceptCheckoutStorage?(
    fence: CheckoutOperationFence,
  ): Promise<CleanupReceipt>;
};
type ComputeExit = NonNullable<StorageReturnProgress["computeExit"]>;
type Confirmation = { stop_point_id: string; compute_exit_json: string | null };
function computeExitOf(row: Confirmation): ComputeExit | undefined {
  return row.compute_exit_json
    ? (JSON.parse(row.compute_exit_json) as ComputeExit)
    : undefined;
}
type ActiveReturn = {
  input: StorageReturnRequest;
  capture: CapturePlan;
  nodeId: string;
  owner: string;
  backendKind: string;
  nativeRuntimeNamespaceId: string;
};

function sameFence(
  a: CheckoutOperationFence,
  b: CheckoutOperationFence,
): boolean {
  return (
    a.operationId === b.operationId &&
    a.ticketId === b.ticketId &&
    a.allocationId === b.allocationId &&
    a.generation === b.generation &&
    a.leaseId === b.leaseId &&
    a.controlVersion === b.controlVersion
  );
}
function canCapture(p: ExecutionPort | undefined): p is CaptureProvider {
  return (
    !!p &&
    "captureStoppedCheckout" in p &&
    typeof p.captureStoppedCheckout === "function"
  );
}

/** Application boundary for protected native replicas; the original ledger owns the save identity. */
export class CheckoutReturnCoordinator implements StorageReturnPort {
  private readonly storage: SQLiteCheckoutStorage;
  private readonly active = new Map<string, ActiveReturn>();
  private providers: Readonly<Record<string, ExecutionPort | undefined>> = {};
  private vmRegistryStage: VmRegistryStaging | undefined;
  bindVmRegistryStage(stage: VmRegistryStaging): void {
    this.vmRegistryStage = stage;
  }
  constructor(private readonly db: Storage) {
    this.storage = new SQLiteCheckoutStorage(db);
  }
  bindProviders(
    providers: Readonly<Record<string, ExecutionPort | undefined>>,
  ): void {
    this.providers = providers;
  }
  private claim(fence: CheckoutOperationFence): ActiveReturn {
    const current = this.active.get(fence.operationId);
    if (!current || !sameFence(current.capture.fence, fence))
      throw new Error("Checkout save has no original active cleanup claim");
    current.input.plan.cleanupAuthorization?.liveClaim?.signal.throwIfAborted();
    return current;
  }
  /** Exact local protected replicas are resolved from the owner ledger, never from consumer paths. */
  tartOpen = async (
    plan: ProvisionPlan,
  ): Promise<TartRuntimeCheckout | undefined> => {
    const checkout = plan.resolved.checkout;
    if (!checkout) return undefined;
    const current = await this.db.get<{ node_id: string }>(
      "SELECT node_id FROM allocations WHERE id=? AND ticket_id=? AND generation=? AND runtime_identity_id=?",
      [
        plan.identity.allocationId,
        checkout.fence.ticketId,
        plan.identity.generation,
        plan.identity.runtimeIdentityId,
      ],
    );
    if (!current)
      throw new Error("Tart checkout source allocation identity unavailable");
    const sources = await this.storage.placementSources(
      checkout.consumerId,
      checkout.disks,
    );
    const staged =
      (await this.vmRegistryStage?.stage(plan, "tart", sources)) ?? [];
    const sourceFor = (versionId: string) => {
      const source = sources.find(
        (s) => s.version.view.versionId === versionId,
      );
      if (!source)
        throw new Error(
          "Tart checkout version has no original protected source",
        );
      const replica = source.replicas.find((row) => {
        if (row.kind !== "local") return false;
        const evidence = JSON.parse(row.evidence_json) as Record<
          string,
          unknown
        >;
        return (
          evidence.replicaId === row.id &&
          evidence.locationRef === row.location_ref &&
          evidence.nodeId === current.node_id &&
          evidence.runtimeIdentityId === plan.identity.runtimeIdentityId &&
          typeof evidence.evidenceId === "string" &&
          row.location_ref.startsWith("tart-local:")
        );
      });
      const remote = staged.find(
        (r) => r.versionId === versionId && r.backendKind === "tart",
      );
      return {
        version: source.version,
        replica: replica
          ? {
              kind: "replica" as const,
              replicaId: replica.id,
              locationRef: replica.location_ref,
            }
          : remote && {
              kind: "replica" as const,
              replicaId: remote.replicaId,
              locationRef: remote.locationRef,
            },
      };
    };
    const system = sourceFor(checkout.disks.systemVersionId);
    if (
      !system.replica &&
      (system.version.view.parentVersionIds.length !== 0 ||
        system.version.chargedBytes !== 0 ||
        !system.version.digests.every((d) => d === plan.artifact.digest))
    )
      throw new Error("Tart system version has no local verified replica");
    const bytesPerBlank =
      Math.floor(
        (plan.resources.limit.scratchMiB * 1024 * 1024) /
          Math.max(checkout.disks.workspaces.length, 1) /
          4096,
      ) * 4096;
    return {
      systemVersionId: checkout.disks.systemVersionId,
      ...(system.replica && { system: system.replica }),
      workspaces: checkout.disks.workspaces.map((w) => {
        const found = sourceFor(w.versionId);
        if (found.replica)
          return {
            slotId: w.slotId,
            versionId: w.versionId,
            source: found.replica,
          };
        if (
          found.version.view.parentVersionIds.length === 0 &&
          found.version.chargedBytes === 0 &&
          found.version.digests.every((d) => d === "blank:workspace") &&
          Number.isSafeInteger(bytesPerBlank) &&
          bytesPerBlank > 0
        )
          return {
            slotId: w.slotId,
            versionId: w.versionId,
            source: { kind: "blank" as const, bytes: bytesPerBlank },
          };
        throw new Error("Tart workspace version has no local verified replica");
      }),
      execution: { mode: checkout.restoreExecution },
    };
  };
  /** Resolve only native sealed roots or the exact protected owner replica chain on this Runtime. */
  hypervOpen: HyperVCheckoutProvisionResolver = async (
    plan,
    namespace,
    sources,
  ) => {
    const checkout = plan.resolved.checkout;
    if (!checkout) return undefined;
    const current = await this.db.get<{ node_id: string }>(
      "SELECT node_id FROM allocations WHERE id=? AND ticket_id=? AND generation=? AND runtime_identity_id=?",
      [
        plan.identity.allocationId,
        checkout.fence.ticketId,
        plan.identity.generation,
        plan.identity.runtimeIdentityId,
      ],
    );
    if (!current) throw new Error("Hyper-V checkout sealed source unavailable");
    const all = await this.storage.placementSources(
      checkout.consumerId,
      checkout.disks,
    );
    const staged =
      (await this.vmRegistryStage?.stage(plan, "hyperv", all)) ?? [];
    const sourceFor = (versionId: string) => {
      const source = all.find((x) => x.version.view.versionId === versionId);
      if (!source) throw new Error("Hyper-V checkout version unavailable");
      const replica = source.replicas.flatMap((row) => {
        if (row.kind !== "local") return [];
        const evidence = JSON.parse(row.evidence_json) as {
          replicaId: string;
          locationRef: string;
          nodeId: string;
          runtimeIdentityId: string;
          nativeRuntimeNamespaceId: string;
          nativeReceipt?: HyperVLocalCheckoutReplica;
          captureOperationId?: string;
          evidenceId?: string;
        };
        const native = evidence.nativeReceipt;
        if (
          evidence.replicaId !== row.id ||
          evidence.locationRef !== row.location_ref ||
          evidence.nodeId !== current.node_id ||
          evidence.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
          evidence.nativeRuntimeNamespaceId !== namespace ||
          !native ||
          native.replicaId !== row.id ||
          native.locationRef !== row.location_ref ||
          native.layers.at(-1)?.path !== row.location_ref ||
          native.layers.at(-1)?.digest !== native.digest
        )
          return [];
        return [{ native, evidence }];
      })[0];
      const remote = staged.find(
        (r) => r.versionId === versionId && r.backendKind === "hyperv",
      );
      return {
        version: source.version,
        replica,
        remote: remote && {
          receipt: remote,
          layers: hyperVVhdxChainSchema.parse(remote.nativeReceipt?.layers),
          ...(remote.nativeReceipt?.workspace !== undefined
            ? {
                workspace: hyperVWorkspaceIdentitySchema.parse(
                  remote.nativeReceipt.workspace,
                ),
              }
            : {}),
        },
      };
    };
    const sys = sourceFor(checkout.disks.systemVersionId);
    const nativeSystem = sys.replica?.native;
    const systemLayers = nativeSystem?.layers ?? sys.remote?.layers;
    if (
      !systemLayers &&
      (!sources.sealedSystem ||
        sys.version.view.parentVersionIds.length !== 0 ||
        sys.version.chargedBytes !== 0 ||
        !sys.version.digests.every((d) => d === plan.artifact.digest))
    )
      throw new Error("Hyper-V system has no local protected source");
    let retainedSystemAccess;
    if (nativeSystem) {
      const evidence = sys.replica!.evidence;
      const committed =
        evidence.captureOperationId &&
        (await this.db.get<{ stop_point_id: string }>(
          "SELECT stop_point_id FROM checkout_storage_return_confirmations WHERE owner_id=? AND save_operation_id=?",
          [checkout.consumerId, evidence.captureOperationId],
        ));
      if (!committed || !evidence.evidenceId)
        throw new Error("Hyper-V source has no completed native handoff");
      retainedSystemAccess = {
        systemDigest: nativeSystem.digest,
        previousAccessRevoked: true as const,
        writesFenced: true as const,
        evidenceId: evidence.evidenceId,
      };
    }
    if (sys.remote && !nativeSystem)
      retainedSystemAccess = {
        systemDigest: sys.remote.layers.at(-1)!.digest,
        previousAccessRevoked: true as const,
        writesFenced: true as const,
        evidenceId: sys.remote.receipt.evidenceId,
      };
    const logicalBytes =
      Math.floor(
        plan.resources.limit.scratchMiB /
          Math.max(checkout.disks.workspaces.length, 1),
      ) *
      1024 *
      1024;
    const workspaces = await Promise.all(
      checkout.disks.workspaces.map(async (w) => {
        const found = sourceFor(w.versionId);
        if (found.replica) {
          const native = found.replica.native;
          if (native.slotId !== w.slotId || !native.workspace)
            throw new Error("Hyper-V saved Workspace identity unavailable");
          return {
            slotId: w.slotId,
            name: w.name,
            source: "version" as const,
            layers: native.layers,
            ...native.workspace,
          };
        }
        if (found.remote) {
          if (
            found.remote.receipt.slotId !== w.slotId ||
            !found.remote.workspace
          )
            throw new Error("Hyper-V Registry Workspace identity unavailable");
          return {
            slotId: w.slotId,
            name: w.name,
            source: "version" as const,
            layers: found.remote.layers,
            ...found.remote.workspace,
          };
        }
        if (
          found.version.view.parentVersionIds.length ||
          found.version.chargedBytes ||
          !found.version.digests.every((d) => d === "blank:workspace")
        )
          throw new Error("Hyper-V workspace has no local protected source");
        const seedKey = [
          checkout.consumerId,
          w.versionId,
          plan.identity.runtimeIdentityId,
          namespace,
        ];
        let row = await this.db.get<{ seed_json: string }>(
          "SELECT seed_json FROM checkout_storage_hyperv_seeds WHERE owner_id=? AND version_id=? AND runtime_identity_id=? AND native_namespace_id=?",
          seedKey,
        );
        if (!row) {
          const seed = hyperVWorkspaceSeedSchema.parse(
            await sources.prepareBlankWorkspaceSeed(logicalBytes),
          );
          await this.db.run(
            "INSERT INTO checkout_storage_hyperv_seeds(owner_id,version_id,runtime_identity_id,native_namespace_id,seed_json) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
            [...seedKey, JSON.stringify(seed)],
          );
          row = await this.db.get<{ seed_json: string }>(
            "SELECT seed_json FROM checkout_storage_hyperv_seeds WHERE owner_id=? AND version_id=? AND runtime_identity_id=? AND native_namespace_id=?",
            seedKey,
          );
        }
        if (!row)
          throw new Error("Hyper-V original Workspace seed not committed");
        const seed = hyperVWorkspaceSeedSchema.parse(JSON.parse(row.seed_json));
        return {
          slotId: w.slotId,
          name: w.name,
          source: "template" as const,
          layers: [seed.layer],
          diskId: slotGuid(w.versionId + ":disk"),
          partitionId: slotGuid(w.versionId + ":partition"),
          ...(seed.initializeFilesystem && {
            initializeFilesystem: seed.initializeFilesystem,
          }),
        };
      }),
    );
    return hyperVCheckoutProvisionSchema.parse({
      volumes: {
        system: {
          slotId: nativeSystem?.slotId ?? checkout.disks.systemVersionId,
          source: systemLayers ? "version" : "template",
          layers: systemLayers ?? [sources.sealedSystem!],
        },
        workspaces,
      },
      ...(retainedSystemAccess && { retainedSystemAccess }),
    });
  };
  resolveCaptureAllocation = async (
    fence: CheckoutOperationFence,
  ): Promise<ProvisionPlan> => this.claim(fence).input.plan;
  readCapturePlan = async (
    fence: CheckoutOperationFence,
  ): Promise<CapturePlan> => this.claim(fence).capture;
  readCommittedCheckoutAcceptance = async (
    fence: CheckoutOperationFence,
  ): Promise<HyperVStorageAcceptance | undefined> => {
    const current = this.claim(fence);
    const receipt = await this.storage.getSaveReceipt(
      current.owner,
      fence.operationId,
    );
    if (!receipt) return undefined;
    const disks = await Promise.all(
      current.capture.targets.map(async (target) => {
        const row = await this.db.get<{ evidence_json: string }>(
          "SELECT evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND kind='local'",
          [current.owner, target.replicaId],
        );
        if (!row)
          throw new Error("Committed Hyper-V disk replica is unavailable");
        const evidence = JSON.parse(row.evidence_json) as {
          nativeReceipt?: { slotId: string; digest: string; sizeBytes: number };
        };
        if (!evidence.nativeReceipt)
          throw new Error("Committed Hyper-V physical receipt is unavailable");
        const { slotId, digest, sizeBytes } = evidence.nativeReceipt;
        return { slotId, digest, sizeBytes };
      }),
    );
    return hyperVStorageAcceptanceSchema.parse({
      operationId: fence.operationId,
      stopPointId: receipt.stopPointId,
      disks,
    });
  };
  tartCapture = async (capture: CapturePlan) => ({
    plan: this.claim(capture.fence).input.plan,
    receive: (result: NativeCapture) => this.recordCapturedReplicas(result),
  });
  recordCapturedReplicas = async (
    result: NativeCapture,
    nativeRuntimeNamespaceId?: string,
  ): Promise<void> => {
    const current = this.claim(result.proof.fence);
    const expected = current.input.plan.identity;
    const actual = result.identity;
    if (
      actual.installationId !== expected.installationId ||
      actual.runtimeIdentityId !== expected.runtimeIdentityId ||
      actual.connectionRevisionId !== expected.connectionRevisionId ||
      actual.allocationId !== expected.allocationId ||
      actual.generation !== expected.generation ||
      actual.controlVersion !== expected.controlVersion ||
      actual.operationId !== expected.operationId ||
      actual.purpose !== "tenant" ||
      (nativeRuntimeNamespaceId !== undefined &&
        nativeRuntimeNamespaceId !== current.nativeRuntimeNamespaceId) ||
      !matchesCapturePlan(current.capture, result.proof)
    )
      throw new Error("Checkout native receipt does not own the original save");
    // Execution-state capture requires its own charged/protected receipt and is not enabled by disk-only registration.
    if (result.proof.nativeCheckpoint)
      throw new Error(
        "Native execution custody is not qualified for this return",
      );
    const captured = result.capturedIdentity ?? actual;
    if (
      captured.installationId !== actual.installationId ||
      captured.runtimeIdentityId !== actual.runtimeIdentityId ||
      captured.allocationId !== actual.allocationId ||
      captured.generation !== actual.generation ||
      captured.purpose !== "tenant" ||
      captured.controlVersion < current.capture.fence.controlVersion ||
      captured.controlVersion > actual.controlVersion
    )
      throw new Error("Checkout original captured identity mismatch");
    const replicas = result.replicas.map((replica) => {
      const disk = result.proof.disks.find(
        (d) => d.replicaId === replica.replicaId,
      );
      if (!disk) throw new Error("Unexpected checkout replica");
      return {
        replicaId: replica.replicaId,
        evidenceId: disk.evidenceId,
        locationRef: replica.locationRef,
        runtimeIdentityId: expected.runtimeIdentityId,
        nodeId: current.nodeId,
        retainedBytes: replica.chargedBytes,
        roots: [],
        ...(replica.blankSeed &&
          current.backendKind === "docker" && { blankSeed: replica.blankSeed }),
        releaseAuthority: {
          backendKind: current.backendKind,
          nodeId: current.nodeId,
          nativeRuntimeNamespaceId: current.nativeRuntimeNamespaceId,
          identity: { ...captured, purpose: "tenant" as const },
          saveFence: current.capture.fence,
        },
        ...(nativeRuntimeNamespaceId && {
          nativeRuntimeNamespaceId,
          nativeReceipt: replica,
          ...(result.vmId && { nativeVmId: result.vmId }),
          captureOperationId: result.proof.fence.operationId,
        }),
      };
    });
    await current.input.plan.cleanupAuthorization!.liveClaim!.renew();
    await this.storage.completeSave(
      current.owner,
      current.capture.fence.operationId,
      result.proof,
      replicas,
    );
  };
  async reconcile(input: StorageReturnRequest): Promise<StorageReturnProgress> {
    const bound = input.plan.resolved.checkout;
    if (
      !bound ||
      !input.plan.cleanupAuthorization ||
      !input.plan.cleanupAuthorization.liveClaim
    )
      return { state: "unsupported" };
    const { fence } = input;
    if (
      bound.fence.allocationId !== fence.allocationId ||
      bound.fence.generation !== fence.generation ||
      bound.fence.ticketId !== fence.ticketId ||
      bound.fence.leaseId !== fence.leaseId ||
      input.plan.identity.allocationId !== fence.allocationId ||
      input.plan.identity.generation !== fence.generation ||
      input.plan.identity.controlVersion < fence.controlVersion
    )
      return { state: "unknown" };
    const capture = await this.storage.capturePlan(
      bound.consumerId,
      fence.operationId,
    );
    if (capture.checkoutId !== input.checkoutId) return { state: "unknown" };
    if (!sameFence(capture.fence, fence)) return { state: "unknown" };
    const row = await this.db.get<{
      node_id: string;
      backend_kind: string;
      native_id: string;
    }>(
      "SELECT a.node_id,n.backend_kind,ri.native_id FROM allocations a JOIN nodes n ON n.id=a.node_id JOIN runtime_identities ri ON ri.id=a.runtime_identity_id WHERE a.id=? AND a.ticket_id=? AND a.generation=? AND a.control_version=? AND a.runtime_identity_id=?",
      [
        fence.allocationId,
        fence.ticketId,
        fence.generation,
        input.plan.identity.controlVersion,
        input.plan.identity.runtimeIdentityId,
      ],
    );
    if (!row) return { state: "unknown" };
    const confirmed = await this.db.get<Confirmation>(
      "SELECT stop_point_id,compute_exit_json FROM checkout_storage_return_confirmations WHERE owner_id=? AND save_operation_id=?",
      [bound.consumerId, fence.operationId],
    );
    if (confirmed) {
      const receipt = await this.storage.getSaveReceipt(
        bound.consumerId,
        fence.operationId,
      );
      if (!receipt || receipt.stopPointId !== confirmed.stop_point_id)
        return { state: "unknown" };
      const computeExit = computeExitOf(confirmed);
      return {
        state: "complete",
        receipt: { saveReceipt: receipt, transferredResources: [] },
        ...(computeExit && { computeExit }),
      };
    }
    const provider = this.providers[row.backend_kind];
    if (!canCapture(provider)) return { state: "unsupported" };
    if (this.active.has(fence.operationId)) return { state: "partial" };
    this.active.set(fence.operationId, {
      input,
      capture,
      nodeId: row.node_id,
      owner: bound.consumerId,
      backendKind: row.backend_kind,
      nativeRuntimeNamespaceId: row.native_id,
    });
    try {
      // Hyper-V acceptance is independently replayable after the B ledger commits.
      // A lost acceptance ACK must not recapture a VM that is already absent.
      let receipt = await this.storage.getSaveReceipt(
        bound.consumerId,
        fence.operationId,
      );
      let stopPointId = receipt?.stopPointId;
      if (!provider.acceptCheckoutStorage || !receipt) {
        const proof = await provider.captureStoppedCheckout(capture);
        this.claim(fence);
        await input.plan.cleanupAuthorization.liveClaim.renew();
        receipt = await this.storage.getSaveReceipt(
          bound.consumerId,
          fence.operationId,
        );
        if (
          !matchesCapturePlan(capture, proof) ||
          !receipt ||
          receipt.stopPointId !== proof.stopPointId
        )
          return { state: "partial" };
        stopPointId = proof.stopPointId;
      }
      if (!receipt || !stopPointId) return { state: "partial" };
      const nativeExit = await provider.acceptCheckoutStorage?.(fence);
      this.claim(fence);
      await input.plan.cleanupAuthorization.liveClaim.renew();
      const computeExit = nativeExit && {
        verifiedAtMs: nativeExit.verifiedAtMs,
        destructionReceipts: [nativeExit],
      };
      await this.db.run(
        "INSERT INTO checkout_storage_return_confirmations(owner_id,save_operation_id,stop_point_id,compute_exit_json) VALUES(?,?,?,?) ON CONFLICT(owner_id,save_operation_id) DO NOTHING",
        [
          bound.consumerId,
          fence.operationId,
          stopPointId,
          computeExit ? JSON.stringify(computeExit) : null,
        ],
      );
      const final = await this.db.get<Confirmation>(
        "SELECT stop_point_id,compute_exit_json FROM checkout_storage_return_confirmations WHERE owner_id=? AND save_operation_id=?",
        [bound.consumerId, fence.operationId],
      );
      if (final?.stop_point_id !== stopPointId) return { state: "unknown" };
      const persistedExit = computeExitOf(final);
      return {
        state: "complete",
        receipt: { saveReceipt: receipt, transferredResources: [] },
        ...(persistedExit && { computeExit: persistedExit }),
      };
    } finally {
      this.active.delete(fence.operationId);
    }
  }
}
