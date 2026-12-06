import { randomUUID } from "node:crypto";
import { LeaseService } from "@hitchlet/ticket-lifecycle/renewals";
import { SQLiteRenewalStore } from "@hitchlet/sqlite/tickets";
import type { Storage } from "../../persistence/index.js";
import { FoundationLeaseContracts } from "../contract/foundation-lease-contracts.js";

export type { LeaseService } from "@hitchlet/ticket-lifecycle/renewals";

/**
 * Connects lease decisions to SQLite and first-use Foundation acceptance.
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
  const contracts = new FoundationLeaseContracts(storage, now);
  return new LeaseService(new SQLiteRenewalStore(storage, contracts.accept.bind(contracts)), now, id);
}
