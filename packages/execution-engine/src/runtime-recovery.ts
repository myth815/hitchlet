import type { Inspection, OwnedResource, ProvisionPlan } from "@hitchlet/execution-contract";
import { withOperationClaim } from "./operation-attempt.js";
import type { ObservationExecution } from "@hitchlet/contracts/observation-execution";
import {
    classifyInfrastructureAudit,
    classifyIntegrityAudit,
    type InfrastructureAuditIdentity,
} from "./integrity-audit.js";

/** Candidate selected by the durable due-integrity scan. */
export interface IntegrityAuditCandidate
{
    /** Stable operation identifier selected by the scan. */
    readonly operationId: string;
    /** Version observed by the scan and checked again during claim. */
    readonly operationVersion: number;
}

/** Semantic facts returned only after the adapter acquires the audit claim. */
export interface IntegrityAuditClaim
{
    /** Provision operation used as the durable audit cursor. */
    readonly operationId: string;
    /** Allocation whose provider state is being observed. */
    readonly allocationId: string;
    /** Related Ticket, when this allocation belongs to a Ticket. */
    readonly ticketId: string | undefined;
    /** Allocation generation bound to the original provision. */
    readonly generation: number;
    /** Current Ticket version used by the lost-resource transaction. */
    readonly ticketVersion: number;
    /** Token acquired for this audit attempt. */
    readonly token: string;
    /** Version held by the claimed operation. */
    readonly operationVersion: number;
    /** Allocation control version held by the provision operation. */
    readonly controlVersion: number;
    /** Controller epoch that owns this claim. */
    readonly epoch: number;
    /** Allocation category selecting the infrastructure audit path. */
    readonly kind: "ticket" | "infrastructure";
    /** Selects observation under the renewable native Docker audit claim. */
    readonly docker?: true;
    /** Serialized successful provider receipt passed through to provider inspection. */
    readonly integritySnapshot: unknown;
    /** Expected owned-resource manifest decoded from the successful receipt. */
    readonly expectedManifest: readonly string[] | undefined;
    /** Expected VM identity decoded from the successful receipt. */
    readonly expectedInfrastructureIdentity: InfrastructureAuditIdentity;
    /** Expected manifest hash decoded from the successful receipt. */
    readonly expectedInfrastructureManifestHash: string | undefined;
}

/** One resource journal entry reduced to facts used by the audit decision. */
export interface IntegrityManifestEntry
{
    /** Resource kind and stable provider identifier. */
    readonly key: string;
    /** Whether the resource is owned by this allocation. */
    readonly ownership: "owned" | "reference";
    /** Whether the journal confirms that the resource is still present. */
    readonly observed: "present" | "missing" | "unknown";
}

/** Persisted result of reconciling a claimed integrity audit. */
export interface IntegrityAuditWrite
{
    /** Result committed to the provision operation's integrity cursor. */
    readonly state: "healthy" | "unknown";
    /** Diagnostic persisted for an uncertain result. */
    readonly reason?: string;
    /** Refreshed SSH host from a healthy provider observation. */
    readonly endpointHost?: string;
    /** Refreshed SSH port from a healthy provider observation. */
    readonly endpointPort?: number;
}

/** Persisted result of reconciling an infrastructure guest audit. */
export interface InfrastructureAuditWrite
{
    /** Current observed state of the original guest. */
    readonly observed: "running" | "stopped" | "absent" | "unknown";
    /** Durable diagnostic for a non-running result. */
    readonly diagnostic: string | null;
    /** Guest address verified against the committed VM and daemon identities. */
    readonly guestHost?: string;
}

/** Provider and persistence operations bound to the existing audit claim. */
export interface RuntimeRecoveryEffects
{
    /** Cancels work during Controller shutdown. */
    readonly stop?: AbortSignal;
    /**
     * Reads the current clock in epoch milliseconds.
     * @returns Current time in epoch milliseconds.
     */
    now(): number;
    /**
     * Reads the due audit candidates in the persistence adapter.
     * @returns Due operation candidates in persistence order.
     */
    dueCandidates(): Promise<readonly IntegrityAuditCandidate[]>;
    /**
     * Atomically claims one candidate and maps its stored facts into this package's semantic type.
     * @param candidate - Due operation candidate to claim.
     * @returns Semantic claim facts, or undefined when another worker owns it.
     */
    claim(candidate: IntegrityAuditCandidate): Promise<IntegrityAuditClaim | undefined>;
    /**
     * Revalidates the exact Docker audit, independently of the original create.
     * @param claim - Current audit owner and revision.
     * @returns The renewed claim expiry in epoch milliseconds.
     */
    renewDockerAudit?(claim: IntegrityAuditClaim): Promise<number>;
    /**
     * Builds the frozen plan from the claimed allocation facts.
     * @param claim - Current audit claim.
     * @returns Frozen provision plan for read-only inspection.
     */
    plan(claim: IntegrityAuditClaim): Promise<ProvisionPlan>;
    /**
     * Performs the provider's read-only inspection.
     * @param plan - Observation plan with bounded deadline and receipt snapshot.
     * @returns Provider inventory and integrity evidence.
     */
    inspect(plan: ProvisionPlan): Promise<Inspection>;
    /**
     * Reads the allocation's resource journal as audit facts.
     * @param claim - Current audit claim.
     * @returns Resource ownership and observation facts.
     */
    integrityManifest(claim: IntegrityAuditClaim): Promise<readonly IntegrityManifestEntry[]>;
    /**
     * Computes the stable manifest hash for the inspected resources.
     * @param plan - Frozen allocation plan.
     * @param resources - Provider-observed owned resources.
     * @returns Stable hash of the resource manifest.
     */
    manifestHash(plan: ProvisionPlan, resources: readonly OwnedResource[]): string;
    /**
     * Writes a healthy or uncertain Ticket allocation audit using its current claim.
     * @param claim - Current audit claim.
     * @param result - Persisted audit result.
     */
    recordTicketAudit(claim: IntegrityAuditClaim, result: IntegrityAuditWrite): Promise<void>;
    /**
     * Reports confirmed resource loss through the existing Ticket return path.
     * @param claim - Current audit claim.
     * @param reason - Confirmed resource-loss diagnostic.
     */
    reportResourceLost(claim: IntegrityAuditClaim, reason: string): Promise<void>;
    /**
     * Writes the observed state of an infrastructure allocation using its current claim.
     * @param claim - Current audit claim.
     * @param result - Persisted observed state and diagnostic.
     */
    recordInfrastructureAudit(claim: IntegrityAuditClaim, result: InfrastructureAuditWrite): Promise<void>;
}

/**
 * Scans and reconciles due integrity audits with bounded independent slots.
 * @param effects - Due-scan, claim, provider-inspection, and persistence ports.
 * @param observations - Optional executor that bounds simultaneous native reads.
 * @returns Number of audit claims acquired during this pass.
 */
export async function reconcileRuntimeIntegrity(
    effects: RuntimeRecoveryEffects,
    observations?: ObservationExecution,
): Promise<number>
{
    const candidates: readonly IntegrityAuditCandidate[] = await effects.dueCandidates();
    const slots: number = Math.min(observations?.capacity ?? 4, candidates.length);
    const pending: IterableIterator<[number, IntegrityAuditCandidate]> = candidates.entries();
    const results: PromiseSettledResult<number>[] = [];
    await Promise.all(Array.from({ length: slots }, () => drainIntegritySlot(pending, effects, results)));

    let worked: number = 0;
    const failures: unknown[] = [];
    for (const result of results)
    {
        if (result.status === "fulfilled")
        {
            worked += result.value;
        }
        else
        {
            failures.push(result.reason);
        }
    }
    if (failures.length === 1)
    {
        throw failures[0];
    }
    if (failures.length > 1)
    {
        throw new AggregateError(failures, "Allocation integrity reconciliation failed");
    }
    return worked;
}

/**
 * Advances queued audits while this slot is free and stores each result in scan order.
 * @param pending - Shared iterator of due audits for the current pass.
 * @param effects - Ports for acquiring and completing a claim.
 * @param results - Per-candidate results in the order of the persistent due scan.
 */
async function drainIntegritySlot(
    pending: IterableIterator<[number, IntegrityAuditCandidate]>,
    effects: RuntimeRecoveryEffects,
    results: PromiseSettledResult<number>[],
): Promise<void>
{
    for (const [index, candidate] of pending)
    {
        try
        {
            results[index] = { status: "fulfilled", value: await reconcileIntegrityCandidate(candidate, effects) };
        }
        catch (reason: unknown)
        {
            results[index] = { status: "rejected", reason };
        }
    }
}

/**
 * Claims an individual audit when a worker slot can advance it.
 * @param candidate - Due audit from persistent storage.
 * @param effects - Ports for current claim and native evidence.
 * @returns One when this pass acquired the audit.
 */
async function reconcileIntegrityCandidate(candidate: IntegrityAuditCandidate, effects: RuntimeRecoveryEffects): Promise<number>
{
    if (effects.stop?.aborted)
    {
        return 0;
    }
    const claim: IntegrityAuditClaim | undefined = await effects.claim(candidate);
    if (!claim)
    {
        return 0;
    }
    if (claim.kind === "infrastructure")
    {
        await reconcileInfrastructure(claim, effects);
    }
    else
    {
        await reconcileAllocation(claim, effects);
    }
    return 1;
}

/**
 * Reconciles a Ticket-backed allocation and commits its integrity decision.
 * @param claim - Current audit claim.
 * @param effects - Provider and persistence ports for the audit.
 */
async function reconcileAllocation(
    claim: IntegrityAuditClaim,
    effects: RuntimeRecoveryEffects,
): Promise<void>
{
    let write: IntegrityAuditWrite = {
        state: "unknown",
        reason: "integrity_observation_failed",
    };
    let lostReason: string | undefined;
    try
    {
        const basePlan: ProvisionPlan = await effects.plan(claim);
        const inspection: Inspection = await inspectAllocation(basePlan, claim, effects);
        let journal: string[] = [];
        let journalComplete: boolean = true;
        let observed: string[] = [];
        if (inspection.presence === "present" && inspection.integrity?.state === "healthy")
        {
            const entries: readonly IntegrityManifestEntry[] = await effects.integrityManifest(claim);
            journal = entries
                .filter((entry: IntegrityManifestEntry) => entry.ownership === "owned" && entry.observed === "present")
                .map((entry: IntegrityManifestEntry) => entry.key)
                .sort();
            journalComplete = entries.every((entry: IntegrityManifestEntry) => entry.observed === "present");
            observed = inspection.evidence.objects
                .filter((resource: OwnedResource) => resource.ownership === "owned")
                .map((resource: OwnedResource) => `${resource.kind}:${resource.id}`)
                .sort();
        }
        const decision: ReturnType<typeof classifyIntegrityAudit> = classifyIntegrityAudit({
            presence: inspection.presence,
            ...(inspection.presence === "unknown" ? { observationReason: inspection.reason } : {}),
            ...(inspection.presence === "present" && inspection.integrity ? { integrity: inspection.integrity } : {}),
            expectedManifest: claim.expectedManifest,
            journalManifest: journal,
            journalComplete,
            observedManifest: observed,
        });
        if (decision.state === "lost")
        {
            lostReason = decision.reason;
        }
        else if (decision.state === "unknown")
        {
            write = { state: "unknown", reason: decision.reason };
        }
        else
        {
            write = {
                state: "healthy",
                ...(inspection.presence === "present" && inspection.accessEndpointUpdate
                    ? {
                        endpointHost: inspection.accessEndpointUpdate.host,
                        ...(inspection.accessEndpointUpdate.port !== undefined
                            ? { endpointPort: inspection.accessEndpointUpdate.port }
                            : {}),
                    }
                    : {}),
            };
        }
    }
    catch
    {
        // Provider or journal read failures leave the observation uncertain.
    }
    if (lostReason !== undefined)
    {
        await effects.reportResourceLost(claim, lostReason);
    }
    else
    {
        await effects.recordTicketAudit(claim, write);
    }
}

/**
 * Rechecks the original VM identity without creating or releasing resources.
 * @param claim - Current audit claim.
 * @param effects - Provider and persistence ports for the audit.
 */
async function reconcileInfrastructure(
    claim: IntegrityAuditClaim,
    effects: RuntimeRecoveryEffects,
): Promise<void>
{
    let result: InfrastructureAuditWrite = {
        observed: "unknown",
        diagnostic: "integrity_observation_failed",
    };
    try
    {
        const basePlan: ProvisionPlan = await effects.plan(claim);
        const inspection: Inspection = await inspectAllocation(basePlan, claim, effects);
        if (
            inspection.presence === "present" &&
            inspection.integrity?.state === "healthy" &&
            inspection.infrastructure
        )
        {
            const observedManifestHash: string = effects.manifestHash(basePlan, inspection.evidence.objects);
            result = classifyInfrastructureAudit({
                presence: inspection.presence,
                integrity: inspection.integrity,
                expectedIdentity: claim.expectedInfrastructureIdentity,
                observedIdentity: inspection.infrastructure,
                expectedManifestHash: claim.expectedInfrastructureManifestHash,
                observedManifestHash,
            });
            const guestHost: string | undefined = inspection.infrastructure.guestHost;
            if (result.observed === "running" && guestHost !== undefined)
            {
                result = { ...result, guestHost };
            }
        }
        else
        {
            result = classifyInfrastructureAudit({
                presence: inspection.presence,
                ...(inspection.presence === "unknown" ? { observationReason: inspection.reason } : {}),
                ...(inspection.presence === "present" && inspection.integrity ? { integrity: inspection.integrity } : {}),
                expectedIdentity: claim.expectedInfrastructureIdentity,
                expectedManifestHash: claim.expectedInfrastructureManifestHash,
            });
        }
    }
    catch
    {
        // Uncertain evidence leaves the durable parent claim in place.
    }
    await effects.recordInfrastructureAudit(claim, result);
}

/**
 * Binds inspection to the original audit ownership and provider requirements.
 * @param plan - Frozen provision plan for the claimed allocation.
 * @param claim - Receipt snapshot associated with the audit claim.
 * @param effects - Provider inspection and audit renewal.
 * @returns Observed provider facts.
 */
function inspectAllocation(plan: ProvisionPlan, claim: IntegrityAuditClaim, effects: RuntimeRecoveryEffects): Promise<Inspection>
{
    const observation: ProvisionPlan = { ...plan, executionPhase: "observe", integritySnapshot: claim.integritySnapshot };
    if (claim.docker)
    {
        const renew: RuntimeRecoveryEffects["renewDockerAudit"] = effects.renewDockerAudit;
        if (!renew)
        {
            throw new Error("Docker observation requires the current audit claim");
        }
        const renewObservation: () => Promise<number> = renew.bind(undefined, claim);
        return withOperationClaim(renewObservation, inspectClaimed, effects.stop);

        /**
         * Reads native evidence only while the original claim remains current.
         * @param signal - Cancellation of this observation.
         * @returns The original provider evidence.
         */
        async function inspectClaimed(signal: AbortSignal): Promise<Inspection>
        {
            const result: Inspection = await effects.inspect({
                ...observation,
                deadlineMs: null,
                observationClaim: { renew: renewObservation, signal },
            });
            signal.throwIfAborted();
            return result;
        }
    }
    return effects.inspect({ ...observation, deadlineMs: effects.now() + 15_000 });
}
