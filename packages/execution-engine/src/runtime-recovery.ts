import { projectWorkload } from "@hitchlet/execution-contract";
import { EngineWorkQueue } from "./engine-work-queue.js";
import { objectValue } from "./operation-evidence.js";
import type { Inspection, OwnedResource, ProjectEndpoint, ProjectIds, ProjectReplacement, ProvisionPlan } from "@hitchlet/execution-contract";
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
    /** Native Engine used to dispatch independent observations. */
    readonly runtimeIdentityId?: string;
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
    /** Only present for a successfully provisioned tenant Docker operation. */
    readonly project?: Readonly<{
        /** Original execution node for the ticket. */
        nodeId: string;
        /** Docker creation journal read from the provision operation. */
        createEffects: unknown;
    }>;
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
     * Persists one ordered step under the successful operation.
     * @param claim - Active audit claim.
     * @param change - Replacement receipt for that exact claim.
     */
    replaceProject?(claim: IntegrityAuditClaim, change: ProjectReplacement): Promise<void>;
    /**
     * Resolves the existing isolated attachment without enrolling a peer.
     * @param ticketId - Original tenant ticket.
     * @param nodeId - Execution node recorded on the ticket.
     * @returns The existing endpoint when still eligible for recovery.
     */
    endpoint?(ticketId: string, nodeId: string): Promise<ProjectEndpoint | undefined>;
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
 * @param work - Slots and original identities shared across this worker's scans.
 * @returns Number of audit claims acquired during this pass.
 */
export async function reconcileRuntimeIntegrity(
    effects: RuntimeRecoveryEffects,
    observations?: ObservationExecution,
    work: EngineWorkQueue = new EngineWorkQueue(observations?.capacity, observations !== undefined),
): Promise<number>
{
    const candidates: readonly IntegrityAuditCandidate[] = await effects.dueCandidates();
    return work.run(candidates, (candidate: IntegrityAuditCandidate) => reconcileIntegrityCandidate(candidate, effects),
        "Allocation integrity reconciliation failed");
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
    // A previous audit lost its claim mid-replacement. Only cleanup may
    // collect late receipts. Never issue another POST or resume a partial set.
    const replacement: ReplacementStep | undefined = projectReplacement(claim);
    if (replacement !== undefined && replacement?.step !== "commit")
    {
        await effects.reportResourceLost(claim, "PROJECT_ENDPOINT_EXITED");
        return;
    }
    let write: IntegrityAuditWrite = {
        state: "unknown",
        reason: "integrity_observation_failed",
    };
    let lostReason: string | undefined;
    try
    {
        const basePlan: ProvisionPlan = await effects.plan(claim);
        const inspection: AuditInspection = await inspectAllocation(basePlan, claim, effects);
        let journal: string[] = [];
        let journalComplete: boolean = true;
        let observed: string[] = [];
        if (inspection.presence === "present" && inspection.integrity?.state === "healthy")
        {
            const entries: readonly IntegrityManifestEntry[] = inspection[verifiedJournal] ?? await effects.integrityManifest(claim);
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
function inspectAllocation(plan: ProvisionPlan, claim: IntegrityAuditClaim, effects: RuntimeRecoveryEffects): Promise<AuditInspection>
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
        async function inspectClaimed(signal: AbortSignal): Promise<AuditInspection>
        {
            let ids: ProjectIds | undefined;
            if (claim.kind === "ticket" && claim.project)
            {
                try
                {
                    ids = Object.freeze(projectIdentities(claim.project.createEffects));
                }
                catch
                {
                    /* Ordinary workloads have no project receipts. */
                }
            }
            const replacement: ReplacementJournal | undefined = ids && effects.replaceProject
                ? replacementJournal(ids, signal, effects.replaceProject.bind(effects, claim))
                : undefined;
            const current: ProvisionPlan = {
                ...observation,
                deadlineMs: null,
                observationClaim: {
                    renew: renewObservation, signal,
                    ...(ids && { projectIds: ids }),
                    ...(replacement && { replaceProject: replacement.write }),
                },
            };
            const result: Inspection = await effects.inspect(current);
            signal.throwIfAborted();
            // The parent manifest alone does not identify subordinate containers.
            if (projectReplacement(claim)?.step === "commit" && result.presence === "present" &&
                result.integrity?.state === "healthy" && (!ids || !sameProject(result, ids)))
            {
                return { presence: "present", evidence: result.evidence,
                    integrity: {state: "lost", reason: "PROJECT_ENDPOINT_EXITED"} };
            }
            if (claim.kind !== "ticket" || !claim.ticketId || !claim.project || !effects.endpoint ||
                result.presence !== "present" || result.integrity?.state !== "lost" ||
                result.integrity.reason !== "PROJECT_ENDPOINT_EXITED" || !result.repairProject)
            {
                return result;
            }

            // The original loss remains authoritative unless this exact set of
            // objects is repaired and passes a fresh inspection under the claim.
            try
            {
                if (!ids || !sameProject(result, ids) || !manifestsAgree(claim, await effects.integrityManifest(claim), result))
                {
                    return result;
                }
                await renewObservation();
                signal.throwIfAborted();
                const endpoint: ProjectEndpoint | undefined = await effects.endpoint(claim.ticketId, claim.project.nodeId);
                signal.throwIfAborted();
                if (!endpoint?.isolated)
                {
                    return result;
                }
                await renewObservation();
                signal.throwIfAborted();
                let returned: ProjectIds | void;
                replacement?.open();
                try
                {
                    returned = await result.repairProject(endpoint, ids);
                }
                finally
                {
                    replacement?.close();
                }
                const committed: ProjectIds | undefined = replacement?.committed();
                if (returned !== undefined
                    ? !committed || !equalIds(committed, returned)
                    : replacement?.attempted())
                {
                    return result;
                }
                const expected: ProjectIds = committed ?? ids;
                await renewObservation();
                signal.throwIfAborted();
                const after: Inspection = await effects.inspect(committed ? {
                    ...current,
                    observationClaim: { renew: renewObservation, signal, projectIds: committed },
                } : current);
                signal.throwIfAborted();
                if (after.presence !== "present" || after.integrity?.state !== "healthy" || !sameProject(after, expected))
                {
                    return result;
                }
                const repairedJournal: readonly IntegrityManifestEntry[] = await effects.integrityManifest(claim);
                signal.throwIfAborted();
                if (manifestsAgree(claim, repairedJournal, after))
                {
                    return { ...after, [verifiedJournal]: repairedJournal };
                }
            }
            catch
            {
                signal.throwIfAborted();
            }
            return result;
        }
    }
    return effects.inspect({ ...observation, deadlineMs: effects.now() + 15_000 });
}

// Keep the post-repair journal check inside the same claim as the native reinspection.
const verifiedJournal: unique symbol = Symbol("verified project audit journal");
/** A repaired inspection may carry the journal verified under its own claim. */
type AuditInspection = Inspection & {
    /** Owned resources read back after native recovery. */
    [verifiedJournal]?: readonly IntegrityManifestEntry[];
};
/** Only a present resource has the evidence needed for a repair. */
type Present = Extract<Inspection, Record<"presence", "present">>;

/** Only the step discriminant is read before inspecting the native resources. */
type ReplacementStep = Partial<Record<"step", string>>;

/** The original creation journal may have no replacement record. */
type ReplacementReceipt = Partial<Record<"container", Partial<Record<"replacement", ReplacementStep>>>>;

/**
 * Reads the persisted intent before the audit can initiate a repair.
 * @param claim - Audit of a successful provision.
 * @returns The recorded step when a replacement was attempted.
 */
function projectReplacement(claim: IntegrityAuditClaim): ReplacementStep | undefined
{
    const receipt: ReplacementReceipt | undefined = claim.project?.createEffects as ReplacementReceipt | undefined;
    return receipt?.container?.replacement;
}

/**
 * Compares all three Docker resources as one identity.
 * @param a - Expected resources.
 * @param b - Observed resources.
 * @returns Whether all IDs agree.
 */
function equalIds(a: ProjectIds, b: ProjectIds): boolean
{
    return a.workloadId === b.workloadId && a.peerId === b.peerId && a.wireId === b.wireId;
}

/** Restricts writes to one repair and exposes only the completed replacement. */
interface ReplacementJournal
{
    /**
     * Enables writes after ownership verification.
     */
    open(): void;
    /**
     * Closes the writer when the provider returns or fails.
     */
    close(): void;
    /**
     * Distinguishes a native restart from a replacement attempt.
     * @returns Whether the provider tried to write any step.
     */
    attempted(): boolean;
    /**
     * Reads the final set of IDs after all persistence acknowledgments.
     * @returns The committed identities, if any.
     */
    committed(): ProjectIds | undefined;
    /**
     * Validates and persists exactly the next step.
     * @param input - Native replacement receipt.
     */
    write(input: ProjectReplacement): Promise<void>;
}

/**
 * Allows the provider to write only during repair of the verified original resources.
 * @param original - Identities in the successful provision journal.
 * @param signal - Cancellation of this audit.
 * @param persist - Writes one receipt under the same audit claim.
 * @returns A writer scoped to this repair.
 */
function replacementJournal(original: ProjectIds, signal: AbortSignal, persist: (change: ProjectReplacement) => Promise<void>): ReplacementJournal
{
    const steps: readonly ProjectReplacement["step"][] = ["begin", "peer", "wire", "commit"] as const;
    let active: boolean = false;
    let index: number = 0;
    let previous: ProjectReplacement | undefined;
    let committed: ProjectIds | undefined;
    const fresh: (id?: string) => id is string = (id?: string): id is string => !!id && /^[a-f0-9]{64}$/.test(id) &&
        ![original.workloadId, original.peerId, original.wireId].includes(id);
    return {
        open: () =>
        {
            active = true;
        },
        close: () =>
        {
            active = false;
        },
        attempted: () => index !== 0,
        committed: () => index === steps.length ? committed : undefined,
        write: async (input: ProjectReplacement): Promise<void> =>
        {
            signal.throwIfAborted();
            if (!active || index < 0)
            {
                throw Error("Project audit write outside repair");
            }
            const next: number = index;
            index = -1; // Any failure or lost acknowledgment forbids another create.
            const change: ProjectReplacement = Object.freeze({ ...input });
            const { step, replacementId, newPeerId, newWireId }: ProjectReplacement = change;
            if (step !== steps[next] || !equalIds(original, change) ||
                !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(replacementId) ||
                (previous && previous.replacementId !== replacementId) ||
                (step === "begin" ? newPeerId !== undefined : !fresh(newPeerId)) ||
                (previous?.newPeerId !== undefined && newPeerId !== previous.newPeerId) ||
                (step === "commit" ? !fresh(newWireId) || newWireId === newPeerId : newWireId !== undefined))
            {
                throw Error("Unexpected project replacement step");
            }
            await persist(change);
            signal.throwIfAborted();
            if (!active)
            {
                throw Error("Project repair already ended");
            }
            previous = change;
            index = next + 1;
            if (step === "commit")
            {
                committed = Object.freeze({workloadId: original.workloadId, peerId: newPeerId!, wireId: newWireId!});
            }
        },
    };
}

/**
 * Reads the three observed Docker create receipts of the original provision.
 * @param effects - Persisted provider creation effects.
 * @returns The original workload, peer and helper IDs.
 */
function projectIdentities(effects: unknown): ProjectIds
{
    const container: Record<string, unknown> = objectValue(objectValue(effects).container);
    const observed: (entry: Record<string, unknown>) => string = (entry: Record<string, unknown>): string =>
    {
        const id: unknown = entry.resourceId;
        if (entry.state !== "observed" || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
        {
            throw Error("Missing original project identity");
        }
        return id;
    };
    const workloadId: string = observed(container);
    const peer: Record<string, unknown> = objectValue(container.peer);
    const wire: Record<string, unknown> = objectValue(container.wire);
    const peerId: string = observed(peer);
    const wireId: string = observed(wire);
    if (peer.name !== "hitchlet-peer-" + workloadId || wire.name !== "hitchlet-wire-" + workloadId ||
        new Set<string>([workloadId, peerId, wireId]).size !== 3)
    {
        throw Error("Conflicting project identity");
    }
    return { workloadId, peerId, wireId };
}

/**
 * Checks that the workload still owns the intended peer and helper.
 * @param inspection - Current provider evidence.
 * @param ids - Original or newly committed IDs.
 * @returns Whether the owned resources match.
 */
function sameProject(inspection: Present, ids: ProjectIds): boolean
{
    const workload: OwnedResource | undefined = projectWorkload(inspection.evidence.objects);
    return workload?.id === ids.workloadId &&
        workload.details?.projectPeerId === ids.peerId && workload.details.projectWireId === ids.wireId;
}

/**
 * Compares native resources and the durable journal with the provision manifest.
 * @param claim - Audit carrying the original manifest.
 * @param rows - Entries collected under the same claim.
 * @param inspection - Native provider observation.
 * @returns Whether all three manifests match and all resources are present.
 */
function manifestsAgree(claim: IntegrityAuditClaim, rows: readonly IntegrityManifestEntry[], inspection: Present): boolean
{
    const expected: string = JSON.stringify(claim.expectedManifest);
    const journal: string[] = rows.filter((row: IntegrityManifestEntry) => row.ownership === "owned").map((row: IntegrityManifestEntry) => row.key).sort();
    const observed: string[] = inspection.evidence.objects.filter((r: OwnedResource) => r.ownership === "owned").map((r: OwnedResource) => r.kind + ":" + r.id).sort();
    return inspection.evidence.completeness === "complete" && rows.every((row: IntegrityManifestEntry) => row.observed === "present") &&
        JSON.stringify(journal) === expected && JSON.stringify(observed) === expected;
}
