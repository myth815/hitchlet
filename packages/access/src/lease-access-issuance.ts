import {
  AcceptedAcquireRequestSchema,
  AccessGrantSchema,
} from "@hitchlet/contracts";
import type { LeaseAccessContext, LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { createHash } from "node:crypto";
import { effectiveLeaseAccessExpiry, isLeaseAccessible } from "./lease-access.js";

/** Idempotency record required by the domain policy. */
type IdempotencyReservation = Readonly<{
  /** Existing request hash recorded for the consumer key. */
  requestHash: string;
}>;

/** Endpoint identity supplied by the verified delivery and returned to the owner. */
type DeliveredAccessEndpoint = Pick<LeaseAccessGrant["access"], "host" | "port" | "username" | "hostKeyFingerprint">;

/** Safe completion and the facts that must still authorize the original grant. */
export interface LeaseAccessConfirmation
{
  /** Authenticated consumer whose original request is recorded. */
  readonly consumerId: string;
  /** Fixed owner-scoped receipt ledger. */
  readonly scope: "tickets.access";
  /** Client idempotency key. */
  readonly key: string;
  /** Canonical request hash. */
  readonly hash: string;
  /** Successful grant response status. */
  readonly status: 200;
  /** Original Ticket identity. */
  readonly ticketId: string;
  /** Lease identity authorized by the grant. */
  readonly leaseId: string;
  /** Same accepted Lease version from which the grant was built. */
  readonly leaseVersion: number;
  /** Generation asserted by the customer and bound to the original workload. */
  readonly generation: number;
  /** Execution mode observed before issuing access material. */
  readonly executionMode: string;
  /** Encrypted reference read before issuance, never the decrypted private key. */
  readonly accessSecretRef: string | null;
  /** Exact delivered endpoint, or null for the Simulator. */
  readonly endpoint: DeliveredAccessEndpoint | null;
  /** Latest possible validity of the grant, including any ancestor's authority. */
  readonly authorizedUntilMs: number;
  /** Time of the application's final decision, a lower bound for the write clock. */
  readonly confirmedAtMs: number;
}

/** Semantic idempotency operations needed by lease access issuance. */
export interface LeaseAccessIdempotency
{
  /**
   * Reserves the original owner-scoped command or returns its recorded hash.
   * @param input - Consumer, scope, key, request hash, ticket, and reserve time.
   * @returns The hash already bound to this idempotency key.
   */
  reserve(input: Readonly<{
    /** Authenticated consumer. */
    consumerId: string;
    /** Fixed access route scope. */
    scope: "tickets.access";
    /** Client idempotency key. */
    key: string;
    /** Canonical request hash. */
    hash: string;
    /** Original ticket identity. */
    ticketId: string;
    /** Reservation timestamp. */
    now: number;
  }>): Promise<IdempotencyReservation>;

  /**
   * Records success only if the same authorized Lease and delivery still hold when the receipt is written.
   * @param input - Original command and authorized facts, without key material.
   * @returns Whether the original command could be completed with the asserted grant.
   */
  confirm(input: LeaseAccessConfirmation): Promise<boolean>;
}

/** Persistence and secret-reading ports for the access-grant use case. */
export interface LeaseAccessIssuancePorts extends LeaseAccessReadPort
{
  /** Lease policy evaluates first use and expiry. */
  readonly usage: LeaseUsagePort;
  /** Owner-scoped command ledger. */
  readonly idempotency: LeaseAccessIdempotency;
  /**
   * Reads an encrypted private key by its existing secret reference.
   * @param secretRef - Existing local secret reference.
   * @returns Decrypted key material for the validated grant.
   */
  readonly readPrivateKey?: (secretRef: string) => Promise<string>;
  /**
   * Reads the allocation-scoped VNC password.
   * @param secretRef - Existing local secret reference.
   * @returns Decrypted password for the validated grant.
   */
  readonly readVncPassword?: (secretRef: string) => Promise<string>;
}

/** Inputs supplied by the authenticated access endpoint. */
export type LeaseAccessIssueInput = Readonly<{
  /** Authenticated owner identity. */
  consumerId: string;
  /** Ticket requested by the owner. */
  ticketId: string;
  /** Idempotency key from the owner command. */
  key: string;
  /** Requested lease generation. */
  generation: number;
  /**
   * Clock used for reservation and accessibility checks.
   * @returns Current timestamp in milliseconds.
   */
  now: () => number;
}>;

/** Stable access-use-case errors mapped by the HTTP adapter. */
export type LeaseAccessIssueErrorCode =
  | "idempotency_key_reused"
  | "execution_mode_unsupported"
  | "profile_grant_revoked"
  | "lease_not_accessible"
  | "access_not_applicable"
  | "access_material_unavailable"
  | "not_found";

/** A typed business rejection from lease access issuance. */
export class LeaseAccessIssueError extends Error
{
  /**
   * Creates a rejection with its stable application code.
   * @param code - Stable application-facing error identifier.
   */
  public constructor(public readonly code: LeaseAccessIssueErrorCode)
  {
    super(code);
    this.name = "LeaseAccessIssueError";
  }
}

/** Validated access grant returned by the use case. */
export type LeaseAccessGrant = ReturnType<typeof AccessGrantSchema.parse>;

/**
 * Issues an owner-scoped lease access grant through persistence and key ports.
 * @param ports - Lease, idempotency and optional private-key adapters.
 * @param input - Authenticated owner request and current clock.
 * @returns Contract-validated grant with simulator or private-key authentication.
 */
export async function issueLeaseAccessGrant(
  ports: LeaseAccessIssuancePorts,
  input: LeaseAccessIssueInput,
): Promise<LeaseAccessGrant>
{
  const consumerId: string = input.consumerId;
  const ticketId: string = input.ticketId;
  const key: string = input.key;
  const generation: number = input.generation;
  const now: () => number = input.now;
  const hash: string = createHash("sha256")
    .update(JSON.stringify({ ticketId, generation }))
    .digest("hex");
  const reservation: IdempotencyReservation = await ports.idempotency.reserve({
    consumerId,
    scope: "tickets.access",
    key,
    hash,
    ticketId,
    now: now(),
  });
  if (reservation.requestHash !== hash)
  {
    throw new LeaseAccessIssueError("idempotency_key_reused");
  }

  const context: LeaseAccessContext | undefined =
    await ports.readLeaseAccessContext(ticketId, consumerId);
  if (!context)
  {
    throw new LeaseAccessIssueError("not_found");
  }
  const executionMode: string | null = context.executionMode;
  if (
    executionMode !== "simulator" &&
    executionMode !== "docker" &&
    executionMode !== "tart" &&
    executionMode !== "hyperv"
  )
  {
    throw new LeaseAccessIssueError("execution_mode_unsupported");
  }
  const simulator: boolean = executionMode === "simulator";
  if (
    context.facts.networkRevoked === true ||
    context.facts.storageRevoked === true
  )
  {
    throw new LeaseAccessIssueError("profile_grant_revoked");
  }
  if (!isLeaseAccessible(context.facts, generation, now(), ports.usage))
  {
    throw new LeaseAccessIssueError("lease_not_accessible");
  }

  const expires: number = effectiveLeaseAccessExpiry(context.facts);
  const request: ReturnType<typeof AcceptedAcquireRequestSchema.parse> =
    AcceptedAcquireRequestSchema.parse(context.readAcceptedRequest());
  const protocol: typeof request.access.protocol = request.access.protocol;
  if (protocol === "none")
  {
    throw new LeaseAccessIssueError("access_not_applicable");
  }
  let access: Record<string, unknown>;
  let authentication: Record<string, unknown>;
  if (simulator)
  {
    access = {
      protocol,
      host: "simulator.invalid",
      port: protocol === "ssh" ? 22 : protocol === "vnc" ? 5900 : 3389,
      username: "simulator",
      hostKeyFingerprint: protocol === "ssh" ? "SIMULATOR_ONLY" : null,
      expiresAt: new Date(expires).toISOString(),
    };
    authentication = {
      kind: "ephemeral_password",
      password: "SIMULATOR_ONLY_NO_NETWORK_ENDPOINT",
    };
  }
  else
  {
    const reader: ((secretRef: string) => Promise<string>) | undefined =
      protocol === "vnc" ? ports.readVncPassword : ports.readPrivateKey;
    if (!reader || !context.accessSecretRef)
    {
      throw new LeaseAccessIssueError("access_material_unavailable");
    }
    const readyAccess: unknown = context.readDeliveryAccess();
    if (!readyAccess || typeof readyAccess !== "object")
    {
      throw new LeaseAccessIssueError("access_material_unavailable");
    }
    const endpoint: Record<string, unknown> = readyAccess as Record<
      string,
      unknown
    >;
    const secret: string = await reader(context.accessSecretRef);
    if (protocol === "vnc" && !/^[A-Za-z0-9_-]{8}$/.test(secret))
    {
      throw new LeaseAccessIssueError("access_material_unavailable");
    }
    access = {
      protocol,
      host: endpoint.host,
      port: endpoint.port,
      username: endpoint.username,
      hostKeyFingerprint: endpoint.hostKeyFingerprint,
      expiresAt: new Date(expires).toISOString(),
    };
    authentication = protocol === "vnc"
      ? { kind: "ephemeral_password", password: secret }
      : { kind: "ephemeral_private_key", privateKey: secret };
  }

  const grant: LeaseAccessGrant = AccessGrantSchema.parse({
    ticketId,
    leaseId: context.leaseId,
    leaseVersion: context.leaseVersion,
    generation,
    access,
    authentication,
  });
  const confirmedAtMs: number = now();
  if (!isLeaseAccessible(context.facts, generation, confirmedAtMs, ports.usage))
  {
    throw new LeaseAccessIssueError("lease_not_accessible");
  }

  const { host, port, username, hostKeyFingerprint }: DeliveredAccessEndpoint = grant.access;
  const confirmed: boolean = await ports.idempotency.confirm({
    consumerId,
    scope: "tickets.access",
    key,
    hash,
    status: 200,
    ticketId,
    leaseId: context.leaseId,
    leaseVersion: context.leaseVersion,
    generation,
    executionMode,
    accessSecretRef: context.accessSecretRef,
    endpoint: simulator ? null : { host, port, username, hostKeyFingerprint },
    authorizedUntilMs: expires,
    confirmedAtMs,
  });
  if (!confirmed)
  {
    throw new LeaseAccessIssueError("lease_not_accessible");
  }
  return grant;
}
