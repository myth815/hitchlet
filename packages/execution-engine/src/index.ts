export {
  configuredExecutionModes,
  executionDefinitions,
  executionEnabled,
  isExecutionMode,
  type ExecutionMode,
  type ExecutionSelection,
} from "./execution-registry.js";
export { ExecutionProviderDispatcher } from "./execution-dispatcher.js";
export {
  classifyInfrastructureAudit,
  classifyIntegrityAudit,
  type InfrastructureAuditDecision,
  type InfrastructureAuditFacts,
  type InfrastructureAuditIdentity,
  type IntegrityAuditDecision,
  type IntegrityAuditFacts,
} from "./integrity-audit.js";
export { validateExecutionInspection } from "./inspection.js";
export {
  reconcileRuntimeIntegrity,
  type InfrastructureAuditWrite,
  type IntegrityAuditCandidate,
  type IntegrityAuditClaim,
  type IntegrityAuditWrite,
  type IntegrityManifestEntry,
  type RuntimeRecoveryEffects,
} from "./runtime-recovery.js";
export {
  executeProvisionLifecycle,
  type ProvisionLifecycleEffects,
  type ProvisionLifecycleFacts,
  type ProvisionSubject,
} from "./provision-lifecycle.js";
export {
  buildProvisionPlan,
  type ProvisionComponentFacts,
  type ProvisionPlanningFacts,
} from "./provision-planning.js";
export {
  AllocationCreateCalls,
  executeAllocationAttempt,
  recoverExhaustedProvision,
  withOperationClaim,
  type AllocationAttemptFailure,
  type ExhaustedProvisionEffects,
} from "./operation-attempt.js";
export { OperationRecovery } from "./operation-recovery.js";
export {
  OperationWorker,
  type OperationLifecycle,
  type OperationWorkerDependencies,
  type OperationWorkerOptions,
} from "./operation-worker.js";
export { FrozenProvisionPlanner } from "./frozen-provision-planner.js";
export type { ProviderFailureEvidence } from "./operation-failure.js";
export type { ExecutionImageValidations, OperationWorkerStore } from "./operation-store.js";
