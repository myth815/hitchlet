import { HostAgents as InventoryHostAgents } from "@hitchlet/inventory";
import type { Storage } from "@hitchlet/sqlite";
import { AuthFailure } from "@hitchlet/contracts/application-errors";
import { HostAgentStore } from "@hitchlet/sqlite/inventory";

/** Backend assembly of the portable Host Agent service and its SQLite adapter. */
export class HostAgents extends InventoryHostAgents {
  public constructor(db: Storage, now = Date.now) {
    super(
      new HostAgentStore(db),
      now,
      () => new AuthFailure("unauthenticated"),
    );
  }
}
