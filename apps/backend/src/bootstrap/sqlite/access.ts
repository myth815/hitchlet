import type { Storage } from "@hitchlet/sqlite";
import { SQLiteLeaseAccessIssuanceStore } from "@hitchlet/sqlite/access";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import {
  AccessService,
  type AccessSecretReader,
} from "../access/ssh-access.js";

/** Binds access issuance to the original credential and lease facts. */
export function createLeaseAccess(
  storage: Storage,
  leases: LeaseAccessReadPort,
  now: () => number = Date.now,
  secrets?: AccessSecretReader,
): AccessService {
  return new AccessService({
    idempotency: new SQLiteLeaseAccessIssuanceStore(storage),
    leases,
    now,
    ...(secrets ? { secrets } : {}),
  });
}
