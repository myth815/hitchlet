import { issueLeaseAccessGrant, LeaseAccessIssueError } from "@hitchlet/access";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { LeaseTiming } from "@hitchlet/leases";
import type { Storage } from "../../persistence/index.js";
import { SQLiteIdempotencyStore } from "@hitchlet/sqlite/tickets";
import { conflict, notFound } from "../../common/application-error.js";
import type { LocalSecretStore } from "../../identity/secrets/secret-store.js";

/** Backend adapter for lease access issuance; domain decisions live in @hitchlet/access. */
export class AccessService {
  private readonly idempotency: SQLiteIdempotencyStore;
  constructor(
    storage: Storage,
    private readonly leases: LeaseAccessReadPort,
    private readonly now = Date.now,
    private readonly secrets?: LocalSecretStore,
    private readonly usage: LeaseUsagePort = new LeaseTiming(),
  ) {
    this.idempotency = new SQLiteIdempotencyStore(storage);
  }
  async get(
    consumerId: string,
    ticketId: string,
    key: string,
    generation: number,
  ) {
    try {
      return await issueLeaseAccessGrant(
        {
          usage: this.usage,
          idempotency: {
            reserve: async (input) => {
              const reservation = await this.idempotency.reserve(input);
              return {
                requestHash:
                  typeof reservation.row.request_hash === "string"
                    ? reservation.row.request_hash
                    : "",
              };
            },
            finish: async (input) => {
              await this.idempotency.finish(input);
            },
          },
          readLeaseAccessContext: this.leases.readLeaseAccessContext.bind(
            this.leases,
          ),
          ...(this.secrets
            ? { readPrivateKey: (ref: string) => this.secrets!.get(ref) }
            : {}),
        },
        { consumerId, ticketId, key, generation, now: this.now },
      );
    } catch (error) {
      if (!(error instanceof LeaseAccessIssueError)) throw error;
      if (error.code === "not_found") throw notFound();
      throw conflict(error.code);
    }
  }
}
