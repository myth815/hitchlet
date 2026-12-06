import { HostAgents as InventoryHostAgents } from "@hitchlet/inventory";
import type { Storage } from "../../persistence/index.js";
import { AuthFailure } from "../../common/application-error.js";
import { HostAgentStore } from "../storage/host-agent-store.js";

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
