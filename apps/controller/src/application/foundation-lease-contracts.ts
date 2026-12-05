import {
    TicketCommandKind,
    TicketError,
    TicketErrorCode,
    TicketEvidenceKind,
    TicketManager,
    TicketStatus,
    type ITicketPolicy,
    type Ticket,
    type TicketCommand,
    type TicketPolicyContext,
    type TicketReceipt,
} from "@differentiableai/foundation/tickets";
import { FoundationTicketStore } from "../storage/foundation-ticket-store.js";
import { StorageError, type Storage } from "../storage/index.js";
import type { Statement } from "../storage/protocol.js";

/** The resource envelope granted by one ordinary Hitchlet Ticket. */
export interface LeaseContractScope
{
    /** Original Hitchlet Ticket that controls access to the environment. */
    readonly ticketId: string;
    /** Frozen CPU request in millicores. */
    readonly cpuMillis: number;
    /** Frozen memory request in MiB. */
    readonly memoryMiB: number;
    /** Frozen scratch request in MiB. */
    readonly scratchMiB: number;
}

/** Local durable records that can be referenced in the contract ledger. */
export enum LeaseContractEvidenceKind
{
    /** The exact allocation and provision operation being enqueued. */
    Provision = "provision",
    /** The exact verified cleanup operation completing a return. */
    Cleanup = "cleanup",
}

/** Non-secret references to the resource action and its frozen generation. */
export interface LeaseContractEvidence
{
    /** Kind of physical action recorded in Hitchlet. */
    readonly kind: LeaseContractEvidenceKind;
    /** Original Hitchlet Ticket. */
    readonly ticketId: string;
    /** Authoritative physical allocation. */
    readonly allocationId: string;
    /** Original lease of the allocation. */
    readonly leaseId: string;
    /** Allocation generation observed by the operation. */
    readonly generation: number;
    /** Allocation control version expected by the operation. */
    readonly controlVersion: number;
    /** Original provision or cleanup operation. */
    readonly operationId: string;
}

/** Holds the original queued contract and any later external intent or proof. */
export type HitchletLeaseContract = Ticket<LeaseContractScope, LeaseContractEvidence>;

/** Persisted Hitchlet termination and the verified cleanup row, if present. */
interface TerminationFact
{
    /** Ticket ID used by both ledgers. */
    readonly ticketId: string;
    /** Original termination reason chosen by the resource owner. */
    readonly reason: string;
    /** Exact allocation, if a physical environment was planned. */
    readonly allocationId: string | null;
    /** Lease belonging to the exact allocation and generation. */
    readonly leaseId: string | null;
    /** Physical generation. */
    readonly generation: bigint | null;
    /** Exact successful cleanup operation, if recorded. */
    readonly cleanupOperationId: string | null;
    /** Control version of that cleanup operation. */
    readonly cleanupControlVersion: bigint | null;
}

const controllerParty: string = "hitchlet:controller";
const executionParty: string = "hitchlet:verified-execution";

/**
 * Maps a stable Hitchlet consumer to a contract participant.
 * @param consumerId - The authorized consumer ID, independent of its credential.
 * @returns The corresponding Foundation participant.
 */
function consumerParty(consumerId: string): string
{
    return `consumer:${consumerId}`;
}

/**
 * Compares the persistent allocation identity of two operation references.
 * @param left - First operation reference.
 * @param right - Second operation reference.
 * @returns Whether both references belong to the same allocation and lease.
 */
function sameAllocation(left: LeaseContractEvidence, right: LeaseContractEvidence): boolean
{
    return left.ticketId === right.ticketId && left.allocationId === right.allocationId
        && left.leaseId === right.leaseId && left.generation === right.generation;
}

/**
 * Checks that the Controller is vouching for a physical intent or cleanup fact.
 * @param ticket - Target contract in the current ledger revision.
 * @param kind - Purpose that Foundation is verifying.
 * @param evidence - References read from or committed with the physical allocation.
 * @param context - Authenticated participant and current contract relations.
 * @returns Whether this fact is sufficient for the requested transition.
 */
function validateEvidence(
    ticket: HitchletLeaseContract,
    kind: TicketEvidenceKind,
    evidence: LeaseContractEvidence,
    context: TicketPolicyContext<LeaseContractScope, LeaseContractEvidence>,
): boolean
{
    if (kind === TicketEvidenceKind.FulfillmentStarted)
    {
        return context.actorId === executionParty && evidence.kind === LeaseContractEvidenceKind.Provision
            && evidence.ticketId === ticket.terms.scope.ticketId;
    }
    if (kind === TicketEvidenceKind.RecallConfirmed)
    {
        const provision: LeaseContractEvidence | undefined = ticket.fulfillment?.evidence;
        return context.actorId === executionParty && evidence.kind === LeaseContractEvidenceKind.Cleanup
            && provision !== undefined && sameAllocation(provision, evidence)
            && evidence.controlVersion > provision.controlVersion;
    }
    if (kind === TicketEvidenceKind.ReturnAccepted)
    {
        const confirmation: LeaseContractEvidence | undefined = ticket.recall?.confirmation?.evidence;
        return context.actorId === ticket.issuerId && confirmation !== undefined
            && sameAllocation(confirmation, evidence) && confirmation.operationId === evidence.operationId
            && confirmation.controlVersion === evidence.controlVersion && confirmation.kind === evidence.kind;
    }
    return false;
}

const policy: ITicketPolicy<LeaseContractScope, LeaseContractEvidence> = {
    /**
     * Allows only Controller-verified resource operations to report external facts.
     * @param _ticket - Target contract.
     * @param _kind - Resource fact being reported.
     * @param actorId - Resolved participant for the report.
     * @returns Whether this participant is the resource proof reporter.
     */
    canReport(_ticket: HitchletLeaseContract, _kind: TicketEvidenceKind, actorId: string): boolean
    {
        return actorId === executionParty;
    },
    /**
     * Ordinary allocations use the existing reservation and access path.
     * @returns Whether this entry point can grant a subordinate allocation.
     */
    canDelegate(): boolean
    {
        return false;
    },
    validateEvidence,
};

/** Bridges Foundation contracts and the original Hitchlet SQLite resource lifecycle. */
export class FoundationLeaseContracts
{
    /**
     * Uses the same connection worker as the Hitchlet physical ledger.
     * @param storage - Active Controller storage.
     * @param now - Application clock for evaluating Foundation commands.
     */
    public constructor(private readonly storage: Storage, private readonly now: () => number = Date.now)
    {
    }

    /**
     * Reads the internal contract for an ordinary Hitchlet Ticket.
     * @param ticketId - Original Hitchlet Ticket identifier.
     * @returns The contract, if this Ticket was issued through Foundation.
     */
    public async read(ticketId: string): Promise<HitchletLeaseContract | undefined>
    {
        const store: FoundationTicketStore<LeaseContractScope, LeaseContractEvidence> = new FoundationTicketStore(this.storage, ticketId);
        const ledger: Awaited<ReturnType<typeof store.load>> = await store.load();
        return ledger.tickets[0];
    }

    /**
     * Issues the resource contract in the original queued Ticket transaction.
     * @param scope - Frozen resource envelope.
     * @param consumerId - Party entitled to claim the resulting lease.
     * @param statements - Existing ticket, idempotency and grant writes.
     */
    public async issue(scope: LeaseContractScope, consumerId: string, statements: readonly Statement[]): Promise<void>
    {
        await this.execute({
            id: `acquire:${scope.ticketId}`,
            kind: TicketCommandKind.Offer,
            ticketId: scope.ticketId,
            actorId: controllerParty,
            fulfillerId: consumerParty(consumerId),
            parent: null,
            // The independent root grant authorizes an allocation. The confirmed
            // physical lease still sets and can shorten its actual usable deadline.
            terms: { scope, expiresAt: null, canDelegate: false },
        }, statements);
    }

    /**
     * Binds external fulfillment to the exact allocation, claim and provision intent.
     * @param reference - Values frozen by the existing reservation transaction.
     * @param expectedTicketVersion - Version of the queued physical ticket seen by the scheduler.
     * @param statements - Original physical reservation writes.
     * @throws {StorageError} The queued reservation candidate changed before the contract command.
     */
    public async begin(reference: LeaseContractEvidence, expectedTicketVersion: number, statements: readonly Statement[]): Promise<void>
    {
        const ticket: HitchletLeaseContract | undefined = await this.read(reference.ticketId);
        if (ticket === undefined)
        {
            await this.storage.batchTransaction(statements);
            return;
        }
        try
        {
            await this.execute({
                id: `provision:${reference.operationId}`,
                kind: TicketCommandKind.BeginFulfillment,
                ticketId: ticket.id,
                expectedRevision: ticket.revision,
                actorId: executionParty,
                evidence: reference,
            }, statements);
        }
        catch (error: unknown)
        {
            if (error instanceof TicketError && error.code === TicketErrorCode.InvalidState)
            {
                const queued: Readonly<Record<"id", string>> | undefined = await this.storage.get(
                    "SELECT id FROM tickets WHERE id = ? AND version = ? AND phase = 'queued'",
                    [reference.ticketId, expectedTicketVersion],
                );
                if (queued === undefined)
                {
                    throw new StorageError("STORAGE_CAS_FAILED", "Queued reservation candidate changed before fulfillment");
                }
            }
            throw error;
        }
    }

    /**
     * Accepts the contract in the winning first-claim confirmation transaction.
     * @param ticketId - The physical Ticket being claimed.
     * @param consumerId - Authenticated consumer that submitted the claim.
     * @param renewalId - Persisted proposal supplying stable command identity.
     * @param statements - Existing confirmed-receipt and lease writes.
     */
    public async accept(ticketId: string, consumerId: string, renewalId: string, statements: readonly Statement[]): Promise<void>
    {
        const ticket: HitchletLeaseContract | undefined = await this.read(ticketId);
        if (ticket === undefined || ticket.status !== TicketStatus.Offered)
        {
            // Existing deployments may have queued or ready Tickets issued before
            // the migration. The physical CAS also identifies concurrent replay.
            await this.storage.batchTransaction(statements);
            return;
        }
        await this.execute({
            id: `claim:${renewalId}`,
            kind: TicketCommandKind.Accept,
            ticketId,
            expectedRevision: ticket.revision,
            actorId: consumerParty(consumerId),
        }, statements);
    }

    /**
     * Reconciles releases and expiries using the authoritative physical records.
     *
     * The original allocation stays occupied through uncertainty. Its verified
     * cleanup is written first, so restart can finish the contract without
     * calling the provider or releasing the same capacity again.
     * @returns Number of original contracts examined.
     */
    public async reconcileTerminations(): Promise<number>
    {
        const facts: readonly TerminationFact[] = await this.storage.all<TerminationFact>(`
            SELECT t.id AS ticketId, t.terminal_reason AS reason, a.id AS allocationId,
                l.id AS leaseId, a.generation AS generation, o.id AS cleanupOperationId,
                o.control_version AS cleanupControlVersion
            FROM tickets t JOIN foundation_ticket_ledgers f ON f.id=t.id
            LEFT JOIN allocations a ON a.ticket_id=t.id AND a.purpose='tenant'
            LEFT JOIN leases l ON l.ticket_id=t.id AND l.allocation_id=a.id AND l.generation=a.generation
            LEFT JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.cleanup'
                AND o.generation=a.generation AND o.control_version=a.control_version AND o.state='succeeded'
                AND t.phase='released' AND a.observed_state='absent' AND a.cleanup_status='complete'
                AND l.state='revoked' AND json_type(o.result_json,'$.verifiedAbsentAtMs')='integer'
            WHERE t.phase IN ('releasing','released')
                AND (json_extract(f.snapshot_json,'$.tickets[0].status') IN ('offered','active')
                    OR (o.id IS NOT NULL AND json_extract(f.snapshot_json,'$.tickets[0].status')='recalling'))
            ORDER BY t.updated_at_ms, t.id LIMIT 64`);
        for (const fact of facts)
        {
            await this.reconcileTermination(fact);
        }
        return facts.length;
    }

    /**
     * Records the original recall and settles it only from verified cleanup.
     * @param fact - Termination and, when available, the exact cleanup operation.
     */
    private async reconcileTermination(fact: TerminationFact): Promise<void>
    {
        let ticket: HitchletLeaseContract | undefined = await this.read(fact.ticketId);
        if (ticket === undefined || ticket.status === TicketStatus.Settled)
        {
            return;
        }
        if (ticket.status !== TicketStatus.Recalling)
        {
            await this.execute({
                id: `recall:${fact.ticketId}`,
                kind: TicketCommandKind.Recall,
                ticketId: ticket.id,
                expectedRevision: ticket.revision,
                actorId: controllerParty,
                reason: fact.reason,
            });
            ticket = await this.read(fact.ticketId);
        }
        if (ticket?.status !== TicketStatus.Recalling || ticket.recall === null || fact.allocationId === null
            || fact.leaseId === null || fact.generation === null || fact.cleanupOperationId === null
            || fact.cleanupControlVersion === null)
        {
            return;
        }
        const evidence: LeaseContractEvidence = {
            kind: LeaseContractEvidenceKind.Cleanup,
            ticketId: fact.ticketId,
            allocationId: fact.allocationId,
            leaseId: fact.leaseId,
            generation: Number(fact.generation),
            controlVersion: Number(fact.cleanupControlVersion),
            operationId: fact.cleanupOperationId,
        };
        if (ticket.recall.confirmation === null)
        {
            await this.execute({
                id: `cleanup:${fact.cleanupOperationId}`,
                kind: TicketCommandKind.ConfirmRecall,
                ticketId: ticket.id,
                expectedRevision: ticket.revision,
                actorId: executionParty,
                recallId: ticket.recall.commandId,
                evidence,
            });
            ticket = await this.read(fact.ticketId);
        }
        if (ticket?.status === TicketStatus.Recalling)
        {
            await this.execute({
                id: `settle:${fact.cleanupOperationId}`,
                kind: TicketCommandKind.Settle,
                ticketId: ticket.id,
                expectedRevision: ticket.revision,
                actorId: controllerParty,
                evidence,
            });
        }
    }

    /**
     * Executes one command and preserves known rollbacks for existing callers.
     * @param command - Stable command linked to the original physical intent.
     * @param companion - Physical writes to commit with the contract, when applicable.
     * @returns The command's durable receipt.
     */
    private async execute(command: TicketCommand<LeaseContractScope, LeaseContractEvidence>, companion?: readonly Statement[]): Promise<TicketReceipt>
    {
        const store: FoundationTicketStore<LeaseContractScope, LeaseContractEvidence> = new FoundationTicketStore(
            this.storage, command.ticketId, companion === undefined ? undefined : companionStatements,
        );
        const manager: TicketManager<LeaseContractScope, LeaseContractEvidence> = new TicketManager(store, policy, this.now);
        try
        {
            if (companion === undefined)
            {
                const receipt: TicketReceipt | undefined = await manager.getReceipt(command.id, command.actorId);
                if (receipt !== undefined)
                {
                    return receipt;
                }
            }
            return await manager.execute(command);
        }
        catch (error: unknown)
        {
            if (error instanceof TicketError && error.code === TicketErrorCode.CommitUnknown
                && error.cause instanceof Error && error.cause.name === "StorageError"
                && "code" in error.cause && typeof error.cause.code === "string")
            {
                throw new StorageError(error.cause.code, error.cause.message);
            }
            if (companion !== undefined && error instanceof TicketError && error.code === TicketErrorCode.RevisionConflict)
            {
                throw new StorageError("STORAGE_CAS_FAILED", "Foundation contract changed with the physical operation");
            }
            throw error;
        }
        finally
        {
            manager.dispose();
        }

        /**
         * Supplies the original SQL statements to the same SQLite commit.
         * @returns Companion statements frozen by the caller.
         */
        function companionStatements(): readonly Statement[]
        {
            return companion ?? [];
        }
    }
}
