import { issueLeaseAccessGrant, LeaseAccessIssueError } from "@hitchlet/access";
import type { Storage } from "../../persistence/index.js";
import { readLeaseAccessContext } from "../storage/lease-access-reader.js";
import { toLeaseAccessFacts } from "../storage/lease-access-facts.js";
import { SQLiteIdempotencyStore } from "@hitchlet/sqlite/tickets";
import { conflict, notFound } from "../../common/application-error.js";
import type { LocalSecretStore } from "../../identity/secrets/secret-store.js";
import type { ReadRow } from "@hitchlet/sqlite/read-projection";

/** Backend adapter for lease access issuance; domain decisions live in @hitchlet/access. */
export class AccessService {
  private readonly idempotency: SQLiteIdempotencyStore;
  constructor(
    private readonly storage: Storage,
    private readonly now = Date.now,
    private readonly secrets?: LocalSecretStore,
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
          readLeaseAccessContext: async (
            requestedTicketId,
            requestedConsumerId,
          ) => {
            const row: ReadRow | undefined = await readLeaseAccessContext(
              this.storage,
              requestedTicketId,
              requestedConsumerId,
            );
            if (!row) return undefined;
            return {
              leaseId: String(row.lease_id),
              leaseVersion: Number(row.lease_version),
              executionMode:
                typeof row.execution_mode === "string"
                  ? row.execution_mode
                  : null,
              requestJson:
                typeof row.request_json === "string" ? row.request_json : null,
              actualResourcesJson:
                typeof row.actual_resources_json === "string"
                  ? row.actual_resources_json
                  : null,
              accessSecretRef:
                typeof row.access_secret_ref === "string"
                  ? row.access_secret_ref
                  : null,
              facts: toLeaseAccessFacts(row),
            };
          },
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
