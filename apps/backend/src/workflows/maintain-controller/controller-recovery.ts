import {
  RecoveryControlPlanSchema,
  RecoveryStateSchema,
  type RecoveryControlPlan,
} from "@hitchlet/contracts/internal";
import {
  RecoveryApprovalPolicy,
  type NodeRuntimeProfile,
  type OpenRestoreSecrets,
  type QuarantinedNodeFacts,
  type RecoveryConnectionTransport,
  type RecoveryIsolationFacts,
  type RecoveryState,
  type RecoveryStore,
  type RestoredAllocationApproval,
  type RestoredAllocationFacts,
  type RestoreBackupInput,
  type RestoreBackupResult,
  type RestoreLedger,
} from "@hitchlet/maintenance";

export { RecoveryControlPlanSchema } from "@hitchlet/contracts/internal";

/**
 * Restores the local ledger and verifies copied, encrypted secrets through injected adapters.
 * @param input - The isolated restore destination and backup sources.
 * @param restore - Verified offline restore adapter.
 * @param openSecrets - Encrypted secret store opener supplied by the deployment.
 * @param now - Controller clock used to date the new recovery operation.
 * @returns The new recovery identity and administrator token.
 */
export function restoreBackup(
  input: RestoreBackupInput,
  restore: RestoreLedger,
  openSecrets: OpenRestoreSecrets,
  now = Date.now,
): Promise<RestoreBackupResult> {
  return restore(input, openSecrets, now);
}

const recoveryApproval = new RecoveryApprovalPolicy();

/** External verification must prove old credentials are rejected, not merely
 * timed out, and new credentials still address the same immutable Engine. */
export async function acceptRecoveryControls(
  store: RecoveryStore,
  raw: RecoveryControlPlan,
  verify: {
    provider: (oldRevisionId: string, newRevisionId: string) => Promise<void>;
    runtime: (
      oldProfile: NodeRuntimeProfile,
      newProfile: NodeRuntimeProfile,
      nodeId: string,
    ) => Promise<{ controllerEpoch: number; unknownResources: number }>;
  },
  now = Date.now,
) {
  const plan = RecoveryControlPlanSchema.parse(raw),
    context = await store.context();
  if (!context?.recovery) throw new Error("No isolated recovery pending");
  const state = RecoveryStateSchema.parse(context.recovery);
  if (state.stage !== "controls_required")
    throw new Error("Control takeover already recorded");
  const transports: Record<string, RecoveryConnectionTransport> = {};
  let epochFloor = 0;
  const quarantinedNodes: string[] = [];
  // A Runtime identity has exactly one Node (schema UNIQUE); several logical
  // connections may point at it. Revoke every historical connection credential,
  // then authenticate the single Agent once rather than trusting a first match.
  for (const old of state.oldConnectionRevisions) {
    const next = plan.connections.filter(
      (c) => c.connectionId === old.connectionId,
    );
    if (next.length !== 1 || next[0]!.revisionId === old.revisionId)
      throw new Error(
        "Each restored connection requires one new verified revision",
      );
    const revision = await store.activatedRevision(
      next[0]!.revisionId,
      old.connectionId,
    );
    if (
      !revision ||
      revision.runtimeIdentityId !== old.runtimeIdentityId ||
      revision.secretVersionRef === old.secretVersionRef
    )
      throw new Error(
        "Provider credential must be rotated and activated on the same Engine",
      );
    await verify.provider(old.revisionId, next[0]!.revisionId);
  }
  for (const oldRuntime of state.oldRuntimeProfiles) {
    const runtime = plan.runtimes.filter((r) => r.nodeId === oldRuntime.nodeId);
    if (
      runtime.length !== 1 ||
      runtime[0]!.runtimeProfile.runtimeAgent.tokenSecretRef ===
        oldRuntime.runtimeProfile.runtimeAgent.tokenSecretRef
    )
      throw new Error("Runtime bearer must be rotated");
    const evidence = await verify.runtime(
      oldRuntime.runtimeProfile,
      runtime[0]!.runtimeProfile,
      oldRuntime.nodeId,
    );
    epochFloor = Math.max(epochFloor, evidence.controllerEpoch);
    if (evidence.unknownResources > 0) quarantinedNodes.push(oldRuntime.nodeId);
    const connection = state.oldConnectionRevisions.find(
      (c) => c.runtimeIdentityId === oldRuntime.runtimeIdentityId,
    );
    if (!connection)
      throw new Error("Runtime Agent has no verified provider connection");
    transports[oldRuntime.runtimeIdentityId] = {
      connectionRevisionId: plan.connections.find(
        (c) => c.connectionId === connection.connectionId,
      )!.revisionId,
      runtimeProfile: runtime[0]!.runtimeProfile,
    };
  }
  const nextState: RecoveryState = {
    ...state,
    stage: "reconciling",
    quarantinedNodes,
  };
  await store.acceptControls({
    expectedVersion: context.version,
    expectedState: state,
    nextState,
    transports,
    epochFloor,
    acceptedAtMs: now(),
  });
}

/**
 * Approves reconciled restored allocations after authenticated control takeover.
 * @param store - Recovery persistence and audit port.
 * @param actor - Administrator approving recovery.
 * @param requestId - Audit request identity.
 * @param reason - Explicit administrator approval reason.
 * @param now - Controller clock for approval fences and audit time.
 */
export async function approveRecovery(
  store: RecoveryStore,
  actor: string,
  requestId: string,
  reason: string,
  now = Date.now,
) {
  const context = await store.context();
  if (!context?.recovery) throw new Error("No recovery pending");
  const state = RecoveryStateSchema.parse(context.recovery);
  if (state.stage !== "reconciling")
    throw new Error("External control has not been reacquired");
  // The ordinary integrity reconciler proves the full persisted manifest under
  // the newly authenticated transport. Keep valid ready leases and Claims;
  // uncertainty consumes capacity and requires a disabled Node.
  const active = await store.activeAllocations();
  const controllerEpoch = await store.epoch();
  const time = now();
  const isolation: RecoveryIsolationFacts = {
    restoredAllocationIds: state.restoredAllocationIds,
    restoredRuntimeNodeIds: state.oldRuntimeProfiles.map(
      (profile): string => profile.nodeId,
    ),
  };
  let validBeforeMs: number | null = null;
  for (const allocation of active) {
    const facts: RestoredAllocationFacts = {
      id: allocation.id,
      purpose: allocation.purpose,
      nodeId: allocation.nodeId,
      observedState: allocation.observedState,
      phase: allocation.phase,
      leaseState: allocation.leaseState,
      expiresAtMs: allocation.expiresAtMs,
      integrity: allocation.integrity,
      controllerEpoch: allocation.controllerEpoch,
      admission: allocation.admission,
      controlVersion: allocation.controlVersion,
      operationControlVersion: allocation.operationControlVersion,
    };
    // Validation has no tenant Lease. Its authenticated takeover inventory is
    // sufficient to keep it isolated, never to publish it or release its Claim.
    const approval: RestoredAllocationApproval | undefined =
      recoveryApproval.approveAllocation(facts, {
        restoredAtMs: state.restoredAtMs,
        now: time,
        controllerEpoch,
        isolation,
      });
    if (approval === undefined)
      throw new Error(
        "Every restored allocation requires fresh matching integrity evidence or explicit cleanup",
      );
    if (approval.validBeforeMs !== null)
      validBeforeMs = Math.min(
        validBeforeMs ?? approval.validBeforeMs,
        approval.validBeforeMs,
      );
  }
  const quarantinedNodes: QuarantinedNodeFacts[] = await Promise.all(
    state.quarantinedNodes.map(async (nodeId) => ({
      nodeId,
      admission: await store.nodeAdmission(nodeId),
    })),
  );
  if (!recoveryApproval.keepsQuarantinedNodesDisabled(quarantinedNodes))
    throw new Error("Unknown resources require their Node to remain disabled");
  await store.approve({
    expectedVersion: context.version,
    state,
    allocations: active,
    actor,
    requestId,
    reason,
    approvedAtMs: time,
    controllerEpoch: controllerEpoch ?? null,
    validBeforeMs,
  });
}
