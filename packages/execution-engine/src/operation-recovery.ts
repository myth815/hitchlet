import type {
    FailedOperationFacts,
    OperationDeferral,
    OperationRetryStore,
} from "@hitchlet/execution-contract";
import { isExecutionMode } from "./execution-registry.js";

/** Decides how failed and uncertain allocation operations can resume. */
export class OperationRecovery
{
    /**
     * Checks whether an administrator may request a retry for this operation.
     * @param kind - Durable operation kind.
     * @param state - Current operation state.
     * @param executionMode - Runtime recorded for the original allocation.
     * @returns Whether the operation belongs to a retryable allocation action.
     */
    public static canRetry(kind: unknown, state: unknown, executionMode: unknown): boolean
    {
        return state === "failed" && isExecutionMode(executionMode) &&
            (kind === "allocation.provision" || kind === "allocation.cleanup");
    }

    /**
     * Determines the next state and observation time of the original operation.
     * @param attempt - Recorded attempt number.
     * @param now - Current epoch time in milliseconds.
     * @param diagnostic - Explanation attached to this attempt.
     * @param readinessDeadline - End of the native readiness wait, if active.
     * @param provisionDeadline - Existing deadline for journal-driven VM provisioning.
     * @returns The decision to commit under the existing operation fence.
     */
    public static defer(
        attempt: number,
        now: number,
        diagnostic: string,
        readinessDeadline?: number | null,
        provisionDeadline?: number,
    ): OperationDeferral
    {
        const pendingUntil: number | undefined = readinessDeadline ?? provisionDeadline;
        const delay: number = attempt >= 5
            ? 300_000
            : Math.min(300_000, 2_000 * 2 ** Math.min(attempt - 1, 8));
        return {
            state: pendingUntil === undefined && readinessDeadline !== null && attempt >= 5 ? "failed" : "unknown",
            nextCheckAtMs: pendingUntil === undefined ? now + (readinessDeadline === null ? 2_000 : delay) : Math.min(pendingUntil, now + 2_000),
            diagnostic: diagnostic.slice(0, 160),
            readinessPending: readinessDeadline !== undefined,
        };
    }

    /**
     * Restarts the existing failed operation with its own lifecycle identity.
     * @param store - Reader and atomic retry writer.
     * @param operationId - Original operation identity.
     * @param reason - Operator's reason for restarting the operation.
     * @param now - Current epoch time in milliseconds.
     * @param expectedVersion - Operator's observed version, when supplied.
     * @param audit - Existing management author and request identity.
     * @returns Whether the original failed version still permitted retry.
     */
    public static async retry(
        store: OperationRetryStore,
        operationId: string,
        reason: string,
        now: number,
        expectedVersion?: number,
        audit?: Parameters<OperationRetryStore["commitRetry"]>[0]["audit"],
    ): Promise<boolean>
    {
        if (!reason.trim() || reason.length > 500)
        {
            throw new RangeError("Retry reason must contain 1-500 characters");
        }
        const facts: FailedOperationFacts | undefined = await store.readFailedOperation(operationId);
        if (!facts || (expectedVersion !== undefined && facts.version !== expectedVersion))
        {
            return false;
        }
        await store.commitRetry({ ...facts, reason: reason.trim(), now, ...(audit ? { audit } : {}) });
        return true;
    }
}
