import { expect, it } from "vitest";
import type { AcquireRequest } from "@hitchlet/contracts";
import {
    RequestAdmission,
    type AcquireReceipt,
    type AdmissionCandidate,
    type AdmissionCommitCommand,
    type AdmissionCommitOutcome,
    type PreparedAdmission,
    type RequestAdmissionPort,
} from "../../src/admission/index.js";

const request: AcquireRequest = {
    image: { versionId: "00000000-0000-4000-8000-000000000001" },
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
    networkProfileId: "00000000-0000-4000-8000-000000000002",
};

const prepared: PreparedAdmission = {
    contract: {
        image: { versionId: "00000000-0000-4000-8000-000000000001" },
        networkProfileId: request.networkProfileId,
        resources: {
            request: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
            limit: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
            scratchEnforcement: "best_effort",
            isolation: "shared_kernel",
            accelerators: [],
        },
        kind: "container",
        allowedArchitectures: ["arm64"],
        allowedProviders: ["docker"],
        locality: "local_only",
        siteIds: [],
        requiredLabels: {},
        requiredCapabilities: [],
        storage: [],
        access: { protocol: "ssh" },
        lease: {
            requestedSeconds: 900,
            maximumLifetimeSeconds: 7_200,
            queueTimeoutSeconds: 600,
            provisioningTimeoutSeconds: 300,
            expiryPolicyId: "00000000-0000-4000-8000-000000000003",
            maximumTtlSeconds: 3_600,
        },
        labels: {},
    },
    versionId: "image-version",
    networkRevisionId: "network-revision",
    frozen: {},
    observedAtMs: 1_700_000_000_000,
    commitFacts: {
        consumerId: "consumer",
        consumerVersion: 1,
        maxQueued: 3,
        quotaSnapshot: {},
        networkProfileId: "network-profile",
        denyRevisionId: "deny-revision",
        storageGrants: [],
    },
};

/** Records which admission effects were invoked. */
interface AdmissionCalls
{
    /** Prepared authorization snapshots. */
    prepares: number;
    /** Candidate assessments. */
    candidates: number;
    /** Attempts to accept a prepared application. */
    commits: number;
    /** Attempts to record a rejection. */
    rejections: number;
}

/** Isolated application fixture with a receipt ledger. */
interface AdmissionFixture
{
    /** Observed calls across the port. */
    readonly calls: AdmissionCalls;
    /** Adapter stand-in for an application. */
    readonly port: RequestAdmissionPort;
}

/**
 * Provides a deterministic admission adapter with replayable receipts.
 * @returns The port and its observed calls.
 */
function createPort(): AdmissionFixture
{
    const receipts: Map<string, AcquireReceipt> = new Map<string, AcquireReceipt>();
    const calls: AdmissionCalls = { prepares: 0, candidates: 0, commits: 0, rejections: 0 };
    return {
        calls,
        port: {
            now: (): number => 1_700_000_001_000,
            id: (): string => "ticket-1",
            prepare,
            receipt: async (_consumerId: string, key: string): Promise<AcquireReceipt | undefined> => receipts.get(key),
            reject,
            withdrawAcquire: async (_consumerId: string, key: string, requestHash: string): Promise<AcquireReceipt> =>
            {
                const existing: AcquireReceipt | undefined = receipts.get(key);
                if (existing)
                {
                    return existing;
                }
                const receipt: AcquireReceipt = {
                    requestHash,
                    ticketId: null,
                    closed: { reason: "withdrawn", closedAtMs: 1_700_000_001_000, ticketId: null },
                };
                receipts.set(key, receipt);
                return receipt;
            },
            candidates,
            commit,
            queued: (): void => undefined,
        },
    };

    /**
     * Returns the authorized selection captured before candidate evaluation.
     * @returns The frozen authorization.
     */
    async function prepare(): Promise<PreparedAdmission>
    {
        calls.prepares++;
        return prepared;
    }

    /**
     * Records the first rejected application receipt.
     * @param _consumerId - Owner of the request.
     * @param key - Application's original key.
     * @param requestHash - Application fingerprint.
     * @param code - Rejection classified by Ticket.
     * @returns The durable rejection.
     */
    async function reject(_consumerId: string, key: string, requestHash: string, code: string): Promise<AcquireReceipt>
    {
        calls.rejections++;
        const receipt: AcquireReceipt = { requestHash, ticketId: null, rejectedCode: code };
        receipts.set(key, receipt);
        return receipt;
    }

    /**
     * Approves an available execution candidate.
     * @returns A decision allowing the requested environment.
     */
    async function candidates(): Promise<readonly AdmissionCandidate[]>
    {
        calls.candidates++;
        return [{
            nodeId: "node-1",
            decision: { matches: true, environmentMatches: true, reasonCodes: [] },
        }];
    }

    /**
     * Saves one accepted ticket and its original request fingerprint.
     * @param input - The command to the admission transaction.
     * @returns The accepted Ticket ID.
     */
    async function commit(input: Parameters<RequestAdmissionPort["commit"]>[0]): Promise<AdmissionCommitOutcome>
    {
        calls.commits++;
        const command: AdmissionCommitCommand = input.command;
        receipts.set(command.key, { requestHash: command.requestHash, ticketId: command.issued.ticketId });
        return { kind: "created", ticketId: command.issued.ticketId };
    }
}

it("replays the original accepted receipt without preparing or committing again", testReplay);

/**
 * Exercises replay of a previously accepted request.
 */
async function testReplay(): Promise<void>
{
    const fixture: AdmissionFixture = createPort();
    const admission: RequestAdmission = new RequestAdmission(fixture.port);
    await expect(admission.acquire("consumer", "same-key", request)).resolves.toEqual({
        ticketId: "ticket-1", phase: "queued", replayed: false,
    });
    await expect(admission.acquire("consumer", "same-key", request)).resolves.toEqual({
        ticketId: "ticket-1", phase: "queued", replayed: true,
    });
    expect(fixture.calls).toEqual({ prepares: 1, candidates: 1, commits: 1, rejections: 0 });
}

it("previews eligibility without committing a Ticket", testPreview);

/**
 * Exercises a preview without a write or receipt.
 */
async function testPreview(): Promise<void>
{
    const fixture: AdmissionFixture = createPort();
    const admission: RequestAdmission = new RequestAdmission(fixture.port);
    await expect(admission.preview("consumer", request)).resolves.toMatchObject({
        observedAtMs: 1_700_000_000_000,
        capacityGuaranteed: false,
        eligibleNodeIds: ["node-1"],
    });
    expect(fixture.calls).toEqual({ prepares: 1, candidates: 1, commits: 0, rejections: 0 });
}

it("hands the frozen queue deadline and only explicit automatic lease terms to persistence", testWriteIntent);

/**
 * Checks the absolute queue deadline and optional automatic renewal horizon at the transaction.
 */
async function testWriteIntent(): Promise<void>
{
    const fixture: AdmissionFixture = createPort();
    const commands: AdmissionCommitCommand[] = [];
    fixture.port.commit = capture;
    const admission: RequestAdmission = new RequestAdmission(fixture.port);
    await admission.acquire("consumer", "automatic-default", request, { automaticLease: true });
    expect(commands[0]).toMatchObject({
        issued: { action: "issue", ticketId: "ticket-1", phase: "queued", version: 1 },
        queueDeadlineMs: 1_700_000_600_000,
        frozenSelection: { automaticLease: true },
    });
    expect(commands[0]).not.toHaveProperty("frozenSelection.automaticLeaseHorizonSeconds");

    const explicit: PreparedAdmission = {
        ...prepared,
        commitFacts: { ...prepared.commitFacts, automaticLeaseHorizonSeconds: 7_200 },
    };
    fixture.port.prepare = async (): Promise<PreparedAdmission> => explicit;
    await admission.acquire("consumer", "automatic-explicit", request, { automaticLease: true });
    expect(commands[1]).toMatchObject({
        queueDeadlineMs: 1_700_000_600_000,
        frozenSelection: { automaticLease: true, automaticLeaseHorizonSeconds: 7_200 },
    });

    /**
     * Captures what the admission service submits to an independent adapter.
     * @param input - The command to the admission transaction.
     * @returns The accepted Ticket ID.
     */
    async function capture(input: Parameters<RequestAdmissionPort["commit"]>[0]): Promise<AdmissionCommitOutcome>
    {
        commands.push(input.command);
        return { kind: "created", ticketId: input.command.issued.ticketId };
    }
}

it("classifies a failed write from observed facts and keeps unexplained failures", testFailedWrite);

/**
 * Verifies the Ticket rejection precedence and preserves an unrelated persistence error.
 */
async function testFailedWrite(): Promise<void>
{
    const fixture: AdmissionFixture = createPort();
    const failure: Error = new Error("Optional storage profile was changed");
    let facts: AdmissionCommitOutcome = {
        kind: "write_failed", error: failure, consumerActive: false, queuedCount: 3,
    };
    fixture.port.commit = async (): Promise<AdmissionCommitOutcome> => facts;
    const admission: RequestAdmission = new RequestAdmission(fixture.port);

    await expect(admission.acquire("consumer", "gone", request)).rejects.toMatchObject({
        code: "not_found", operationOutcome: "rejected",
    });
    facts = { ...facts, consumerActive: true };
    await expect(admission.acquire("consumer", "gone", request)).rejects.toMatchObject({ code: "not_found" });
    await expect(admission.acquire("consumer", "queue-full", request)).rejects.toMatchObject({
        code: "queue_limit_exceeded", operationOutcome: "rejected",
    });
    facts = { ...facts, queuedCount: 2 };
    await expect(admission.acquire("consumer", "other-error", request)).rejects.toBe(failure);
    expect(fixture.calls.rejections).toBe(2);
}
