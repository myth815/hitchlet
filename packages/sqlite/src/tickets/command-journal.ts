import type {
  TicketCommandJournal,
  TicketCommandJournalEntry,
  FinishTicketCommand,
  ReserveTicketCommand,
  ReservedTicketCommand,
} from "@hitchlet/ticket-lifecycle/commands";
import type { Storage } from "../index.js";
import { SQLiteIdempotencyStore } from "../idempotency-store.js";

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
    const row = await this.receipts.get(consumerId, scope, key);
    return row === undefined ? undefined : toEntry(row);
  }

  public async reserve(
    input: ReserveTicketCommand,
  ): Promise<ReservedTicketCommand> {
    const { created, row } = await this.receipts.reserve(input);
    return { created, entry: toEntry(row) };
  }

  public async finish(input: FinishTicketCommand): Promise<void> {
    await this.receipts.finish({
      ...input,
      status: input.released ? 200 : 202,
    });
  }
}

function toEntry(
  row: Record<string, string | number | bigint | null>,
): TicketCommandJournalEntry {
  return {
    requestHash: String(row.request_hash),
    ticketId: typeof row.ticket_id === "string" ? row.ticket_id : null,
    completed: row.safe_response_json !== null,
  };
}
