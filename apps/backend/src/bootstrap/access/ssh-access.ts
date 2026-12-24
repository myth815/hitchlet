import {
  issueLeaseAccessGrant,
  LeaseAccessIssueError,
  type LeaseAccessIdempotency,
} from "@hitchlet/access";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { LeaseTiming } from "@hitchlet/leases";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";

/** Narrow secret reader used to include access material in an issued grant. */
export interface AccessSecretReader {
  get(ref: string): Promise<string>;
}

/** Explicit dependencies for the backend lease access issuance adapter. */
export interface AccessServiceDependencies {
  /** Durable owner-scoped access command idempotency. */
  readonly idempotency: LeaseAccessIdempotency;
  /** Owner-scoped Lease facts shared with access issuance. */
  readonly leases: LeaseAccessReadPort;
  /** Controller clock in Unix milliseconds. */
  readonly now?: () => number;
  /** Encrypted access material reader, when credentials are required. */
  readonly secrets?: AccessSecretReader;
  /** Lease usage policy; defaults to the shared Lease timing. */
  readonly usage?: LeaseUsagePort;
}

/** Backend adapter for lease access issuance; domain decisions live in @hitchlet/access. */
export class AccessService {
  private readonly now: () => number;
  private readonly usage: LeaseUsagePort;

  /**
   * Connects lease access issuance to durable command and Lease ports.
   * @param dependencies - Idempotency, Lease facts, clock, secret and usage ports.
   */
  constructor(private readonly dependencies: AccessServiceDependencies) {
    this.now = dependencies.now ?? Date.now;
    this.usage = dependencies.usage ?? new LeaseTiming();
  }

  /**
   * Issues or replays the owner-scoped access grant for one Ticket generation.
   * @param consumerId - Authenticated owner identity.
   * @param ticketId - Ticket requested by the owner.
   * @param key - Idempotency key from the owner command.
   * @param generation - Requested lease generation.
   * @returns Contract-validated access grant.
   */
  async get(
    consumerId: string,
    ticketId: string,
    key: string,
    generation: number,
  ) {
    const { idempotency, leases, secrets } = this.dependencies;
    try {
      return await issueLeaseAccessGrant(
        {
          usage: this.usage,
          idempotency,
          readLeaseAccessContext: leases.readLeaseAccessContext.bind(leases),
          ...(secrets
            ? {
                readPrivateKey: (ref: string) => secrets.get(ref),
                readVncPassword: (ref: string) => secrets.get(ref),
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
