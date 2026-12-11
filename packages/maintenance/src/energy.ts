import type { AcRecovery, DevicePowerAction, DevicePowerView, PowerSettings, WolRoute } from "@hitchlet/contracts/admin";

/** Capabilities supplied by the OS firmware setting alone. */
interface AcRecoveryPlan
{
    /** Power connection starts even a previously shut-down machine. */
    readonly wake: boolean;
    /**
     * Checks whether an interrupted host can start again on power return.
     * @param running - A live OS connection is present before interruption.
     * @returns Whether a power cycle can restart this host.
     */
    canRestart(running: boolean): boolean;
}

/**
 * Powering an outlet after a clean shutdown differs from cycling a running OS.
 * @param reported - Firmware evidence from the latest device inventory.
 * @param fallback - User declaration for devices without readable firmware.
 * @returns Supply-only capabilities, independent of WOL and outlet availability.
 */
export function planAcRecovery(reported: AcRecovery | null, fallback: AcRecovery | null): AcRecoveryPlan
{
    const mode: AcRecovery | null = reported ?? fallback;
    return {
        wake: mode === "always",
        canRestart: (running: boolean): boolean => mode === "always" || (running && mode === "lastState"),
    };
}

/** Facts read for one target and every dependent environment it supplies. */
export interface EnergyFacts
{
    /** Current configuration, independently of the admission switch. */
    readonly settings: PowerSettings;
    /** Interactive use verdict from Inventory. */
    readonly protection: DevicePowerView["protection"];
    /** A previous native action still requires an operator's evidence. */
    readonly review: boolean;
    /** Another action already owns this target. */
    readonly transition: boolean;
    /** The latest OS report is current and supports graceful shutdown. */
    readonly available: boolean;
    /** A start route remains available after shutdown. */
    readonly wake: boolean;
    /** Presence of a maintenance or dependency hold. */
    readonly hold: boolean;
    /** Work or capacity still owned, including pending cleanup. */
    readonly busy: boolean;
    /** First authenticated connection for the current boot. */
    readonly bootSeenAtMs: number | null;
    /** Start of the uninterrupted idle interval. */
    readonly idleSinceMs: number | null;
    /** A shutdown intent was accepted for this boot. */
    readonly stopped: boolean;
}

/** Time-sensitive part of a power view, also used when claiming an idle action. */
export type EnergyDecision = Pick<DevicePowerView, "policyStatus" | "graceUntilMs" | "idleSinceMs">;

/**
 * Evaluates continuous idle time and the independent per-boot login grace period.
 * @param facts - Evidence for the target OS.
 * @param now - Controller clock.
 * @returns Timers and the first reason preventing idle shutdown.
 */
export function evaluateEnergy(facts: EnergyFacts, now: number): EnergyDecision
{
    const graceUntilMs: number | null = facts.bootSeenAtMs === null ? null : facts.bootSeenAtMs + facts.settings.graceMinutes * 60000;
    const wait: DevicePowerView["policyStatus"] | null = idleBlocker(facts);
    if (wait)
    {
        return { policyStatus: wait, graceUntilMs, idleSinceMs: null };
    }
    const idleSinceMs: number = facts.idleSinceMs ?? now;
    const idleUntilMs: number = idleSinceMs + facts.settings.idleMinutes * 60000;
    const grace: boolean = graceUntilMs !== null && now < graceUntilMs;
    return { policyStatus: grace ? "grace" : now < idleUntilMs ? "idle" : "due", graceUntilMs, idleSinceMs };
}

/**
 * Determines whether the target is idle before evaluating timers.
 * @param facts - Evidence about the host and its dependents.
 * @returns The first interruption of the idle interval.
 */
function idleBlocker(facts: EnergyFacts): DevicePowerView["policyStatus"] | null
{
    if (facts.review)
    {
        return "review";
    }
    if (facts.transition)
    {
        return "transition";
    }
    if (facts.stopped)
    {
        return "stopped";
    }
    if (!facts.settings.energySaving)
    {
        return "disabled";
    }
    if (!facts.available || (facts.settings.graceMinutes > 0 && facts.bootSeenAtMs === null))
    {
        return "unavailable";
    }
    if (!facts.wake)
    {
        return "no_wake";
    }
    if (facts.protection)
    {
        return "login";
    }
    if (facts.hold)
    {
        return "hold";
    }
    return facts.busy ? "busy" : null;
}

/**
 * Gives the scheduler the single allowed automatic wake condition.
 * @param reason - Origin of this shutdown.
 * @param lifecycle - Current transition or shutdown phase.
 * @param settings - Policy and attached start route.
 * @param admission - Effective machine admission switch.
 * @param routes - Resolved routes for the last reported network configuration.
 * @returns Whether a queued request can ask to start this target.
 */
export function canWakeForDemand(reason: string | null, lifecycle: string, settings: PowerSettings, admission: string, routes: readonly WolRoute[]): boolean
{
    return reason === "energy" && admission === "enabled" && settings.energySaving
        && (lifecycle === "off_expected" || lifecycle === "off_confirmed" || lifecycle === "waking")
        && routes.length > 0;
}

/**
 * Identifies actions that might operate the external power supply.
 * @param action - Requested OS action.
 * @returns Whether this action must pin the selected supply, including absence.
 */
export function usesExternalSupply(action: DevicePowerAction): boolean
{
    return action === "wake" || action === "forceShutdown" || action === "forceRestart" || action === "restorePower";
}
