import {
  vmAllocationIdentitySchema,
  type VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import type {
  ConsoleLeaseReadPort,
  LeaseAccessContext,
} from "@hitchlet/contracts/lease-access";
import type { Storage } from "./index.js";
import { integer, isRecord, type ReadRow } from "./read-projection.js";

/** Reads the owner-scoped Lease and native console target from SQLite. */
export class SQLiteLeaseAccessReadStore implements ConsoleLeaseReadPort {
  /**
   * Uses the active Controller's read connection.
   * @param storage - SQLite query connection.
   */
  public constructor(private readonly storage: Pick<Storage, "get" | "all">) {}

  /**
   * Projects the current Lease and grant revocations for its authenticated owner.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Authenticated owner.
   * @returns The matching Lease access context, when available.
   */
  public async readLeaseAccessContext(
    ticketId: string,
    consumerId: string,
  ): Promise<LeaseAccessContext | undefined> {
    const row: ReadRow | undefined = await this.storage.get<ReadRow>(
      `SELECT t.phase,t.request_json,l.id AS lease_id,l.generation,l.version AS lease_version,l.state AS lease_state,l.claimed_at_ms,l.expires_at_ms,
    a.desired_state,a.observed_state,a.ownership_json,a.actual_resources_json,a.access_secret_ref,
    (SELECT json_extract(o.intent_json,'$.executionMode') FROM operations o WHERE o.allocation_id=a.id AND o.kind='allocation.provision' ORDER BY o.created_at_ms DESC LIMIT 1) AS execution_mode,
    EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AS network_revoked,
    EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id) AS storage_revoked
    FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
    WHERE t.id=? AND t.consumer_id=?`,
      [ticketId, consumerId],
    );
    if (row === undefined) return undefined;
    return {
      leaseId: String(row.lease_id),
      leaseVersion: Number(row.lease_version),
      executionMode:
        typeof row.execution_mode === "string" ? row.execution_mode : null,
      accessSecretRef:
        typeof row.access_secret_ref === "string"
          ? row.access_secret_ref
          : null,
      facts: {
        phase: String(row.phase),
        leaseState: String(row.lease_state),
        desiredState: String(row.desired_state),
        observedState: String(row.observed_state),
        claimedAtMs: integer(row.claimed_at_ms),
        generation: integer(row.generation),
        expiresAtMs: integer(row.expires_at_ms),
        networkRevoked: revocationFlag(row.network_revoked),
        storageRevoked: revocationFlag(row.storage_revoked),
      },
      readAcceptedRequest: readAcceptedRequest.bind(
        undefined,
        row.request_json,
      ),
      readDeliveryAccess: readDeliveryAccess.bind(
        undefined,
        row.actual_resources_json,
      ),
    };
  }

  /**
   * Reads the unique owned VM still present in the current allocation generation.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Authenticated owner.
   * @returns The native identity when exactly one owned VM matches.
   */
  public async readConsoleIdentity(
    ticketId: string,
    consumerId: string,
  ): Promise<VmAllocationIdentity | undefined> {
    const resources: { ownership_json: string }[] = await this.storage.all<{
      ownership_json: string;
    }>(
      `SELECT r.ownership_json FROM managed_resources r JOIN allocations a ON a.id=r.allocation_id
       JOIN leases l ON l.allocation_id=a.id JOIN tickets t ON t.id=l.ticket_id
       WHERE t.id=? AND t.consumer_id=? AND r.kind='vm' AND r.ownership='owned' AND r.observed_state='present'
       AND r.generation=l.generation AND r.generation=a.generation AND a.desired_state='present'`,
      [ticketId, consumerId],
    );
    if (resources.length !== 1) return undefined;
    const owner: Record<string, unknown> = JSON.parse(
      resources[0]!.ownership_json,
    ) as Record<string, unknown>;
    return vmAllocationIdentitySchema.parse(
      Object.fromEntries(
        Object.keys(vmAllocationIdentitySchema.shape).map((key) => [
          key,
          owner[key],
        ]),
      ),
    );
  }
}

/**
 * Decodes the captured accepted request on demand.
 * @param value - Captured request column.
 * @returns The frozen request for access validation.
 * @throws The stored request is unavailable or malformed.
 */
function readAcceptedRequest(value: ReadRow[string] | undefined): unknown {
  if (typeof value !== "string") throw new Error("Ticket contract unavailable");
  return JSON.parse(value) as unknown;
}

/**
 * Reads endpoint details from the captured delivery receipt on demand.
 * @param value - Captured delivery column.
 * @returns The recorded endpoint details, if present.
 * @throws The stored delivery document is malformed.
 */
function readDeliveryAccess(value: ReadRow[string] | undefined): unknown {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const delivery: unknown = JSON.parse(value) as unknown;
  const receipt: unknown = isRecord(delivery) ? delivery.receipt : undefined;
  return isRecord(receipt) ? receipt.access : undefined;
}

/**
 * Decodes a SQLite EXISTS result without granting access for a missing value.
 * @param value - Projected revocation flag.
 * @returns The revocation fact, or null for an invalid projection.
 */
function revocationFlag(value: unknown): boolean | null {
  const flag: number | null = integer(value);
  return flag === 0 ? false : flag === 1 ? true : null;
}
