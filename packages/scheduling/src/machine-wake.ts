/** Observed and requested machine state at the scheduling boundary. */
export interface WakeObservation
{
    /** Last known physical power state. */
    readonly observedPower: string;
    /** Explicit controller intent, including an operator's decision to keep the machine off. */
    readonly desiredPower: string;
    /** Last accepted machine observation in Unix milliseconds. */
    readonly updatedAtMs: number | undefined;
}

/** Approved wake policy projected independently of storage. */
interface WakePolicy
{
    /** Whether waking is enabled. */
    readonly enabled: boolean;
    /** Whether real wake actions are permitted rather than simulations. */
    readonly realActions: boolean;
    /** Whether demand from the scheduler is a valid trigger. */
    readonly wakeOnDemand: boolean;
    /** Whether forced physical power-off is prohibited. */
    readonly forbidsForcedPowerOff: boolean;
    /** Approved per-cycle attempt limit. */
    readonly maximumWakeAttempts: number | undefined;
}

/** Qualified wake behaviors. */
interface WakeCapabilities
{
    /** Whether the machine has a configured route and verification reports. */
    readonly routeVerified: boolean;
    /** Whether waking from sleep was verified. */
    readonly wakeFromSleep: boolean;
    /** Whether waking a physically off machine was verified. */
    readonly coldBoot: boolean;
    /** Whether waking a machine that may still be on is safe. */
    readonly wakeWhilePossiblyOn: boolean;
}

/** Verified shutdown facts and timing observed for the current power cycle. */
interface MachineShutdownEvidence
{
    /** Whether off state is backed by out-of-band evidence. */
    readonly outOfBandConfirmed: boolean;
    /** Whether the shutdown and its current cycle, transition, operation and receipt are recorded. */
    readonly accepted: boolean;
    /** Earliest allowed wake following the verified shutdown. */
    readonly wakeNotBeforeMs: number | undefined;
    /** Latest time for this pending power transition. */
    readonly transitionDeadlineMs: number | undefined;
}

/** Evidence needed to decide whether an off or sleeping machine can be selected. */
export interface MachineWakeEvidence
{
    /** Current machine state and observation timestamp. */
    readonly observation: WakeObservation;
    /** Current classified power lifecycle. */
    readonly lifecycle: string;
    /** Wake attempts in the current power cycle, if recorded. */
    readonly attempts: number | undefined;
    /** Configured wake policy. */
    readonly policy: WakePolicy;
    /** Verified machine capabilities. */
    readonly capabilities: WakeCapabilities;
    /** Evidence from shutdown or independent power observation. */
    readonly shutdown: MachineShutdownEvidence;
}

/**
 * Checks the initial observation before considering whether to wake a machine.
 * @param observation - Last accepted machine state and controller intent.
 * @param now - Current time in Unix milliseconds.
 * @returns Whether the observation is recent and the machine may be considered for wake.
 */
export function wakeObservationEligible(observation: WakeObservation, now: number): boolean
{
    return observation.desiredPower !== "off" && observation.updatedAtMs !== undefined
        && observation.updatedAtMs + 120_000 > now;
}

/**
 * Determines whether existing verified facts allow selecting a sleeping or off machine.
 * @param evidence - Machine state and approved wake behavior.
 * @param now - Current time in Unix milliseconds.
 * @returns Whether a wake can safely be attempted for this scheduling opportunity.
 */
export function canScheduleWake(evidence: MachineWakeEvidence, now: number): boolean
{
    const { observation, lifecycle, attempts, policy, capabilities, shutdown }: MachineWakeEvidence = evidence;
    const maximumAttempts: number | undefined = policy.maximumWakeAttempts;
    if (!wakeObservationEligible(observation, now) || !policy.enabled || !policy.realActions
        || !policy.wakeOnDemand || !policy.forbidsForcedPowerOff || maximumAttempts === undefined
        || !Number.isSafeInteger(maximumAttempts) || (attempts ?? maximumAttempts) >= maximumAttempts
        || !capabilities.routeVerified)
    {
        return false;
    }
    if (observation.observedPower === "sleeping")
    {
        return capabilities.wakeFromSleep;
    }
    if (observation.observedPower !== "off" && observation.observedPower !== "unknown")
    {
        return false;
    }
    if (!capabilities.coldBoot || lifecycle === "off_confirmed")
    {
        return capabilities.coldBoot && lifecycle === "off_confirmed"
            && observation.observedPower === "off" && shutdown.outOfBandConfirmed;
    }
    return observation.observedPower === "unknown" && lifecycle === "off_expected"
        && capabilities.wakeWhilePossiblyOn && shutdown.accepted
        && (shutdown.wakeNotBeforeMs ?? Number.POSITIVE_INFINITY) <= now
        && (shutdown.transitionDeadlineMs ?? 0) > now;
}
