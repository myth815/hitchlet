import type {
  TicketCommandJournal,
  TicketCommandJournalEntry,
  FinishTicketCommand,
  ReserveTicketCommand,
  ReservedTicketCommand,
} from "@hitchlet/tickets/commands";
import type { Storage } from "../index.js";
import {
  SQLiteIdempotencyStore,
  type IdempotencyRecord,
} from "../idempotency-store.js";

export class SQLiteTicketCommandJournal implements TicketCommandJournal {
  private readonly receipts: SQLiteIdempotencyStore;

  public constructor(storage: Storage) {
    this.receipts = new SQLiteIdempotencyStore(storage);
  }

  public async get(
    consumerId: string,
    scope: string,
    key: string,
  ): Promise<TicketCommandJournalEntry | undefined> {
    const record = await this.receipts.get(consumerId, scope, key);
    return record === undefined ? undefined : toEntry(record);
  }

  public async reserve(
    input: ReserveTicketCommand,
  ): Promise<ReservedTicketCommand> {
    const { created, record } = await this.receipts.reserve(input);
    return { created, entry: toEntry(record) };
  }

  public async finish(input: FinishTicketCommand): Promise<void> {
    await this.receipts.finish({
      ...input,
      status: input.released ? 200 : 202,
    });
  }
}

function toEntry(record: IdempotencyRecord): TicketCommandJournalEntry {
  return {
    requestHash: record.requestHash,
    ticketId: record.ticketId,
    completed: record.safeResponseJson !== null,
  };
}
