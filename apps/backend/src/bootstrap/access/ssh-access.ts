import { issueLeaseAccessGrant, LeaseAccessIssueError } from "@hitchlet/access";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { LeaseTiming } from "@hitchlet/leases";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteLeaseAccessIssuanceStore } from "@hitchlet/sqlite/access";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { LocalSecretStore } from "../local-secret-store.js";

/** Backend adapter for lease access issuance; domain decisions live in @hitchlet/access. */
export class AccessService {
  private readonly idempotency: SQLiteLeaseAccessIssuanceStore;
  constructor(
    storage: Storage,
    private readonly leases: LeaseAccessReadPort,
    private readonly now = Date.now,
    private readonly secrets?: Pick<LocalSecretStore, "get">,
    private readonly usage: LeaseUsagePort = new LeaseTiming(),
  ) {
    this.idempotency = new SQLiteLeaseAccessIssuanceStore(storage);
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
          idempotency: this.idempotency,
          readLeaseAccessContext: this.leases.readLeaseAccessContext.bind(
            this.leases,
          ),
          ...(this.secrets
            ? {
                readPrivateKey: (ref: string) => this.secrets!.get(ref),
                readVncPassword: (ref: string) => this.secrets!.get(ref),
              }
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
