import {
  TicketError,
  TicketErrorCode,
  TicketManager,
  type TicketCommand,
  type TicketReceipt,
} from "@differentiableai/foundation/tickets";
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
    const store: FoundationTicketStore<
      LeaseContractScope,
      LeaseContractEvidence
    > = new FoundationTicketStore(this.storage, ticketId);
    const ledger: Awaited<ReturnType<typeof store.load>> = await store.load();
    const root: HitchletLeaseContract | undefined = ledger.tickets[0];
    if (
      root !== undefined &&
      (root.id !== ticketId || root.parentId !== null)
    ) {
      throw new Error(
        "Stored Foundation ledger does not contain its Ticket as root",
      );
    }
    return root;
  }

  /**
   * Issues a Foundation contract with the queued Ticket and its application receipt.
   * @param scope - Frozen resource envelope.
   * @param consumerId - Party entitled to claim the resulting lease.
   * @param statements - Physical Ticket, idempotency, and grant writes.
   */
  public async issue(
    scope: LeaseContractScope,
    consumerId: string,
    statements: readonly Statement[],
  ): Promise<void> {
    await this.execute(
      HitchletTicket.offer(`acquire:${scope.ticketId}`, scope, consumerId),
      statements,
    );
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
    await this.execute(acceptance, statements);
  }

  /**
   * Executes a Ticket command using the Foundation ledger and original write fence.
   * @param command - Stable command prepared from the original Ticket revision.
   * @param companion - SQLite writes to commit with the contract, when applicable.
   * @returns The original durable command receipt.
   */
  public async execute(
    command: TicketCommand<LeaseContractScope, LeaseContractEvidence>,
    companion?: readonly Statement[],
  ): Promise<TicketReceipt> {
    const store: FoundationTicketStore<
      LeaseContractScope,
      LeaseContractEvidence
    > = new FoundationTicketStore(
      this.storage,
      command.ticketId,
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
