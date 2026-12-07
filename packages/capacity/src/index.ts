export {
  addResources,
  evaluateMachineAdmission,
  evaluateObservedHostAdmission,
  manualInventoryPolicy,
  resourceKeys,
  zeroResources,
  type AdmissionState,
  type DependencyAllocation,
  type DependencyClaim,
  type DependencyNode,
  type MachineAdmissionContext,
  type NodeHealth,
  type PoolBudget,
  type Resources,
} from "./admission.js";
export {
  availableCapacity,
  claimConsumesCapacity,
  fits,
  fitsObservedHostBudget,
  type Capacity,
  type CapacityClaimState,
} from "./claims.js";
export {
  allowsDelegatedPool,
  delegatedPoolCapacity,
  type ChildEngineCapacity,
} from "./delegated-pool.js";
export {
  isNodeObservationFresh,
  NODE_OBSERVATION_MAX_AGE_MS,
} from "./observation.js";
export {
  hasValidUnmanagedComputeConsent,
  machinePolicyUpdateReasons,
  type MachinePolicyUpdateContext,
} from "./policy-update.js";
