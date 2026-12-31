import type { DockerFailure, ExecutionFailure } from "@hitchlet/contracts/internal";
import type { ClaimedOperation } from "@hitchlet/execution-contract";
import type { AllocationAttemptFailure } from "./operation-attempt.js";

/** Portable provider diagnostic and, when available, native health evidence. */
export interface ProviderFailureEvidence
{
    /** Sanitized native diagnostic. */
    readonly detail: ExecutionFailure;
    /** A frozen group cannot acquire the required single-workload project peer. */
    readonly unsupportedProjectGroup?: true;
    /** Pending Docker workload health, or a terminal native health result. */
    readonly validationHealthPending?: boolean;
    /** The existing Docker workload has not finished its startup tool session. */
    readonly startupToolsPending?: "activating" | "runtime_unavailable";
}

/**
 * Chooses how the original execution attempt responds to provider evidence.
 * @param operation - Original durable claim and its deadline.
 * @param evidence - Provider evidence translated by the application.
 * @returns Durable failure, deferral, or qualification termination decision.
 */
export function classifyAttemptFailure(
    operation: ClaimedOperation,
    evidence: ProviderFailureEvidence | undefined,
): AllocationAttemptFailure
{
    if (operation.kind === "allocation.provision" && evidence?.startupToolsPending)
    {
        return {
            diagnostic: evidence.startupToolsPending === "activating"
                ? "container_startup_tools_pending"
                : "container_runtime_readiness_unconfirmed",
            waitUntil: operation.deadlineMs,
        };
    }
    if (
        evidence?.validationHealthPending !== undefined &&
        operation.kind === "allocation.provision"
    )
    {
        if (evidence.validationHealthPending)
        {
            return {
                diagnostic: "container_healthcheck_pending",
                waitUntil: operation.deadlineMs,
            };
        }
        if (typeof operation.validationId === "string")
        {
            return {
                diagnostic: evidence.detail.category === "process_exited"
                    ? "container_process_exited"
                    : "container_healthcheck_unhealthy",
                detail: evidence.detail,
                terminateValidation: true,
            };
        }
    }
    if (operation.kind === "allocation.provision" && typeof operation.ticketId === "string" &&
        evidence?.detail.provider === "docker")
    {
        const failure: DockerFailure = evidence.detail;
        if (evidence.unsupportedProjectGroup)
        {
            return {
                diagnostic: "managed_endpoint_group_unsupported",
                detail: failure,
                dockerRecovery: "return",
            };
        }
        if (failure.category === "process_exited")
        {
            return {
                diagnostic: "container_process_exited",
                detail: failure,
                dockerRecovery: failure.containerState === "dead" ? "return" : "restart",
            };
        }
        if (operation.result.restartExistingDocker === true && failure.category === "configuration_mismatch")
        {
            return {
                diagnostic: failure.reasonCode ?? "container_recovery_configuration_mismatch",
                detail: failure,
                dockerRecovery: "return",
            };
        }
    }
    return {
        diagnostic: "execution_error",
        detail: evidence?.detail ?? {
            provider: "execution",
            stage: operation.kind === "allocation.provision" ? "provision" : "cleanup",
            category: "unclassified_error",
        },
    };
}
