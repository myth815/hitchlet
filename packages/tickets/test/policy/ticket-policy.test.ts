import {
    InMemoryTicketStore,
    TicketCommandKind,
    TicketErrorCode,
    TicketManager,
    TicketSettlementKind,
    TicketStatus,
    type OfferTicketCommand,
    type TicketCommand,
} from "@differentiableai/foundation/tickets";
import {
    leaseDeadline,
    terminalReasonFor,
} from "@hitchlet/tickets";
import {
    HitchletTicket,
    leaseContractControllerParty,
    leaseContractExecutionParty,
    leaseContractPolicy,
    LeaseContractEvidenceKind,
    type HitchletLeaseContract,
    type LeaseContractEvidence,
    type LeaseContractScope,
} from "@hitchlet/tickets/contract";
import { expect, it } from "vitest";

it("derives terminal decisions and computes lease deadlines", testLifecyclePolicy);

/**
 * Exercises the package's public lifecycle policy surface.
 */
function testLifecyclePolicy(): void
{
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

it("permits only workspace Junctions within the upstream tool disk grant", async (): Promise<void> =>
{
    const scope: LeaseContractScope = { ticketId: "parent", cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 };
    const placement: NonNullable<LeaseContractScope["placement"]> = {
        imageVersionId: "image", networkRevisionId: "network", kind: "vm", accessProtocol: "ssh", guestOs: "windows",
        architectures: ["amd64"], providers: ["hyperv"], sites: [], machines: null, nodes: null,
        labels: {}, capabilities: [], isolation: "virtual_machine", scratchEnforcement: "best_effort", storageMounts: 0, acceleratorRequests: 0,
    };
    const disk: NonNullable<typeof placement.toolDisk> = { mode: "read_only", digest: "sha256:" + "a".repeat(64) };
    const manager: TicketManager<LeaseContractScope, LeaseContractEvidence> = new TicketManager(new InMemoryTicketStore(), leaseContractPolicy);
    try
    {
        await manager.execute(HitchletTicket.offer("grant", {
            ...scope, placement: { ...placement, toolDisk: { ...disk, workspaceJunctions: ["Editor\\Saved"] } },
        }, "tenant"));
        await manager.execute(HitchletTicket.offer("no-placement", { ...scope, ticketId: "without-tool" }, "tenant"));
        const parent: HitchletLeaseContract = await readContract(manager, "parent");
        const missing: HitchletLeaseContract = await readContract(manager, "without-tool");
        const grant: (junction: string) => OfferTicketCommand<LeaseContractScope> = (junction: string): OfferTicketCommand<LeaseContractScope> => HitchletTicket.offer("child", {
            ...scope, ticketId: "child", placement: { ...placement, toolDisk: { ...disk, workspaceJunctions: [junction] } },
        }, "child", { expiresAt: 100 });
        expect(leaseContractPolicy.canDelegate(parent, grant("editor\\SAVED"), [])).toBe(true);
        expect(leaseContractPolicy.canDelegate(parent, grant("Unrequested\\Output"), [])).toBe(false);
        expect(leaseContractPolicy.canDelegate(missing, grant("Editor\\Saved"), [])).toBe(false);
    }
    finally
    {
        manager.dispose();
    }
});

it("captures offer terms when preparing the command without evaluating accessors", testPreparedInputs);

/**
 * Verifies that later changes to the caller's data cannot change a prepared command.
 */
function testPreparedInputs(): void
{
    const scope: LeaseContractScope = { ticketId: "ticket", cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 };
    const offer: OfferTicketCommand<LeaseContractScope> = HitchletTicket.offer("offer", scope, "tenant");
    Object.assign(scope, { cpuMillis: 1000 });
    expect(offer.terms.scope.cpuMillis).toBe(500);
    let read: boolean = false;
    Object.defineProperty(scope, "cpuMillis", { get: readCpu });
    expect(() => HitchletTicket.offer("invalid-offer", scope, "tenant"))
        .toThrow(expect.objectContaining({ code: TicketErrorCode.InvalidCommand }));
    expect(read).toBe(false);

    /**
     * Detects an attempt to read a property that is outside the command's data model.
     * @returns A value the preparation must never read.
     */
    function readCpu(): number
    {
        read = true;
        return 123;
    }
}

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
    const store: InMemoryTicketStore<LeaseContractScope, LeaseContractEvidence> = new InMemoryTicketStore<LeaseContractScope, LeaseContractEvidence>();
    const manager: TicketManager<LeaseContractScope, LeaseContractEvidence> = new TicketManager<LeaseContractScope, LeaseContractEvidence>(store, leaseContractPolicy);
    try
    {
        await manager.execute(HitchletTicket.offer("apply", scope, "tenant"));
        const offered: HitchletTicket = await readTicket();
        expect(offered.confirmReturn("too-early", leaseContractExecutionParty, cleanup)).toBeUndefined();
        expect(offered.settleReturn("too-early", leaseContractControllerParty, cleanup)).toBeUndefined();
        await expect(manager.execute(offered.beginFulfillment("wrong-reporter", "consumer:tenant", provision)))
            .rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        const report: LeaseContractEvidence = { ...provision };
        const begin: TicketCommand<LeaseContractScope, LeaseContractEvidence> =
            offered.beginFulfillment("reserve", leaseContractExecutionParty, report);
        Object.assign(report, { generation: 2 });
        await manager.execute(begin);
        expect(await readContract(manager, scope.ticketId)).toMatchObject({
            fulfillment: { evidence: { generation: 1 } },
        });
        const begun: HitchletTicket = await readTicket();
        const claim: TicketCommand<LeaseContractScope, LeaseContractEvidence> =
            requireCommand(begun.accept("claim", "tenant"));
        expect(claim).toMatchObject({ kind: TicketCommandKind.Accept, expectedRevision: 2, actorId: "consumer:tenant" });
        await expect(manager.execute(requireCommand(begun.accept("other", "another-tenant"))))
            .rejects.toMatchObject({ code: TicketErrorCode.Forbidden });
        const receipt: Awaited<ReturnType<typeof manager.execute>> = await manager.execute(claim);
        expect(await manager.execute(claim)).toEqual(receipt);
        const active: HitchletTicket = await readTicket();
        expect(active.accept("claim-again", "tenant")).toBeUndefined();
        await expect(manager.execute(requireCommand(active.recall("unrelated-recall", "consumer:other", "consumer_release"))))
            .rejects.toMatchObject({ code: TicketErrorCode.Forbidden });
        await manager.execute(requireCommand(active.recall("return", leaseContractControllerParty, "consumer_release")));
        const recalled: HitchletTicket = await readTicket();
        expect(recalled.recall("return-again", leaseContractControllerParty, "another_reason")).toBeUndefined();
        expect(recalled.settleReturn("too-early", leaseContractControllerParty, cleanup)).toBeUndefined();
        const wrongGeneration: TicketCommand<LeaseContractScope, LeaseContractEvidence> =
            requireCommand(recalled.confirmReturn("wrong-generation", leaseContractExecutionParty, { ...cleanup, generation: 2 }));
        expect(wrongGeneration).toMatchObject({ recallId: "return", expectedRevision: 4 });
        await expect(manager.execute(wrongGeneration))
            .rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        await expect(manager.execute(requireCommand(recalled.confirmReturn("stale-control", leaseContractExecutionParty, { ...cleanup, controlVersion: 1 }))))
            .rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        await manager.execute(requireCommand(recalled.confirmReturn("confirm-return", leaseContractExecutionParty, cleanup)));
        const confirmed: HitchletTicket = await readTicket();
        expect(confirmed.confirmReturn("duplicate-confirm", leaseContractExecutionParty, cleanup)).toBeUndefined();
        await expect(manager.execute(requireCommand(confirmed.settleReturn("consumer-settle", "consumer:tenant", cleanup))))
            .rejects.toMatchObject({ code: TicketErrorCode.Forbidden });
        await expect(manager.execute(requireCommand(confirmed.settleReturn("substituted-cleanup", leaseContractControllerParty, { ...cleanup, operationId: "another-operation" }))))
            .rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        await manager.execute(requireCommand(confirmed.settleReturn("settle", leaseContractControllerParty, cleanup)));
        expect((await store.load()).tickets[0]).toMatchObject({
            status: TicketStatus.Settled,
            settlement: { kind: TicketSettlementKind.Recalled },
        });
        const settled: HitchletTicket = await readTicket();
        expect(settled.recall("settled-recall", leaseContractControllerParty, "consumer_release")).toBeUndefined();
        expect(settled.settleReturn("settled-settle", leaseContractControllerParty, cleanup)).toBeUndefined();
    }
    finally
    {
        manager.dispose();
    }

    /**
     * Loads the most recent committed version of the same contract.
     * @returns The object backed by that specific revision.
     */
    async function readTicket(): Promise<HitchletTicket>
    {
        return new HitchletTicket(await readContract(manager, scope.ticketId));
    }
}

it("keeps a child's own issuer and revision when preparing return commands", testChildIssuer);

/**
 * Exercises the Ticket object against an existing delegated Foundation contract.
 * @remarks The test ledger authorizes delegation to verify the object independently of Hitchlet's root-only admission.
 */
async function testChildIssuer(): Promise<void>
{
    const scope: LeaseContractScope = { ticketId: "parent", cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 };
    const offer: ReturnType<typeof HitchletTicket.offer> = HitchletTicket.offer("issue-parent", scope, "intermediary");
    const store: InMemoryTicketStore<LeaseContractScope, LeaseContractEvidence> = new InMemoryTicketStore<LeaseContractScope, LeaseContractEvidence>();
    const manager: TicketManager<LeaseContractScope, LeaseContractEvidence> =
        new TicketManager(store, { ...leaseContractPolicy, canDelegate: (): boolean => true }, (): number => 10);
    try
    {
        await manager.execute({ ...offer, terms: { ...offer.terms, expiresAt: 100, canDelegate: true } });
        const parent: HitchletTicket = new HitchletTicket(await readContract(manager, "parent"));
        const accepted: Awaited<ReturnType<typeof manager.execute>> =
            await manager.execute(requireCommand(parent.accept("accept-parent", "intermediary")));
        await manager.execute({
            ...HitchletTicket.offer("issue-child", { ...scope, ticketId: "child" }, "tenant"),
            actorId: "consumer:intermediary",
            parent: { id: "parent", expectedRevision: accepted.ticketRevision },
            terms: { scope: { ...scope, ticketId: "child" }, expiresAt: 70, canDelegate: false },
        });
        const provision: LeaseContractEvidence = {
            kind: LeaseContractEvidenceKind.Provision,
            ticketId: "child",
            allocationId: "child-allocation",
            leaseId: "child-lease",
            generation: 1,
            controlVersion: 1,
            operationId: "child-fulfillment",
        };
        const cleanup: LeaseContractEvidence = {
            ...provision,
            kind: LeaseContractEvidenceKind.Cleanup,
            controlVersion: 2,
            operationId: "child-return",
        };
        await manager.execute(new HitchletTicket(await readContract(manager, "child")).beginFulfillment("start-child", leaseContractExecutionParty, provision));
        await manager.execute(requireCommand(new HitchletTicket(await readContract(manager, "child")).accept("accept-child", "tenant")));
        const childRecord: HitchletLeaseContract = await readContract(manager, "child");
        const child: HitchletTicket = new HitchletTicket(childRecord);
        Object.assign(childRecord, { id: "parent", issuerId: "hitchlet:controller", revision: 100 });
        const recall: TicketCommand<LeaseContractScope, LeaseContractEvidence> =
            requireCommand(child.recall("recall-child", "consumer:intermediary", "consumer_release"));
        expect(recall).toMatchObject({ ticketId: "child", actorId: "consumer:intermediary", expectedRevision: 3 });
        await manager.execute(recall);
        const recalling: HitchletTicket = new HitchletTicket(await readContract(manager, "child"));
        await manager.execute(requireCommand(recalling.confirmReturn("confirm-child", leaseContractExecutionParty, cleanup)));
        const confirmed: HitchletTicket = new HitchletTicket(await readContract(manager, "child"));
        const settlement: TicketCommand<LeaseContractScope, LeaseContractEvidence> =
            requireCommand(confirmed.settleReturn("settle-child", "consumer:intermediary", cleanup));
        expect(settlement).toMatchObject({ ticketId: "child", actorId: "consumer:intermediary", expectedRevision: 5 });
        await manager.execute(settlement);
        expect(await manager.getTicket("child")).toMatchObject({
            parentId: "parent",
            status: TicketStatus.Settled,
            settlement: { kind: TicketSettlementKind.Recalled },
        });
        expect(await manager.getTicket("parent")).toMatchObject({ status: TicketStatus.Active });
    }
    finally
    {
        manager.dispose();
    }
}

/**
 * Loads one committed contract without depending on the other tickets in its ledger.
 * @param manager - Foundation manager used by the fixture.
 * @param ticketId - Original target contract ID.
 * @returns The committed record to hydrate.
 */
async function readContract(
    manager: TicketManager<LeaseContractScope, LeaseContractEvidence>,
    ticketId: string,
): Promise<HitchletLeaseContract>
{
    const record: HitchletLeaseContract | undefined = await manager.getTicket(ticketId);
    if (record === undefined)
    {
        throw new Error("Expected the test Ticket");
    }
    return record;
}

/**
 * Asserts that the object exposes an action at the current stage.
 * @param command - Next command returned by the Ticket.
 * @returns Command expected to be ready for the manager.
 */
function requireCommand(
    command: TicketCommand<LeaseContractScope, LeaseContractEvidence> | undefined,
): TicketCommand<LeaseContractScope, LeaseContractEvidence>
{
    if (command === undefined)
    {
        throw new Error("Expected a Ticket command");
    }
    return command;
}
