import type { Storage } from "../../persistence/index.js";
import { SQLiteRenewalStore } from "@hitchlet/sqlite/tickets";
import { ConsumerTicketLifecycle, type LeaseService } from "@hitchlet/leases";

/**
 * Connects automatic lease handling to durable candidates.
 * @param storage - Active controller database.
 * @param leases - Configured renewal use case.
 * @param now - Clock shared by the lease lane.
 * @returns The automatic lease reconciler.
 */
export function createConsumerTicketLifecycle(
  storage: Storage,
  leases: LeaseService,
  now: () => number = Date.now,
): ConsumerTicketLifecycle {
  return new ConsumerTicketLifecycle(
    new SQLiteRenewalStore(storage),
    leases,
    now,
  );
}

export type { ConsumerTicketLifecycle } from "@hitchlet/leases";
