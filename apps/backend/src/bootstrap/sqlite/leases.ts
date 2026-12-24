import { randomUUID } from "node:crypto";
import type { LeaseService } from "@hitchlet/leases";
import { SQLiteRenewalStore } from "@hitchlet/sqlite/tickets";
import type { Storage } from "@hitchlet/sqlite";
import { composeLeaseService } from "../../workflows/return-environment/first-use.js";

export type { LeaseService } from "@hitchlet/leases";

/**
 * Binds the lease use case to the selected ledger.
 * @param storage - Controller storage for the shared transaction.
 * @param now - Clock for the lease service and contract adapter.
 * @param id - Generator of original proposal and operation identities.
 * @returns The assembled lease use case.
 */
export function createLeaseService(
  storage: Storage,
  now: () => number = Date.now,
  id: () => string = randomUUID,
): LeaseService {
  return composeLeaseService(new SQLiteRenewalStore(storage, now), now, id);
}
