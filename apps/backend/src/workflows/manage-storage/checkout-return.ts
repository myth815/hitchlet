import type { CapturePlan, CheckoutOperationFence, StoppedCheckoutProof } from "@hitchlet/contracts/internal";
import type { TartRuntimeCheckout } from "@hitchlet/contracts/internal";
import { matchesCapturePlan } from "@hitchlet/contracts/internal";
import type { ExecutionPort, ProvisionPlan } from "@hitchlet/execution-contract";
import type { StorageReturnPort, StorageReturnProgress, StorageReturnRequest } from "@hitchlet/environment-lifecycle";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteCheckoutStorage } from "@hitchlet/sqlite/checkout-storage";

type NativeCapture = {
  identity: { installationId: string; runtimeIdentityId: string; connectionRevisionId: string; allocationId: string; generation: number; controlVersion: number };
  proof: StoppedCheckoutProof;
  replicas: readonly { replicaId: string; locationRef: string; chargedBytes: number }[];
};
type CaptureProvider = ExecutionPort & {
  captureStoppedCheckout(plan: CapturePlan): Promise<StoppedCheckoutProof>;
};
type ActiveReturn = { input: StorageReturnRequest; capture: CapturePlan; nodeId: string; owner: string };

function sameFence(a: CheckoutOperationFence, b: CheckoutOperationFence): boolean {
  return a.operationId === b.operationId && a.ticketId === b.ticketId &&
    a.allocationId === b.allocationId && a.generation === b.generation &&
    a.leaseId === b.leaseId && a.controlVersion === b.controlVersion;
}
function canCapture(p: ExecutionPort | undefined): p is CaptureProvider {
  return !!p && "captureStoppedCheckout" in p && typeof p.captureStoppedCheckout === "function";
}

/** Application boundary for protected native replicas; the original ledger owns the save identity. */
export class CheckoutReturnCoordinator implements StorageReturnPort {
  private readonly storage: SQLiteCheckoutStorage;
  private readonly active = new Map<string, ActiveReturn>();
  private providers: Readonly<Record<string, ExecutionPort | undefined>> = {};
  constructor(private readonly db: Storage) { this.storage = new SQLiteCheckoutStorage(db); }
  bindProviders(providers: Readonly<Record<string, ExecutionPort | undefined>>): void { this.providers = providers; }
  private claim(fence: CheckoutOperationFence): ActiveReturn {
    const current = this.active.get(fence.operationId);
    if (!current || !sameFence(current.capture.fence, fence)) throw new Error("Checkout save has no original active cleanup claim");
    current.input.plan.cleanupAuthorization?.liveClaim?.signal.throwIfAborted();
    return current;
  }
  /** Exact local protected replicas are resolved from the owner ledger, never from consumer paths. */
  tartOpen = async (plan: ProvisionPlan): Promise<TartRuntimeCheckout | undefined> => {
    const checkout = plan.resolved.checkout;
    if (!checkout) return undefined;
    const current = await this.db.get<{node_id:string}>(
      "SELECT node_id FROM allocations WHERE id=? AND ticket_id=? AND generation=? AND runtime_identity_id=?",
      [plan.identity.allocationId,checkout.fence.ticketId,plan.identity.generation,plan.identity.runtimeIdentityId]);
    if (!current) throw new Error("Tart checkout source allocation identity unavailable");
    const sources = await this.storage.placementSources(checkout.consumerId,checkout.disks);
    const sourceFor = (versionId:string) => {
      const source = sources.find(s=>s.version.view.versionId===versionId);
      if (!source) throw new Error("Tart checkout version has no original protected source");
      const replica = source.replicas.find(row=>{
        if(row.kind!=="local") return false;
        const evidence=JSON.parse(row.evidence_json) as Record<string,unknown>;
        return evidence.replicaId===row.id && evidence.locationRef===row.location_ref &&
          evidence.nodeId===current.node_id && evidence.runtimeIdentityId===plan.identity.runtimeIdentityId &&
          typeof evidence.evidenceId==="string" && row.location_ref.startsWith("tart-local:");
      });
      return {version:source.version,replica:replica && {kind:"replica" as const,replicaId:replica.id,locationRef:replica.location_ref}};
    };
    const system = sourceFor(checkout.disks.systemVersionId);
    if (!system.replica && (system.version.view.parentVersionIds.length !== 0 ||
        system.version.chargedBytes !== 0 || !system.version.digests.every(d=>d===plan.artifact.digest)))
      throw new Error("Tart system version has no local verified replica");
    return {systemVersionId:checkout.disks.systemVersionId,...(system.replica && {system:system.replica}),
      workspaces: checkout.disks.workspaces.map(w=>{
        const found=sourceFor(w.versionId);
        if (!found.replica)
          throw new Error("Tart workspace version has no local verified replica");
        return {slotId:w.slotId,versionId:w.versionId,source:found.replica};
      }),execution:{mode:checkout.restoreExecution}};
  };
  resolveCaptureAllocation = async (fence: CheckoutOperationFence): Promise<ProvisionPlan> => this.claim(fence).input.plan;
  tartCapture = async (capture: CapturePlan) => ({
    plan: this.claim(capture.fence).input.plan,
    receive: (result: NativeCapture) => this.recordCapturedReplicas(result),
  });
  recordCapturedReplicas = async (result: NativeCapture, _nativeRuntimeNamespaceId?: string): Promise<void> => {
    const current = this.claim(result.proof.fence);
    const expected = current.input.plan.identity;
    const actual = result.identity;
    if (actual.installationId !== expected.installationId ||
        actual.runtimeIdentityId !== expected.runtimeIdentityId ||
        actual.connectionRevisionId !== expected.connectionRevisionId ||
        actual.allocationId !== expected.allocationId ||
        actual.generation !== expected.generation ||
        actual.controlVersion !== expected.controlVersion ||
        !matchesCapturePlan(current.capture, result.proof))
      throw new Error("Checkout native receipt does not own the original save");
    // Execution-state capture requires its own charged/protected receipt and is not enabled by disk-only registration.
    if (result.proof.nativeCheckpoint) throw new Error("Native execution custody is not qualified for this return");
    const replicas = result.replicas.map(replica => {
      const disk = result.proof.disks.find(d => d.replicaId === replica.replicaId);
      if (!disk) throw new Error("Unexpected checkout replica");
      return { replicaId: replica.replicaId, evidenceId: disk.evidenceId, locationRef: replica.locationRef,
        runtimeIdentityId: expected.runtimeIdentityId, nodeId: current.nodeId, retainedBytes: replica.chargedBytes, roots: [] };
    });
    await current.input.plan.cleanupAuthorization!.liveClaim!.renew();
    await this.storage.completeSave(current.owner, current.capture.fence.operationId, result.proof, replicas);
  };
  async reconcile(input: StorageReturnRequest): Promise<StorageReturnProgress> {
    const bound = input.plan.resolved.checkout;
    if (!bound || !input.plan.cleanupAuthorization || !input.plan.cleanupAuthorization.liveClaim) return { state: "unsupported" };
    const { fence } = input;
    if (bound.fence.allocationId !== fence.allocationId || bound.fence.generation !== fence.generation ||
        bound.fence.ticketId !== fence.ticketId || bound.fence.leaseId !== fence.leaseId ||
        input.plan.identity.allocationId !== fence.allocationId || input.plan.identity.generation !== fence.generation ||
        input.plan.identity.controlVersion < fence.controlVersion) return { state: "unknown" };
    const capture = await this.storage.capturePlan(bound.consumerId, fence.operationId);
    if (capture.checkoutId !== input.checkoutId) return { state:"unknown" };
    if (!sameFence(capture.fence, fence)) return { state: "unknown" };
    const row = await this.db.get<{ node_id: string; backend_kind: string }>(
      "SELECT a.node_id,n.backend_kind FROM allocations a JOIN nodes n ON n.id=a.node_id WHERE a.id=? AND a.ticket_id=? AND a.generation=? AND a.control_version=? AND a.runtime_identity_id=?",
      [fence.allocationId, fence.ticketId, fence.generation, input.plan.identity.controlVersion, input.plan.identity.runtimeIdentityId]);
    if (!row) return { state: "unknown" };
    const confirmed = await this.db.get<{ stop_point_id: string }>("SELECT stop_point_id FROM checkout_storage_return_confirmations WHERE owner_id=? AND save_operation_id=?", [bound.consumerId,fence.operationId]);
    if (confirmed) {
      const receipt = await this.storage.getSaveReceipt(bound.consumerId, fence.operationId);
      if (!receipt || receipt.stopPointId !== confirmed.stop_point_id) return { state:"unknown" };
      return { state:"complete", receipt:{ saveReceipt:receipt, transferredResources:[] } };
    }
    const provider = this.providers[row.backend_kind];
    if (!canCapture(provider)) return { state:"unsupported" };
    if (this.active.has(fence.operationId)) return { state:"partial" };
    this.active.set(fence.operationId,{input,capture,nodeId:row.node_id,owner:bound.consumerId});
    try {
      // Return only after provider confirms its native copy is safe independently of the original allocation.
      const proof = await provider.captureStoppedCheckout(capture);
      this.claim(fence);
      await input.plan.cleanupAuthorization.liveClaim.renew();
      const receipt = await this.storage.getSaveReceipt(bound.consumerId,fence.operationId);
      if (!matchesCapturePlan(capture,proof) || !receipt || receipt.stopPointId!==proof.stopPointId) return { state:"partial" };
      await this.db.run("INSERT INTO checkout_storage_return_confirmations(owner_id,save_operation_id,stop_point_id) VALUES(?,?,?) ON CONFLICT(owner_id,save_operation_id) DO NOTHING",[bound.consumerId,fence.operationId,proof.stopPointId]);
      const final = await this.db.get<{ stop_point_id:string }>("SELECT stop_point_id FROM checkout_storage_return_confirmations WHERE owner_id=? AND save_operation_id=?", [bound.consumerId,fence.operationId]);
      if (final?.stop_point_id !== proof.stopPointId) return { state:"unknown" };
      return { state:"complete", receipt:{saveReceipt:receipt,transferredResources:[]} };
    } finally { this.active.delete(fence.operationId); }
  }
}
