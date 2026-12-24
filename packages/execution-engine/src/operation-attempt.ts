import type { Inspection, OwnedResource } from "@hitchlet/execution-contract";
import type { ExecutionFailure } from "@hitchlet/contracts/internal";

/**
 * Tracks create calls still executing in this controller process.
 * @remarks The guard cannot establish whether a remote request completed.
 */
export class AllocationCreateCalls
{
    /** Allocation keys with an active create call. */
    private readonly active: Set<string> = new Set<string>();

    /**
     * Reports whether an allocation has an active create.
     * @param allocationKey - Installation-qualified allocation identifier.
     * @returns Whether this process still owns an active create call.
     */
    public has(allocationKey: string): boolean
    {
        return this.active.has(allocationKey);
    }

    /**
     * Marks a create call as active in this process.
     * @param allocationKey - Installation-qualified allocation identifier.
     */
    public enter(allocationKey: string): void
    {
        this.active.add(allocationKey);
    }

    /**
     * Releases the local create guard after the call has returned.
     * @param allocationKey - Installation-qualified allocation identifier.
     */
    public leave(allocationKey: string): void
    {
        this.active.delete(allocationKey);
    }
}

/** Claimed attempt's facts needed to select the next operation. */
export interface AllocationAttempt
{
    /** Installation-qualified allocation identifier. */
    readonly allocationKey: string;
    /** Whether this intent creates the allocation. Other allocation intents clean it up. */
    readonly provision: boolean;
    /** Whether the allocation is still intended to exist. */
    readonly desiredPresent: boolean;
    /** Number of attempts counted by the durable claim. */
    readonly attemptCount: number;
    /** Whether this claim requires a durable create ownership journal. */
    readonly requiresCreateJournal: boolean;
    /** Keeps the original claim live during a long-running native provision. */
    readonly renewWhileProvisioning?: boolean;
    /** Number of attempts after which to inspect, or null for journal-driven recovery. */
    readonly createAttemptLimit: number | null;
}

/** Safe reason and timing supplied by the provider failure translator. */
export interface AllocationAttemptFailure
{
    /** Durable failure or pending diagnostic code. */
    readonly diagnostic: string;
    /** Provider detail safe to include in the operation history. */
    readonly detail?: ExecutionFailure;
    /** Deadline for the current readiness wait, if applicable. */
    readonly waitUntil?: number | null;
    /** Whether qualification failed and must also enter termination. */
    readonly terminateValidation?: boolean;
    /** Decision on a confirmed native failure of the original tenant allocation. */
    readonly dockerRecovery?: "restart" | "return";
}

/** Effects bound to one claimed operation by the controller. */
export interface AllocationAttemptEffects
{
    /**
     * Checks whether this create can be reconciled through its durable journal.
     * @returns Whether the claimed operation includes the supported journal.
     */
    hasCreateJournal(): boolean;

    /**
     * Revalidates and renews the existing ownership fence without extending the original deadline.
     * @returns The current ownership receipt.
     */
    renew(): Promise<unknown>;

    /**
     * Performs or reconciles the original provision operation.
     * @param signal - Cancellation of the active native operation.
     */
    provision(signal?: AbortSignal): Promise<void>;

    /**
     * Inspects actual resources after reaching the provider attempt budget.
     * @param signal - Cancellation of the active inspection.
     */
    inspectExhaustedProvision(signal?: AbortSignal): Promise<void>;

    /**
     * Cleans up or reconciles the original allocation.
     */
    cleanup(): Promise<void>;

    /**
     * Records a deferred attempt using the current ownership fence.
     * @param diagnostic - Reason for deferral.
     * @param detail - Safe provider details, when available.
     * @param waitUntil - Existing overall deadline for a pending readiness check.
     * @param dockerRecovery - Decision for the original Docker allocation.
     */
    defer(
        diagnostic: string,
        detail?: ExecutionFailure,
        waitUntil?: number | null,
        dockerRecovery?: AllocationAttemptFailure["dockerRecovery"],
    ): Promise<void>;

    /**
     * Converts a provider failure to results understood by the execution engine.
     * @param error - Error reported by the current attempt.
     * @returns Normalized result for the original operation.
     */
    classifyFailure(error: unknown): AllocationAttemptFailure;

    /**
     * Records termination of the existing qualification after an execution failure.
     */
    terminateValidation(): Promise<void>;
}

/**
 * Executes one claimed intent and preserves the local guard until provider work returns.
 * @param calls - Shared in-process guard for existing allocation creates.
 * @param attempt - Current durable claim information relevant to dispatch.
 * @param effects - Controller operations bound to the claimed identity.
 */
export async function executeAllocationAttempt(
    calls: AllocationCreateCalls,
    attempt: AllocationAttempt,
    effects: AllocationAttemptEffects,
): Promise<void>
{
    if (calls.has(attempt.allocationKey))
    {
        await effects.defer("create_call_in_flight");
        return;
    }

    const trackFlight: boolean = attempt.provision && attempt.requiresCreateJournal;
    if (trackFlight)
    {
        calls.enter(attempt.allocationKey);
    }

    try
    {
        if (!attempt.provision)
        {
            await effects.cleanup();
            return;
        }

        if (!attempt.desiredPresent)
        {
            await effects.defer("allocation_terminated");
            return;
        }

        if (trackFlight && !effects.hasCreateJournal())
        {
            await effects.defer("untracked_create_outcome_unknown");
            return;
        }

        if (trackFlight || attempt.renewWhileProvisioning)
        {
            await withOperationClaim(effects.renew, provisionOrInspect.bind(undefined, effects, attempt));
        }
        else
        {
            await provisionOrInspect(effects, attempt);
        }
    }
    catch (error: unknown)
    {
        const failure: AllocationAttemptFailure = effects.classifyFailure(error);
        await effects.defer(failure.diagnostic, failure.detail, failure.waitUntil, failure.dockerRecovery);
        if (failure.terminateValidation)
        {
            await effects.terminateValidation();
        }
    }
    finally
    {
        if (trackFlight)
        {
            calls.leave(attempt.allocationKey);
        }
    }
}

/** Effects for reconciling a provider attempt after the bounded attempt budget. */
export interface ExhaustedProvisionEffects
{
    /**
     * Inspects provider state after create attempts are exhausted.
     * @returns Current provider inspection.
     */
    inspect(): Promise<Inspection>;
    /**
     * Persists resources confirmed by the final inspection.
     * @param resources - Complete resource set from the final inspection.
     */
    recordObserved(resources: readonly OwnedResource[]): Promise<void>;
    /**
     * Checks whether any create intent remains unresolved.
     * @returns Whether an unresolved create effect remains.
     */
    hasUnknownCreateEffects(): Promise<boolean>;
    /**
     * Completes provisioning when the final inspection found usable resources.
     */
    provisionObserved(): Promise<void>;
    /**
     * Terminates the existing validation after its final attempt failed.
     */
    terminateValidation(): Promise<void>;
    /**
     * Defers the operation with the final recovery reason.
     * @param reason - Final recovery diagnostic.
     */
    defer(reason: string): Promise<void>;
}

/**
 * Reconciles the final attempt without issuing another provider create call.
 * @param purpose - Whether a failed validation should be terminated after unresolved recovery.
 * @param effects - Operations tied to the original allocation and its durable claim.
 */
export async function recoverExhaustedProvision(
    purpose: "validation" | "other",
    effects: ExhaustedProvisionEffects,
): Promise<void>
{
    const inspection: Inspection = await effects.inspect();
    if (inspection.presence === "present")
    {
        await effects.recordObserved(inspection.evidence.objects);
        if (!(await effects.hasUnknownCreateEffects()))
        {
            await effects.provisionObserved();
            return;
        }
    }
    if (purpose === "validation")
    {
        await effects.terminateValidation();
        await effects.defer("validation_execution_failed");
        return;
    }
    await effects.defer(
        inspection.presence === "unknown"
            ? `exhausted_inspection_${inspection.reason}`
            : inspection.presence === "present"
                ? "exhausted_inspection_found_resources"
                : "exhausted_inspection_absent",
    );
}

/**
 * Selects another provision attempt or an inspection of the exhausted attempt.
 * @param effects - Current attempt's actual provider work.
 * @param attempt - Frozen capabilities and attempt count recorded by the durable claim.
 * @param signal - Cancellation of the active native operation.
 */
async function provisionOrInspect(effects: AllocationAttemptEffects, attempt: AllocationAttempt, signal?: AbortSignal): Promise<void>
{
    if (attempt.createAttemptLimit !== null && attempt.attemptCount >= attempt.createAttemptLimit)
    {
        await effects.inspectExhaustedProvision(signal);
    }
    else
    {
        await effects.provision(signal);
    }
}

/**
 * Renews the current owner fence while awaiting the provider.
 * @param renew - Revalidates and renews the same operation lease.
 * @param execute - Work protected by the current owner's fence.
 * @param stop - Optional cancellation from the lane owner.
 * @returns The result from the current claim owner.
 * @remarks Revocation cancels caller-owned I/O. Durable result fences still apply.
 */
export async function withOperationClaim<T>(
    renew: () => Promise<unknown>,
    execute: (signal: AbortSignal) => Promise<T>,
    stop?: AbortSignal,
): Promise<T>
{
    stop?.throwIfAborted();
    await renew();

    const controller: AbortController = new AbortController();
    const signal: AbortSignal = stop ? AbortSignal.any([controller.signal, stop]) : controller.signal;
    let pending: Promise<unknown> | undefined;

    /**
     * Renews only after the previous renewal finishes.
     */
    function tick(): void
    {
        if (!pending && !signal.aborted)
        {
            pending = renew().catch(markFailure).finally(clearPending);
        }
    }

    /**
     * Records the first failed renewal and stops further heartbeats.
     * @param error - Failure reported while renewing this owner's fence.
     */
    function markFailure(error: unknown): void
    {
        controller.abort(error);
    }

    /**
     * Stops tracking the settled renewal.
     */
    function clearPending(): void
    {
        pending = undefined;
    }

    const timer: ReturnType<typeof setInterval> = setInterval(tick, 10_000);
    timer.unref();
    try
    {
        signal.throwIfAborted();
        return await execute(signal);
    }
    finally
    {
        clearInterval(timer);
        await pending;
    }
}
