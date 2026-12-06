export {
  evaluateMachineAdmission,
  isNodeObservationFresh,
  resourceKeys,
  zeroResources,
  type MachineAdmissionContext,
} from "@hitchlet/capacity";
export {
  collaboratorMaintenanceHoldMarker,
  loadMachineAdmission,
  machineAdmissionFence,
  policyContext,
  prepareMachineAdmission,
  type MachineAdmissionSnapshot,
} from "./host-admission/human-use-guard.js";
