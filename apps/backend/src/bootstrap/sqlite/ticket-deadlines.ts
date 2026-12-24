import { TicketDeadlineService } from "@hitchlet/tickets";
import { SQLiteTicketDeadlineStore } from "@hitchlet/sqlite/tickets";
import type { TicketLifecycleEvents } from "@hitchlet/tickets";
import { StorageError, type Storage } from "@hitchlet/sqlite";

/** Classifies a lost conditional deadline write for the current adapter. */
export function isDeadlineConflict(error: unknown): boolean {
  return error instanceof StorageError && error.code === "STORAGE_CAS_FAILED";
}

/** Connects portable Ticket deadline rules to the backend's atomic SQLite operations. */
export class TicketDeadlines extends TicketDeadlineService {
  /**
   * Binds deadline handling to the controller's durable Ticket records.
   * @param storage - Controller ledger used by atomic deadline operations.
   * @param now - Controller clock returning Unix milliseconds.
   * @param id - Identifier generator for the original cleanup intent.
   * @param events - Optional notifier for the cleanup lane.
   */
  public constructor(
    storage: Storage,
    now: () => number,
    id: () => string,
    events: TicketLifecycleEvents | undefined,
  ) {
    super(
      new SQLiteTicketDeadlineStore(storage),
      now,
      id,
      events,
      isDeadlineConflict,
    );
  }
}
