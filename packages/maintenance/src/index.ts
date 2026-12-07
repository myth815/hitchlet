/** Public maintenance coordination and storage-port contracts. */
export {
    MaintenanceCoordinator,
    type MaintenanceOperations,
    type PruneMaintenanceHistory,
} from "./coordinator.js";
export {
    bindingHash,
    executionConditionKey,
    executionContext,
    ownsDrain,
    powerReadyReasons,
    realShutdownReasons,
} from "./power/power-execution-policy.js";
export {
    advancePowerPreview,
    executionReasons,
    powerConditionKey,
    shutdownReasons,
    type PowerContext,
} from "./power/power-policy.js";
export {
    PowerExecutionLifecycle,
    type PowerExecutionEffect,
    type PowerExecutionTransition,
    type PowerMachinePatch,
    type PowerMaintenanceHoldReleaseEffect,
} from "./power/power-execution.js";
