export {
  addResources,
  evaluateMachineAdmission,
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
  type Capacity,
  type CapacityClaimState,
} from "./claims.js";
export { isNodeObservationFresh } from "./observation.js";
export {
  hasValidUnmanagedComputeConsent,
  machinePolicyUpdateReasons,
  type MachinePolicyUpdateContext,
} from "./policy-update.js";
