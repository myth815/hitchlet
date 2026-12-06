import {
    InMemoryTicketStore,
    TicketCommandKind,
    TicketErrorCode,
    TicketManager,
    TicketSettlementKind,
    TicketStatus,
    type TicketReceipt,
} from "@differentiableai/foundation/tickets";
import type { AcceptedAcquireRequest, AcquireRequest } from "@hitchlet/contracts";
import {
    leaseContractConsumerParty,
    leaseContractControllerParty,
    leaseContractExecutionParty,
    leaseContractPolicy,
    leaseDeadline,
    LeaseContractEvidenceKind,
    NoMatchingEnvironmentError,
    normalizeAcquireRequest,
    terminalReasonFor,
    type AcquireNormalizationContext,
    type LeaseContractEvidence,
    type LeaseContractScope,
} from "@hitchlet/ticket-policy";
import { expect, it } from "vitest";

/** An authorized directory supplied by any application implementing admission. */
const context: AcquireNormalizationContext = {
    resolvedImageVersionId: "image-version",
    authorizedArchitectures: ["arm64"],
    authorizedProviders: ["tart"],
    authorizedSiteIds: ["local"],
    authorizedMachineIds: ["studio"],
    authorizedNodeIds: ["node"],
    resourceMaximums: { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 0 },
    maximumTtlSeconds: 300,
    maximumLifetimeSeconds: 180,
    queueTimeoutSeconds: 60,
    defaultExpiryPolicyId: "return",
};

/** Resource request used to verify the package's public admission surface. */
const request: AcquireRequest = {
    image: { imageId: "image", alias: "current" },
    kind: "vm",
    guestOs: "linux",
    networkProfileId: "private-network",
    resources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
};

it("normalizes authorized scopes and enforces the accepted lease and release boundaries", testAdmission);

/**
 * Exercises the package entry point with accepted and refused applications.
 */
function testAdmission(): void
{
    const accepted: AcceptedAcquireRequest = normalizeAcquireRequest(request, context);
    expect(accepted).toMatchObject({
        image: { versionId: "image-version" },
        allowedArchitectures: ["arm64"],
        allowedNodeIds: ["node"],
        resources: { isolation: "virtual_machine" },
        lease: { requestedSeconds: 180, maximumTtlSeconds: 180, queueTimeoutSeconds: 60 },
    });
    expect(() => normalizeAcquireRequest({ ...request, allowedNodeIds: ["other"] }, context))
        .toThrow(NoMatchingEnvironmentError);
    expect(() => normalizeAcquireRequest({ ...request, lease: { requestedSeconds: 181 } }, context))
        .toThrow("requestedSeconds exceeds the authorized maximum");
    expect(terminalReasonFor("queued", "consumer_cancel"))
        .toEqual({ phase: "released", reason: "consumer_cancel" });
    expect(terminalReasonFor("ready", "consumer_release"))
        .toEqual({ phase: "releasing", reason: "consumer_release" });
    expect(() => terminalReasonFor("releasing", "consumer_cancel"))
        .toThrow("Ticket already has a terminal decision");
    expect(leaseDeadline(1000, 60)).toBe(61_000);
    expect(() => leaseDeadline(Number.MAX_SAFE_INTEGER, 1)).toThrow(RangeError);
}

it("runs the same contract evidence policy on a Foundation in-memory ledger", testContractEvidence);

/**
 * Verifies portable claim and return with wrong-generation and substituted-operation proofs.
 */
async function testContractEvidence(): Promise<void>
{
    const scope: LeaseContractScope = { ticketId: "ticket", cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 };
    const provision: LeaseContractEvidence = {
        kind: LeaseContractEvidenceKind.Provision,
        ticketId: scope.ticketId,
        allocationId: "allocation",
        leaseId: "lease",
        generation: 1,
        controlVersion: 1,
        operationId: "create",
    };
    const cleanup: LeaseContractEvidence = {
        ...provision,
        kind: LeaseContractEvidenceKind.Cleanup,
        controlVersion: 2,
        operationId: "destroy",
    };
    const owner: string = leaseContractConsumerParty("tenant");
    const store: InMemoryTicketStore<LeaseContractScope, LeaseContractEvidence> = new InMemoryTicketStore<LeaseContractScope, LeaseContractEvidence>();
    const manager: TicketManager<LeaseContractScope, LeaseContractEvidence> = new TicketManager<LeaseContractScope, LeaseContractEvidence>(store, leaseContractPolicy);
    try
    {
        const offered: TicketReceipt = await manager.execute({
            id: "apply",
            kind: TicketCommandKind.Offer,
            actorId: leaseContractControllerParty,
            ticketId: scope.ticketId,
            fulfillerId: owner,
            parent: null,
            terms: { scope, expiresAt: null, canDelegate: false },
        });
        const begun: TicketReceipt = await manager.execute({
            id: "reserve",
            kind: TicketCommandKind.BeginFulfillment,
            actorId: leaseContractExecutionParty,
            ticketId: scope.ticketId,
            expectedRevision: offered.ticketRevision,
            evidence: provision,
        });
        const claimed: TicketReceipt = await manager.execute({
            id: "claim",
            kind: TicketCommandKind.Accept,
            actorId: owner,
            ticketId: scope.ticketId,
            expectedRevision: begun.ticketRevision,
        });
        const recall: TicketReceipt = await manager.execute({
            id: "return",
            kind: TicketCommandKind.Recall,
            actorId: leaseContractControllerParty,
            ticketId: scope.ticketId,
            expectedRevision: claimed.ticketRevision,
            reason: "consumer_release",
        });
        await expect(manager.execute({
            id: "wrong-generation",
            kind: TicketCommandKind.ConfirmRecall,
            actorId: leaseContractExecutionParty,
            ticketId: scope.ticketId,
            expectedRevision: recall.ticketRevision,
            recallId: recall.commandId,
            evidence: { ...cleanup, generation: 2 },
        })).rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        await expect(manager.execute({
            id: "stale-control",
            kind: TicketCommandKind.ConfirmRecall,
            actorId: leaseContractExecutionParty,
            ticketId: scope.ticketId,
            expectedRevision: recall.ticketRevision,
            recallId: recall.commandId,
            evidence: { ...cleanup, controlVersion: 1 },
        })).rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        const confirmed: TicketReceipt = await manager.execute({
            id: "confirm-return",
            kind: TicketCommandKind.ConfirmRecall,
            actorId: leaseContractExecutionParty,
            ticketId: scope.ticketId,
            expectedRevision: recall.ticketRevision,
            recallId: recall.commandId,
            evidence: cleanup,
        });
        await expect(manager.execute({
            id: "substituted-cleanup",
            kind: TicketCommandKind.Settle,
            actorId: leaseContractControllerParty,
            ticketId: scope.ticketId,
            expectedRevision: confirmed.ticketRevision,
            evidence: { ...cleanup, operationId: "another-operation" },
        })).rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        await manager.execute({
            id: "settle",
            kind: TicketCommandKind.Settle,
            actorId: leaseContractControllerParty,
            ticketId: scope.ticketId,
            expectedRevision: confirmed.ticketRevision,
            evidence: cleanup,
        });
        expect((await store.load()).tickets[0]).toMatchObject({
            status: TicketStatus.Settled,
            settlement: { kind: TicketSettlementKind.Recalled },
        });
    }
    finally
    {
        manager.dispose();
    }
}
