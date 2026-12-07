import {
  TicketError,
  TicketErrorCode,
  TicketManager,
  type TicketCommand,
  type TicketReceipt,
} from "@differentiableai/foundation/tickets";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { TicketDelegationIntent } from "@hitchlet/contracts";
import type { TicketReturnLedger } from "@hitchlet/contracts/ticket-return";
import {
  HitchletTicket,
  leaseContractExecutionParty,
  leaseContractPolicy,
  type HitchletLeaseContract,
  type LeaseContractEvidence,
  type LeaseContractScope,
} from "@hitchlet/tickets/contract";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { FoundationTicketStore } from "./foundation-ticket-store.js";
import { delegatedAuthorityUntilSql } from "./delegation-authority.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";

interface ParentAuthority {
  readonly root_ticket_id: string;
  readonly provenance_version: bigint | number;
  readonly expires_at_ms: bigint | number;
}

/** Executes Hitchlet's Foundation Ticket commands over their original SQLite ledger. */
export class SQLiteHitchletTicketLedger
  implements
    TicketReturnLedger<
      HitchletLeaseContract,
      TicketCommand<LeaseContractScope, LeaseContractEvidence>
    >
{
  /**
   * Uses the same connection worker for the contract and any companion writes.
   * @param storage - Active Controller storage.
   * @param now - Application clock for preparing Foundation commands.
   */
  public constructor(
    private readonly storage: Storage,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Reads the original Ticket from its validated root ledger.
   * @param ticketId - Original Ticket identifier.
   * @returns The contract, if this Ticket was issued through Foundation.
   * @throws {Error} A ledger exists but is not bound to this root Ticket.
   */
  public async read(
    ticketId: string,
  ): Promise<HitchletLeaseContract | undefined> {
    const rootId: string = await this.rootOf(ticketId);
    const store = new FoundationTicketStore<
      LeaseContractScope,
      LeaseContractEvidence
    >(this.storage, rootId);
    const ledger = await store.load();
    const root: HitchletLeaseContract | undefined = ledger.tickets.find(
      (candidate: HitchletLeaseContract): boolean =>
        candidate.id === rootId && candidate.parentId === null,
    );
    if (ledger.tickets.length > 0 && root === undefined)
      throw new Error(
        "Stored Foundation ledger does not contain its Ticket root",
      );
    const ticket: HitchletLeaseContract | undefined = ledger.tickets.find(
      (candidate: HitchletLeaseContract): boolean => candidate.id === ticketId,
    );
    if (rootId !== ticketId && (!ticket || ticket.parentId === null))
      throw new Error(
        "Indexed child Ticket is absent from its original Foundation ledger",
      );
    return ticket;
  }

  /**
   * Issues a Foundation contract with the queued Ticket and its application receipt.
   * @param scope - Frozen resource envelope.
   * @param consumerId - Party entitled to claim the resulting lease.
   * @param statements - Physical Ticket, idempotency, and grant writes.
   * @param canDelegate - Whether the consumer may issue narrower child grants.
   */
  public async issue(
    scope: LeaseContractScope,
    consumerId: string,
    statements: readonly Statement[],
    canDelegate = false,
  ): Promise<void> {
    await this.execute(
      HitchletTicket.offer(`acquire:${scope.ticketId}`, scope, consumerId, {
        canDelegate,
      }),
      statements,
    );
  }

  /**
   * Signs the child in the parent's ledger while atomically committing its operational Ticket.
   * @param scope - Proposed envelope for the child's independent environment.
   * @param consumerId - Recipient who will actually hold and use the child.
   * @param grant - Authenticated issuer, parent and durable request identity.
   * @param statements - The normal operational application transaction.
   * @param canDelegate - Whether the child may grant narrower descendants.
   */
  public async issueChild(
    scope: LeaseContractScope,
    consumerId: string,
    grant: TicketDelegationIntent,
    statements: readonly Statement[],
    canDelegate: boolean,
  ): Promise<void> {
    const parent: HitchletLeaseContract | undefined = await this.read(
      grant.parentTicketId,
    );
    if (!parent) throw new ApplicationError("not_found");
    const facts: ParentAuthority | undefined =
      await this.storage.get<ParentAuthority>(
        `SELECT COALESCE(r.root_ticket_id,t.id) AS root_ticket_id,t.version AS provenance_version,
              min(l.expires_at_ms,COALESCE(${delegatedAuthorityUntilSql("t.id")},l.expires_at_ms)) AS expires_at_ms
         FROM tickets t JOIN leases l ON l.ticket_id=t.id
         LEFT JOIN hitchlet_ticket_relations r ON r.ticket_id=t.id
         JOIN consumers issuer ON issuer.id=t.consumer_id
        WHERE t.id=? AND t.consumer_id=? AND issuer.status='active' AND issuer.role<>'viewer'
          AND t.phase='ready' AND l.state='active' AND l.claimed_at_ms IS NOT NULL`,
        [grant.parentTicketId, grant.issuerId],
      );
    if (!facts || Number(facts.expires_at_ms) <= this.now())
      throw new ApplicationError("conflict");
    const authorityUntilMs: number = Number(facts.expires_at_ms);
    const registered: Statement = {
      kind: "run",
      sql: `INSERT INTO hitchlet_ticket_relations(ticket_id,root_ticket_id,parent_ticket_id,issuer_consumer_id,authority_until_ms,request_key,request_hash)
         SELECT child.id,COALESCE(r.root_ticket_id,t.id),t.id,t.consumer_id,?, ?,?
           FROM tickets t
           JOIN leases l ON l.ticket_id=t.id
           JOIN consumers issuer ON issuer.id=t.consumer_id
           JOIN tickets child ON child.id=?
           JOIN consumers recipient ON recipient.id=child.consumer_id
           LEFT JOIN hitchlet_ticket_relations r ON r.ticket_id=t.id
          WHERE t.id=? AND t.consumer_id=? AND t.version=? AND t.phase='ready'
            AND COALESCE(r.root_ticket_id,t.id)=?
            AND issuer.status='active' AND issuer.role<>'viewer'
            AND recipient.status='active' AND recipient.role<>'viewer' AND recipient.id<>issuer.id
            AND child.image_version_id=t.image_version_id
            AND child.network_profile_revision_id=t.network_profile_revision_id
            AND l.state='active' AND l.claimed_at_ms IS NOT NULL AND l.expires_at_ms>=?
            AND COALESCE(${delegatedAuthorityUntilSql("t.id")},l.expires_at_ms)>=?
            AND max(?,${sqliteCurrentTimeMs})<?`,
      params: [
        authorityUntilMs,
        grant.requestKey,
        grant.requestHash,
        scope.ticketId,
        grant.parentTicketId,
        grant.issuerId,
        facts.provenance_version,
        facts.root_ticket_id,
        authorityUntilMs,
        authorityUntilMs,
        this.now(),
        authorityUntilMs,
      ],
      expectChanges: 1,
    };
    try {
      const command = new HitchletTicket(parent).offerChild(
        `acquire:${scope.ticketId}`,
        scope,
        grant.issuerId,
        consumerId,
        { expiresAt: authorityUntilMs, canDelegate },
      );
      await this.execute(
        command,
        [...statements, registered],
        facts.root_ticket_id,
      );
    } catch (error: unknown) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        throw new ApplicationError("conflict");
      if (
        error instanceof TicketError &&
        (error.code === TicketErrorCode.ScopeExceeded ||
          error.code === TicketErrorCode.Forbidden ||
          error.code === TicketErrorCode.Expired ||
          error.code === TicketErrorCode.InvalidState)
      )
        throw new ApplicationError("conflict");
      throw error;
    }
  }

  /**
   * Locates the stable Foundation storage identity for an operational Ticket.
   * @param ticketId - Root or child Ticket.
   * @returns The root ledger identity.
   */
  private async rootOf(ticketId: string): Promise<string> {
    const relation = await this.storage.get<{ root_ticket_id: string }>(
      "SELECT root_ticket_id FROM hitchlet_ticket_relations WHERE ticket_id=?",
      [ticketId],
    );
    return relation?.root_ticket_id ?? ticketId;
  }

  /**
   * Records fulfillment with the original allocation, claim, and provision intent.
   * @param reference - Evidence frozen by the reservation.
   * @param expectedTicketVersion - Queued Ticket version seen by the scheduler.
   * @param statements - Original physical reservation writes.
   */
  public async begin(
    reference: LeaseContractEvidence,
    expectedTicketVersion: number,
    statements: readonly Statement[],
  ): Promise<void> {
    const snapshot = await this.read(reference.ticketId);
    if (snapshot === undefined) {
      await this.storage.batchTransaction(statements);
      return;
    }
    const ticket = new HitchletTicket(snapshot);
    try {
      await this.execute(
        ticket.beginFulfillment(
          `provision:${reference.operationId}`,
          leaseContractExecutionParty,
          reference,
        ),
        statements,
      );
    } catch (error: unknown) {
      if (
        error instanceof TicketError &&
        error.code === TicketErrorCode.Expired
      )
        throw new StorageError(
          "STORAGE_CAS_FAILED",
          "Delegated Ticket authority expired before reservation",
        );
      if (
        error instanceof TicketError &&
        error.code === TicketErrorCode.InvalidState
      ) {
        const queued = await this.storage.get<Readonly<Record<"id", string>>>(
          "SELECT id FROM tickets WHERE id = ? AND version = ? AND phase = 'queued'",
          [reference.ticketId, expectedTicketVersion],
        );
        if (queued === undefined) {
          throw new StorageError(
            "STORAGE_CAS_FAILED",
            "Queued reservation candidate changed before fulfillment",
          );
        }
      }
      throw error;
    }
  }

  /**
   * Accepts the contract in the winning first-use transaction.
   * @param ticketId - Ticket being claimed.
   * @param consumerId - Authenticated owner confirming first use.
   * @param renewalId - Original proposal supplying stable command identity.
   * @param statements - SQLite writes for the confirmed Lease and receipt.
   * @throws {StorageError} A stored Ticket no longer awaits its first acceptance.
   */
  public async acceptFirstUse(
    ticketId: string,
    consumerId: string,
    renewalId: string,
    statements: readonly Statement[],
  ): Promise<void> {
    const snapshot: HitchletLeaseContract | undefined =
      await this.read(ticketId);
    if (snapshot === undefined) {
      // Older deployments can still have a physical Ticket without a Foundation contract.
      await this.storage.batchTransaction(statements);
      return;
    }
    const ticket: HitchletTicket = new HitchletTicket(snapshot);
    const acceptance:
      | TicketCommand<LeaseContractScope, LeaseContractEvidence>
      | undefined = ticket.accept(`claim:${renewalId}`, consumerId);
    if (acceptance === undefined) {
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Foundation Ticket no longer awaits acceptance",
      );
    }
    try {
      await this.execute(acceptance, statements);
    } catch (error: unknown) {
      if (
        error instanceof TicketError &&
        error.code === TicketErrorCode.Expired
      )
        throw new StorageError(
          "STORAGE_CAS_FAILED",
          "Delegated Ticket authority expired before first use",
        );
      throw error;
    }
  }

  /**
   * Executes a Ticket command using the Foundation ledger and original write fence.
   * @param command - Stable command prepared from the original Ticket revision.
   * @param companion - SQLite writes to commit with the contract, when applicable.
   * @param rootId - Known ledger before the child's own index is committed.
   * @returns The original durable command receipt.
   */
  public async execute(
    command: TicketCommand<LeaseContractScope, LeaseContractEvidence>,
    companion?: readonly Statement[],
    rootId?: string,
  ): Promise<TicketReceipt> {
    const store: FoundationTicketStore<
      LeaseContractScope,
      LeaseContractEvidence
    > = new FoundationTicketStore(
      this.storage,
      rootId ?? (await this.rootOf(command.ticketId)),
      companion === undefined ? undefined : companionStatements,
    );
    const manager: TicketManager<LeaseContractScope, LeaseContractEvidence> =
      new TicketManager(store, leaseContractPolicy, this.now);
    try {
      return await manager.execute(command);
    } catch (error: unknown) {
      if (
        error instanceof TicketError &&
        error.code === TicketErrorCode.CommitUnknown &&
        error.cause instanceof Error &&
        error.cause.name === "StorageError" &&
        "code" in error.cause &&
        typeof error.cause.code === "string"
      ) {
        throw new StorageError(error.cause.code, error.cause.message);
      }
      if (
        companion !== undefined &&
        error instanceof TicketError &&
        error.code === TicketErrorCode.RevisionConflict
      ) {
        throw new StorageError(
          "STORAGE_CAS_FAILED",
          "Foundation contract changed with the physical operation",
        );
      }
      throw error;
    } finally {
      manager.dispose();
    }

    /**
     * Supplies the original SQL statements to the same SQLite commit.
     * @returns Companion statements frozen by the caller.
     */
    function companionStatements(): readonly Statement[] {
      return companion ?? [];
    }
  }
}
