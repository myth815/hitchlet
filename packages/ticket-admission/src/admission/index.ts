import {
    acquireClosedFacts,
    acquireRequestHash,
    AcquireDecisionSchema,
    AcquireRequestSchema,
    type AcquireDecision,
    type AcquireRejectedDecision,
    type AcquireRejectionCode,
    type AcquireRequest,
    type ExactAcquireRequest,
} from "@hitchlet/contracts";
import { FeasibilitySchema } from "@hitchlet/contracts/admin";
import {
    AcquireClosedError,
    AcquireRejectedError,
    AdmissionLimitError,
    type AdmissionLimit,
    ApplicationError,
} from "@hitchlet/contracts/application-errors";
import { availability, compareEnvironmentPlacement, requiresEnvironmentBinding, readEnvironmentDisks, type CandidateAssessment, type EnvironmentDisks } from "@hitchlet/scheduling";
import { matchesSavedCheckout, selectEnvironment } from "./select-environment.js";
import type {
    AcquireOptions,
    AcquirePreview,
    AcquireReceipt,
    AcquireResult,
    AdmissionCandidate,
    AdmissionCommitOutcome,
    AdmissionPersistence,
    PlacementCandidateFacts,
    PreparedAdmission,
    RequestAdmissionPort,
    TicketApplication,
    TicketPlacementMatcher,
} from "@hitchlet/contracts/ticket-admission";
import type { IssuedTicket } from "@hitchlet/contracts/ticket-lifecycle";
import {
    delegationAdmissionKeyPrefix,
    leaseDeadline,
    TicketLifecycle,
} from "@hitchlet/tickets";
import {
    prepareAdmission,
    selectNetwork,
    type NetworkIntent,
    type AdmissionPreparationOptions,
} from "./prepare.js";
export type {
    AcquireOptions,
    AcquirePreview,
    AcquireReceipt,
    AcquireResult,
    AdmissionCandidate,
    AdmissionCommitCommand,
    AdmissionCommitFacts,
    AdmissionCommitOutcome,
    AdmissionFactsPort,
    ConsumerAdmissionFacts,
    DirectoryAdmissionFact,
    ImageAdmissionFacts,
    NetworkAdmissionFacts,
    PreparedAdmission,
    RequestAdmissionPort,
    StorageAdmissionFacts,
} from "@hitchlet/contracts/ticket-admission";

/** Public feasibility projection validated by the shared schema. */
type Feasibility = ReturnType<typeof FeasibilitySchema.parse>;

/**
 * Persists a rejection and its optional execution detail.
 * @param args - Original receipt fields followed by the execution reason if available.
 * @returns Winning receipt under the original key.
 */
type RejectApplication = (
    ...args: [...Parameters<RequestAdmissionPort["reject"]>, executionReason?: string]
) => Promise<AcquireReceipt>;

/** Admission receipt writes include the detail needed for an exact replay. */
interface AdmissionPort extends RequestAdmissionPort
{
    /** Stores the classified rejection and any available execution reason. */
    readonly reject: RejectApplication;
}

/** SQLite or another admission adapter providing the same receipt semantics. */
interface AdmissionStore extends AdmissionPersistence
{
    /** Stores the classified rejection and any available execution reason. */
    readonly rejectApplication: RejectApplication;
}

/** Admission defaults and post-commit notification for an installed Ticket application. */
export interface TicketApplicationOptions extends AdmissionPreparationOptions
{
    /**
     * Publishes a newly queued Ticket eligible for automatic use.
     * @param ticketId - Identity of the accepted Ticket.
     */
    readonly onQueued: (ticketId: string) => void;
}

/** Application handling and advisory placement preview, independent of storage technology. */
export class RequestAdmission implements TicketApplication
{
    /**
     * Uses a prepared request and receipt port for this application.
     * @param port - Authorization, candidate and transaction operations.
     */
    public constructor(private readonly port: AdmissionPort)
    {
    }

    /**
     * Composes admission policy with the installed business ports.
     * @param store - Current authorization facts and atomic application persistence.
     * @param matching - Candidate assessment shared with scheduling.
     * @param options - Clock, IDs, admission defaults and queued notification.
     * @returns The application and advisory preview operations.
     */
    public static from(
        store: AdmissionStore,
        matching: TicketPlacementMatcher,
        options: TicketApplicationOptions,
    ): RequestAdmission
    {
        const assessed: WeakMap<PreparedAdmission, readonly AdmissionCandidate[]> = new WeakMap<PreparedAdmission, readonly AdmissionCandidate[]>();
        const assess: RequestAdmissionPort["candidates"] = assessApplication.bind(undefined, matching);
        return new RequestAdmission({
            now: options.now,
            id: options.id,
            prepare: async (consumerId: string, request: AcquireRequest): Promise<PreparedAdmission> =>
            {
                if ("image" in request)
                {
                    let exact: ExactAcquireRequest = request;
                    let disks: EnvironmentDisks | undefined;
                    if (request.checkout && request.checkout.mode !== "new")
                    {
                        const resolved: EnvironmentDisks | undefined =
                            await options.resolveEnvironmentDisks?.(consumerId, request);
                        if (!resolved)
                        {
                            throw new ApplicationError("environment_unsupported");
                        }
                        disks = readEnvironmentDisks({ ...resolved, restoreExecution: request.restoreExecution ?? "off" });
                        const system: EnvironmentDisks["system"] = disks.system;
                        if (!matchesSavedCheckout(request.checkout, disks) ||
                            (request.kind !== undefined && request.kind !== system.kind) ||
                            (request.guestOs !== undefined && request.guestOs !== system.os) ||
                            (request.allowedArchitectures !== undefined && !request.allowedArchitectures.includes(system.architecture)))
                        {
                            throw new ApplicationError("environment_unsupported");
                        }
                        exact = { ...request, kind: system.kind, guestOs: system.os, allowedArchitectures: [system.architecture] };
                    }
                    const managed: NetworkIntent | undefined = exact.kind === "vm" && !exact.network
                        ? undefined
                        : await selectNetwork(options, consumerId, exact.network);
                    return prepareAdmission(consumerId, exact, store, options, undefined, managed, undefined, disks, request);
                }
                const selection: Awaited<ReturnType<typeof selectEnvironment>> = await selectEnvironment(consumerId, request, store, options, assess);
                assessed.set(selection.prepared, selection.candidates);
                return selection.prepared;
            },
            receipt: store.admissionReceipt.bind(store),
            reject: store.rejectApplication.bind(store),
            withdrawAcquire: store.withdrawAcquire.bind(store),
            candidates: async (prepared: PreparedAdmission): Promise<readonly AdmissionCandidate[]> => assessed.get(prepared) ?? await assess(prepared),
            commit: (
                input: Parameters<RequestAdmissionPort["commit"]>[0],
            ): Promise<AdmissionCommitOutcome> =>
                store.admit(input.command),
            queued: options.onQueued,
        });
    }

    /**
     * Records or replays an application under the original consumer key.
     * @param consumerId - Authenticated consumer making the application.
     * @param key - Consumer idempotency key.
     * @param input - Submitted resource requirements and preferences.
     * @param options - Controls for accepting a new application or replaying an existing one.
     * @returns Receipt for the accepted Ticket.
     */
    public async acquire(
        consumerId: string,
        key: string,
        input: unknown,
        options: AcquireOptions = {},
    ): Promise<AcquireResult>
    {
        validateAcquireKey(key, options.delegation !== undefined);
        const request: AcquireRequest = AcquireRequestSchema.parse(
            input,
        ) as unknown as AcquireRequest;
        const automaticLease: boolean = options.automaticLease === true;
        const receiptOwnerId: string = options.delegation?.issuerId ?? consumerId;
        const mayReportQuota: boolean = receiptOwnerId === consumerId;
        const requestHash: string =
            options.delegation?.requestHash ??
            acquireRequestHash(request, automaticLease);
        if (options.replayOnly)
        {
            const prior: AcquireReceipt | undefined = await this.port.receipt(
                receiptOwnerId,
                key,
            );
            if (!prior)
            {
                throw new ApplicationError("not_found");
            }
            return replay(prior, requestHash);
        }

        let prepared: PreparedAdmission;
        try
        {
            const prior: AcquireReceipt | undefined = await this.port.receipt(
                receiptOwnerId,
                key,
            );
            if (prior)
            {
                return replay(prior, requestHash);
            }
            prepared = await this.port.prepare(consumerId, request);
            const candidates: readonly AdmissionCandidate[] =
                await this.port.candidates(prepared);
            if (restoreMode(request) === "require" && !candidates.some(candidateCanRestore))
            {
                return this.rejectCode(receiptOwnerId, key, requestHash, "execution_restore_unavailable", undefined, undefined, executionReason(candidates));
            }
            checkAcceleratorSupport(prepared, candidates);
            if (!candidates.some(candidateEnvironmentMatches))
            {
                throw new ApplicationError("environment_unsupported");
            }
        }
        catch (error: unknown)
        {
            return this.rejectError(
                receiptOwnerId,
                key,
                requestHash,
                error,
                mayReportQuota,
            );
        }

        const issued: IssuedTicket = TicketLifecycle.issue(this.port.id());
        const frozenSelection: Record<string, unknown> = automaticLease
            ? {
                ...prepared.frozen,
                automaticLease,
                ...(prepared.commitFacts.automaticLeaseHorizonSeconds === undefined
                    ? {}
                    : {
                        automaticLeaseHorizonSeconds:
                            prepared.commitFacts.automaticLeaseHorizonSeconds,
                    }),
            }
            : prepared.frozen;
        const queueTimeoutSeconds: number | null =
            prepared.contract.lease.queueTimeoutSeconds;
        const maxQueued: number | null = prepared.commitFacts.maxQueued;
        let committed: AdmissionCommitOutcome;
        try
        {
            committed = await this.port.commit({
                command: {
                    consumerId,
                    receiptOwnerId,
                    key,
                    requestHash,
                    issued,
                    prepared,
                    frozenSelection,
                    ...(request.delegable === true ? { delegable: true } : {}),
                    ...(options.delegation ? { delegation: options.delegation } : {}),
                    queueDeadlineMs:
                        queueTimeoutSeconds === null
                            ? null
                            : leaseDeadline(prepared.observedAtMs, queueTimeoutSeconds),
                },
            });
        }
        catch (error: unknown)
        {
            return this.rejectError(
                receiptOwnerId,
                key,
                requestHash,
                error,
                mayReportQuota,
            );
        }
        if (committed.kind === "receipt")
        {
            return replay(committed.receipt, requestHash);
        }
        if (committed.kind === "write_failed")
        {
            if (committed.consumerActive === false)
            {
                return this.rejectCode(
                    receiptOwnerId,
                    key,
                    requestHash,
                    "not_found",
                );
            }
            if (
                maxQueued !== null &&
                committed.queuedCount !== undefined &&
                committed.queuedCount >= maxQueued
            )
            {
                return this.rejectCode(
                    receiptOwnerId,
                    key,
                    requestHash,
                    "queue_limit_exceeded",
                );
            }
            return this.rejectError(
                receiptOwnerId,
                key,
                requestHash,
                committed.error,
                mayReportQuota,
            );
        }
        if (automaticLease)
        {
            this.port.queued(committed.ticketId);
        }
        return {
            ticketId: committed.ticketId,
            phase: issued.phase,
            replayed: false,
        };
    }

    /**
     * Reads the durable decision for an original consumer acquisition key without changing state.
     * @param consumerId - Authenticated consumer owning the original key.
     * @param key - Original acquisition idempotency key.
     * @param requestHash - Canonical original request fingerprint computed by the shared helper.
     * @returns The original decision, or unknown when no receipt exists for this consumer.
     */
    public async lookupAcquire(
        consumerId: string,
        key: string,
        requestHash: string,
    ): Promise<AcquireDecision>
    {
        validateAcquireKey(key, false);
        const hash: string = validateRequestHash(requestHash);
        const prior: AcquireReceipt | undefined = await this.port.receipt(
            consumerId,
            key,
        );
        return prior
            ? decisionFromReceipt(prior, hash)
            : { outcome: "unknown", requestHash: hash };
    }

    /**
     * Seals an undecided consumer acquisition key as closed, or returns its original decision.
     * @param consumerId - Authenticated consumer owning the original intent.
     * @param key - Original acquisition idempotency key.
     * @param input - Original acquisition request used to recompute its canonical fingerprint.
     * @returns The accepted, rejected or closed decision; never unknown.
     */
    public async withdrawAcquire(
        consumerId: string,
        key: string,
        input: unknown,
    ): Promise<AcquireDecision>
    {
        validateAcquireKey(key, false);
        const request: AcquireRequest = AcquireRequestSchema.parse(
            input,
        ) as unknown as AcquireRequest;
        const requestHash: string = acquireRequestHash(request, true);
        const prior: AcquireReceipt | undefined = await this.port.receipt(
            consumerId,
            key,
        );
        if (prior)
        {
            return decisionFromReceipt(prior, requestHash);
        }
        const sealed: AcquireReceipt = await this.port.withdrawAcquire(
            consumerId,
            key,
            requestHash,
            this.port.now(),
        );
        return decisionFromReceipt(sealed, requestHash);
    }

    /**
     * Evaluates an application without reserving capacity.
     * @param consumerId - Authenticated consumer making the inquiry.
     * @param input - Submitted resource requirements and preferences.
     * @returns An advisory eligibility snapshot.
     */
    public async preview(
        consumerId: string,
        input: unknown,
    ): Promise<AcquirePreview>
    {
        const request: AcquireRequest = AcquireRequestSchema.parse(
            input,
        ) as unknown as AcquireRequest;
        const prepared: PreparedAdmission = await this.port.prepare(
            consumerId,
            request,
        );
        const candidates: readonly AdmissionCandidate[] =
            await this.port.candidates(prepared);
        checkAcceleratorSupport(prepared, candidates);
        const restore: EnvironmentDisks["restoreExecution"] = restoreMode(request);
        const compatible: readonly AdmissionCandidate[] = restore === "require" ? candidates.filter(candidateCanRestore) : candidates;
        const eligibleNodeIds: string[] = compatible
            .filter(hasNoReasonCodes)
            .map(candidateNodeId);
        const reasons: Set<string> = new Set<string>();
        for (const { decision } of candidates)
        {
            for (const code of decision.reasonCodes)
            {
                reasons.add(code);
            }
        }
        if (restore === "require" && compatible.length === 0)
        {
            reasons.add("execution_restore_unavailable");
        }
        const hasEnvironmentMatch: boolean = compatible.some(candidateEnvironmentMatches);
        const preview: AcquirePreview = {
            observedAtMs: prepared.observedAtMs,
            capacityGuaranteed: false,
            availability: availability(
                hasEnvironmentMatch,
                eligibleNodeIds.length > 0,
            ),
            eligibleNodeIds: [...new Set<string>(eligibleNodeIds)],
            reasons: [
                ...(eligibleNodeIds.length
                    ? []
                    : reasons.size
                        ? [...reasons]
                        : ["no_matching_nodes"]),
                "Eligibility snapshot only; live aggregate quota and capacity are checked atomically when reserving. No capacity is reserved.",
            ],
        };
        if (!("checkout" in request) && !("restoreExecution" in request))
        {
            return preview;
        }
        const plan: Feasibility = previewStoragePlacement(preview, compatible, candidates, restore);
        return { ...plan, availability: preview.availability };
    }

    /**
     * Converts a failed preparation or commit into a recorded rejection.
     * @param consumerId - Receipt owner for this key.
     * @param key - Consumer idempotency key.
     * @param requestHash - Canonical request fingerprint.
     * @param error - Failure observed during admission.
     * @param mayReportQuota - Whether limit details may be returned to the applicant.
     * @returns The replayed rejection result.
     */
    private rejectError(
        consumerId: string,
        key: string,
        requestHash: string,
        error: unknown,
        mayReportQuota: boolean,
    ): Promise<AcquireResult>
    {
        if (error instanceof AcquireRejectedError)
        {
            throw error;
        }
        const code: AcquireRejectionCode | undefined = rejectionCode(error);
        if (!code)
        {
            throw error;
        }
        return this.rejectCode(
            consumerId,
            key,
            requestHash,
            code,
            error instanceof RangeError ? error.message : undefined,
            mayReportQuota && error instanceof AdmissionLimitError
                ? error.limit
                : undefined,
            error instanceof ApplicationError && "executionReason" in error && typeof error.executionReason === "string"
                ? error.executionReason : undefined,
        );
    }

    /**
     * Persists a classified rejection and replays its durable decision.
     * @param consumerId - Receipt owner for this key.
     * @param key - Consumer idempotency key.
     * @param requestHash - Canonical request fingerprint.
     * @param code - Public rejection code.
     * @param message - Optional validation message for the replay.
     * @param admissionLimit - Safe limit feedback to retain with the decision.
     * @param executionReason - Reason the requested original execution cannot be restored.
     * @returns The replayed rejection result.
     */
    private async rejectCode(
        consumerId: string,
        key: string,
        requestHash: string,
        code: string,
        message?: string,
        admissionLimit?: AdmissionLimit,
        executionReason?: string,
    ): Promise<AcquireResult>
    {
        const receipt: AcquireReceipt = await this.port.reject(
            consumerId,
            key,
            requestHash,
            code,
            this.port.now(),
            admissionLimit,
            executionReason,
        );
        return replay(receipt, requestHash, message);
    }
}

/**
 * Reads the execution preference from the validated application.
 * @param request - Consumer application parsed by the acquisition schema.
 * @returns The requested restore mode, with the ordinary cold default.
 */
function restoreMode(request: AcquireRequest): EnvironmentDisks["restoreExecution"]
{
    const mode: unknown = "restoreExecution" in request ? request.restoreExecution : undefined;
    return mode === "prefer" || mode === "require" ? mode : "off";
}

/**
 * Recognizes a proven native binding that still satisfies the original environment.
 * @param candidate - Candidate from the shared matching pass.
 * @returns Whether this candidate can provide the requested native restore.
 */
function candidateCanRestore(candidate: AdmissionCandidate): boolean
{
    const decision: CandidateAssessment = candidate.decision;
    return decision.environmentMatches && decision.environment?.binding?.kind === "execution";
}

/**
 * Reads the most relevant execution blocker reported by placement.
 * @param candidates - Candidates in matching order.
 * @returns A safe reason for rejection or cold fallback.
 */
function executionReason(candidates: readonly AdmissionCandidate[]): string
{
    const reasons: Set<string> = new Set<string>();
    for (const candidate of candidates)
    {
        const decision: CandidateAssessment = candidate.decision;
        if (decision.environment?.executionReason)
        {
            reasons.add(decision.environment.executionReason);
        }
    }
    return ["lease_fence_unverified", "checkpoint_in_use", "checkpoint_unverified", "checkpoint_incompatible", "checkpoint_missing"]
        .find((reason: string): boolean => reasons.has(reason)) ?? "checkpoint_missing";
}

/**
 * Projects the best candidate's restore option and timing through the shared response schema.
 * @param preview - Ordinary availability and authorized nodes.
 * @param compatible - Candidates compatible with the requested restore mode.
 * @param candidates - Complete evidence for unavailable or fallback reasons.
 * @param restore - Execution preference of the original application.
 * @returns Advisory preview with the exact public restore shape.
 */
function previewStoragePlacement(
    preview: AcquirePreview,
    compatible: readonly AdmissionCandidate[],
    candidates: readonly AdmissionCandidate[],
    restore: EnvironmentDisks["restoreExecution"],
): Feasibility
{
    const selected: AdmissionCandidate | undefined = compatible.find(hasNoReasonCodes) ?? compatible.find(candidateEnvironmentMatches);
    const decision: CandidateAssessment | undefined = selected?.decision;
    const binding: NonNullable<CandidateAssessment["environment"]>["binding"] = decision?.environment?.binding;
    const estimate: number | undefined = decision?.environment?.preference?.estimatedRestoreMs;
    const fallbackReason: string | undefined = restore === "prefer" && !candidates.some(candidateCanRestore)
        ? executionReason(candidates) : undefined;
    return FeasibilitySchema.parse({
        ...preview,
        executionPlan: binding?.kind === "execution" ? { mode: "native", checkpointId: binding.checkpointId }
            : restore === "require" ? { mode: "unavailable", reason: executionReason(candidates) }
            : { mode: "cold", ...(fallbackReason ? { fallbackReason } : {}) },
        ...(estimate !== undefined && Number.isFinite(estimate) ? { estimatedReadyInSeconds: Math.ceil(estimate / 1000) } : {}),
    });
}

/**
 * Assesses inventory using the same exact accepted selection used later by placement.
 * @param matching - Candidate discovery and matching operations.
 * @param application - Original prepared request and frozen authorizations.
 * @returns Current admission decisions in inventory order.
 */
async function assessApplication(
    matching: TicketPlacementMatcher,
    application: PreparedAdmission,
): Promise<readonly AdmissionCandidate[]>
{
    const candidates: readonly PlacementCandidateFacts[] =
        await matching.findCandidates(application.contract, application.versionId);
    const assessed: AdmissionCandidate[] = await Promise.all(
        candidates.map(
            assessApplicationCandidate.bind(undefined, matching, application),
        ),
    );
    return !requiresEnvironmentBinding(application.contract, application.frozen) ? assessed
        : assessed.sort((left: AdmissionCandidate, right: AdmissionCandidate): number => compareEnvironmentPlacement(left.decision, right.decision));
}

/**
 * Keeps the established unsupported-accelerator rejection for installations without a compatible implementation.
 * @param prepared - Accepted resource requirements.
 * @param candidates - Results of the same matching pass used for preview and acquisition.
 */
function checkAcceleratorSupport(prepared: PreparedAdmission, candidates: readonly AdmissionCandidate[]): void
{
    if (prepared.contract.resources.accelerators.length > 0 && !candidates.some(candidateEnvironmentMatches) &&
        candidates.some(({ decision }: AdmissionCandidate): boolean => decision.reasonCodes.includes("accelerator_unsupported")))
    {
        throw new RangeError("Accelerator requests are not supported");
    }
}

/**
 * Applies the shared matching decision to one admission candidate.
 * @param matching - Candidate assessment operations.
 * @param application - Original prepared request and frozen authorizations.
 * @param candidate - One candidate from the authorized inventory.
 * @returns The current decision for this Node.
 */
async function assessApplicationCandidate(
    matching: TicketPlacementMatcher,
    application: PreparedAdmission,
    candidate: PlacementCandidateFacts,
): Promise<AdmissionCandidate>
{
    return {
        nodeId: candidate.nodeId,
        ...(candidate.imageCached ? { imageCached: true } : {}),
        decision: await matching.decide(
            candidate,
            application.contract,
            application.networkRevisionId,
            application.frozen,
            application.observedAtMs,
            application.commitFacts.consumerId,
        ),
    };
}

/**
 * Checks whether a candidate environment matches the frozen application.
 * @param candidate - Prepared candidate decision.
 * @returns Whether the environment matches.
 */
function candidateEnvironmentMatches(candidate: AdmissionCandidate): boolean
{
    return candidate.decision.environmentMatches;
}

/**
 * Checks whether a candidate has no current eligibility blockers.
 * @param candidate - Prepared candidate decision.
 * @returns Whether the candidate has no reason codes.
 */
function hasNoReasonCodes(candidate: AdmissionCandidate): boolean
{
    return candidate.decision.reasonCodes.length === 0;
}

/**
 * Reads the Node identity from a prepared candidate.
 * @param candidate - Prepared candidate decision.
 * @returns The candidate Node identifier.
 */
function candidateNodeId(candidate: AdmissionCandidate): string
{
    return candidate.nodeId;
}

/**
 * Validates a consumer acquisition key before any read or seal.
 * @param key - Original idempotency key.
 * @param delegated - Whether this call is the delegated-child application path.
 */
function validateAcquireKey(key: string, delegated: boolean): void
{
    if (
        !key ||
        key.length > 200 ||
        (!delegated && key.startsWith(delegationAdmissionKeyPrefix))
    )
    {
        throw new RangeError("Invalid idempotency key");
    }
}

/**
 * Validates the canonical request fingerprint supplied to a lookup.
 * @param requestHash - Lowercase SHA-256 hex digest.
 * @returns The validated digest.
 */
function validateRequestHash(requestHash: string): string
{
    if (!/^[a-f0-9]{64}$/.test(requestHash))
    {
        throw new RangeError("Invalid request hash");
    }
    return requestHash;
}

/**
 * Projects one durable receipt into the public acquisition decision.
 * @param row - Receipt stored under the original consumer key.
 * @param requestHash - Canonical fingerprint recomputed for this query.
 * @returns Accepted, rejected or closed decision after fingerprint validation.
 */
function decisionFromReceipt(
    row: AcquireReceipt,
    requestHash: string,
): AcquireDecision
{
    if (row.requestHash !== requestHash)
    {
        throw new ApplicationError("idempotency_key_reused");
    }
    if (row.closed)
    {
        return {
            outcome: "closed",
            requestHash,
            ...acquireClosedFacts(row.closed),
        };
    }
    if (row.ticketId)
    {
        return { outcome: "accepted", requestHash, ticketId: row.ticketId };
    }
    const rejected: AcquireRejectedDecision | undefined = rejectedDecision(row, requestHash);
    if (rejected)
    {
        return rejected;
    }
    throw new Error("Idempotent response is incomplete");
}

/**
 * Replays a durable receipt as the original accepted or rejected outcome.
 * @param row - Receipt stored under the original consumer key.
 * @param requestHash - Canonical fingerprint recomputed for this call.
 * @param message - Optional validation message for a rejected replay.
 * @returns The accepted result for a previously recorded Ticket.
 */
function replay(
    row: AcquireReceipt,
    requestHash: string,
    message?: string,
): AcquireResult
{
    if (row.requestHash !== requestHash)
    {
        throw new ApplicationError("idempotency_key_reused");
    }
    if (row.closed)
    {
        throw new AcquireClosedError(acquireClosedFacts(row.closed));
    }
    if (row.ticketId)
    {
        return { ticketId: row.ticketId, phase: "queued", replayed: true };
    }
    const rejected: ReturnType<typeof rejectedDecision> = rejectedDecision(row, requestHash);
    if (rejected)
    {
        const error: AcquireRejectedError = new AcquireRejectedError(rejected.code, message, rejected.admissionLimit);
        if ("executionReason" in rejected)
        {
            Object.assign(error, { executionReason: rejected.executionReason });
        }
        throw error;
    }
    if (message)
    {
        throw new RangeError(message);
    }
    throw new Error("Idempotent response is incomplete");
}

/**
 * Decodes lookup and retry through the same shared rejection schema.
 * @param row - Receipt projected under the original consumer key.
 * @param requestHash - The original request fingerprint.
 * @returns Validated rejection, if recorded and complete.
 */
function rejectedDecision(row: AcquireReceipt, requestHash: string): AcquireRejectedDecision | undefined
{
    const decoded: ReturnType<typeof AcquireDecisionSchema.safeParse> = AcquireDecisionSchema.safeParse({
        outcome: "rejected",
        requestHash,
        code: row.rejectedCode,
        ...(row.admissionLimit === undefined ? {} : { admissionLimit: row.admissionLimit }),
        ...("executionReason" in row ? { executionReason: row.executionReason } : {}),
    });
    return decoded.success && decoded.data.outcome === "rejected" ? decoded.data : undefined;
}

const rejectionCodes: readonly string[] = [
    "invalid_request",
    "environment_unsupported",
    "not_found",
    "queue_limit_exceeded",
    "execution_restore_unavailable",
];

/**
 * Classifies an admission failure into a public rejection code.
 * @param error - Failure observed during preparation or commit.
 * @returns The matching rejection code, if the failure is classified.
 */
function rejectionCode(error: unknown): AcquireRejectionCode | undefined
{
    if (error instanceof RangeError)
    {
        return "invalid_request";
    }
    if (
        error instanceof ApplicationError &&
        rejectionCodes.includes(error.code as AcquireRejectionCode)
    )
    {
        return error.code as AcquireRejectionCode;
    }
    return undefined;
}
