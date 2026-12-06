import { TicketDeadlineService } from "@hitchlet/ticket-lifecycle";
import type { TicketLifecycleEvents } from "../events/ticket-lifecycle-events.js";
import { StorageError, type Storage } from "../../persistence/index.js";
import { SQLiteTicketDeadlineStore } from "../storage/ticket-deadline-store.js";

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
      (error: unknown): boolean =>
        error instanceof StorageError && error.code === "STORAGE_CAS_FAILED",
    );
  }
}
