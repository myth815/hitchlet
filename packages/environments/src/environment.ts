import {
    EnvironmentAvailability,
    EnvironmentLifecycleAction,
    EnvironmentPhase,
    EnvironmentReturnProgress,
    type EnvironmentActionTarget,
    type EnvironmentLifecycleFacts,
    type EnvironmentLifecycleView,
} from "@hitchlet/contracts/environment-lifecycle";

/** Represents one physical allocation generation and the last committed facts for it. */
export class Environment
{
    /** Snapshot copies committed facts so decisions and status share an identity and revision. */
    private readonly facts: EnvironmentLifecycleFacts;

    /**
     * Rehydrates the Environment from storage-decoded facts.
     * @param facts - Identity and state captured in one read.
     */
    public constructor(facts: EnvironmentLifecycleFacts)
    {
        this.facts = { ...facts };
    }

    /**
     * Projects the stable phase, technical availability, and actual return progress.
     * @returns A read-only status independent of Ticket progress and Lease rights.
     */
    public status(): EnvironmentLifecycleView
    {
        const phase: EnvironmentPhase = this.phase();
        return {
            phase,
            availability: this.availability(phase),
            returnProgress: this.returnProgress(phase),
        };
    }

    /**
     * Checks whether the original physical operation can still apply to this allocation.
     * @param action - Provisioning or return action represented by the caller's evidence.
     * @param target - The original allocation identity and control revision.
     * @returns Whether the current facts permit that action before the transaction rechecks it.
     * @remarks This check does not grant environmental access or perform a provider effect.
     */
    public allows(action: EnvironmentLifecycleAction, target: EnvironmentActionTarget): boolean
    {
        const { allocationId, generation, controlVersion, desiredState, cleanupStatus, deliveryVerified, drainRequested }: EnvironmentLifecycleFacts = this.facts;
        if (allocationId !== target.allocationId || generation !== target.generation || controlVersion !== target.controlVersion || cleanupStatus === "complete")
        {
            return false;
        }
        switch (action)
        {
            case EnvironmentLifecycleAction.BeginProvisioning:
            case EnvironmentLifecycleAction.ConfirmDelivery:
                return desiredState === "present" && !drainRequested && !deliveryVerified;
            case EnvironmentLifecycleAction.Reclaim:
            case EnvironmentLifecycleAction.ConfirmReturn:
                return desiredState === "absent";
        }
    }

    /**
     * Locates the allocation in the provisioning and return lifecycle.
     * @returns Its phase without folding raw observations into the lifecycle.
     */
    private phase(): EnvironmentPhase
    {
        const { cleanupStatus, desiredState, drainRequested, deliveryVerified }: EnvironmentLifecycleFacts = this.facts;
        if (cleanupStatus === "complete")
        {
            return EnvironmentPhase.Released;
        }
        if (desiredState === "absent")
        {
            return EnvironmentPhase.Reclaiming;
        }
        if (drainRequested)
        {
            return EnvironmentPhase.Draining;
        }
        return deliveryVerified ? EnvironmentPhase.Delivered : EnvironmentPhase.Preparing;
    }

    /**
     * Interprets current native observations after verified delivery.
     * @param phase - The allocation phase derived from this same snapshot.
     * @returns Technical readiness without considering lease usage.
     */
    private availability(phase: EnvironmentPhase): EnvironmentAvailability
    {
        const { deliveryVerified, desiredState, observedState }: EnvironmentLifecycleFacts = this.facts;
        if (phase === EnvironmentPhase.Reclaiming || phase === EnvironmentPhase.Released || desiredState === "stopped")
        {
            return EnvironmentAvailability.Unavailable;
        }
        if (!deliveryVerified)
        {
            return EnvironmentAvailability.NotReady;
        }
        if (observedState === "running")
        {
            return EnvironmentAvailability.Available;
        }
        return observedState === "unknown" ? EnvironmentAvailability.Unknown : EnvironmentAvailability.Unavailable;
    }

    /**
     * Reads cleanup progress only after an actual return request.
     * @param phase - The allocation phase derived from this same snapshot.
     * @returns Current return progress and any remaining obstruction.
     */
    private returnProgress(phase: EnvironmentPhase): EnvironmentReturnProgress
    {
        if (phase === EnvironmentPhase.Released)
        {
            return EnvironmentReturnProgress.Complete;
        }
        if (phase === EnvironmentPhase.Draining)
        {
            return EnvironmentReturnProgress.Pending;
        }
        if (phase !== EnvironmentPhase.Reclaiming)
        {
            return EnvironmentReturnProgress.NotRequested;
        }
        if (this.facts.cleanupRunning)
        {
            return EnvironmentReturnProgress.Running;
        }
        return this.facts.cleanupStatus === "blocked" ? EnvironmentReturnProgress.Blocked : EnvironmentReturnProgress.Pending;
    }
}
