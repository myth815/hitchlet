import {
  AcceptedAcquireRequestSchema,
  AccessGrantSchema,
} from "@hitchlet/contracts";
import { createHash } from "node:crypto";
import { isLeaseAccessible, type LeaseAccessFacts } from "./lease-access.js";

/** Idempotency record required by the domain policy. */
type IdempotencyReservation = Readonly<{
  /** Existing request hash recorded for the consumer key. */
  requestHash: string;
}>;

/** Database-neutral lease information required to issue an access grant. */
export type LeaseAccessContext = Readonly<{
  /** Current lease identity. */
  leaseId: string;
  /** Current lease version. */
  leaseVersion: number;
  /** Execution backend selected for this lease. */
  executionMode: string | null;
  /** Frozen accepted acquire request JSON. */
  requestJson: string | null;
  /** Persisted provider receipt JSON, when present. */
  actualResourcesJson: string | null;
  /** Encrypted access-key reference, when present. */
  accessSecretRef: string | null;
  /** Current facts used by the shared accessibility rule. */
  facts: LeaseAccessFacts;
}>;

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
   * Marks the original command complete after the access grant is built.
   * @param input - Original command identity and safe completion status.
   */
  finish(input: Readonly<{
    /** Authenticated consumer. */
    consumerId: string;
    /** Fixed access route scope. */
    scope: "tickets.access";
    /** Client idempotency key. */
    key: string;
    /** Canonical request hash. */
    hash: string;
    /** Successful grant response status. */
    status: 200;
    /** Original ticket identity. */
    ticketId: string;
  }>): Promise<void>;
}

/** Persistence and secret-reading ports for the access-grant use case. */
export interface LeaseAccessIssuancePorts
{
  /** Owner-scoped command ledger. */
  readonly idempotency: LeaseAccessIdempotency;
  /**
   * Reads the ticket and active lease scoped to its authenticated consumer.
   * @param ticketId - Ticket identity requested by the owner.
   * @param consumerId - Authenticated owner identity.
   * @returns The current lease context or undefined when it does not belong to the owner.
   */
  readLeaseAccessContext(
    ticketId: string,
    consumerId: string,
  ): Promise<LeaseAccessContext | undefined>;
  /**
   * Reads an encrypted private key by its existing secret reference.
   * @param secretRef - Existing local secret reference.
   * @returns Decrypted key material for the validated grant.
   */
  readonly readPrivateKey?: (secretRef: string) => Promise<string>;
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
  const simulator: boolean = context.executionMode === "simulator";
  if (
    !simulator &&
    context.executionMode !== "portainer" &&
    context.executionMode !== "tart" &&
    context.executionMode !== "hyperv"
  )
  {
    throw new LeaseAccessIssueError("execution_mode_unsupported");
  }
  if (
    context.facts.networkRevoked === true ||
    context.facts.storageRevoked === true
  )
  {
    throw new LeaseAccessIssueError("profile_grant_revoked");
  }
  if (!isLeaseAccessible(context.facts, generation, now()))
  {
    throw new LeaseAccessIssueError("lease_not_accessible");
  }

  const expires: number = context.facts.expiresAtMs;
  const request: ReturnType<typeof AcceptedAcquireRequestSchema.parse> =
    AcceptedAcquireRequestSchema.parse(parseJson(context.requestJson));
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
      port: protocol === "ssh" ? 22 : 3389,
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
    if (
      !ports.readPrivateKey ||
      !context.accessSecretRef ||
      !context.actualResourcesJson
    )
    {
      throw new LeaseAccessIssueError("access_material_unavailable");
    }
    const actual: unknown = parseJson(context.actualResourcesJson);
    const actualRecord: Record<string, unknown> | undefined =
      typeof actual === "object" && actual !== null && !Array.isArray(actual)
        ? actual as Record<string, unknown>
        : undefined;
    const evidence: unknown = actualRecord?.receipt;
    const evidenceRecord: Record<string, unknown> | undefined =
      typeof evidence === "object" && evidence !== null && !Array.isArray(evidence)
        ? evidence as Record<string, unknown>
        : undefined;
    const readyAccess: unknown = evidenceRecord?.access;
    if (!readyAccess || typeof readyAccess !== "object")
    {
      throw new LeaseAccessIssueError("access_material_unavailable");
    }
    const endpoint: Record<string, unknown> = readyAccess as Record<
      string,
      unknown
    >;
    const privateKey: string = await ports.readPrivateKey(
      context.accessSecretRef,
    );
    access = {
      protocol,
      host: endpoint.host,
      port: endpoint.port,
      username: endpoint.username,
      hostKeyFingerprint: endpoint.hostKeyFingerprint,
      expiresAt: new Date(expires).toISOString(),
    };
    authentication = { kind: "ephemeral_private_key", privateKey };
  }

  const grant: LeaseAccessGrant = AccessGrantSchema.parse({
    ticketId,
    leaseId: context.leaseId,
    leaseVersion: context.leaseVersion,
    generation,
    access,
    authentication,
  });
  await ports.idempotency.finish({
    consumerId,
    scope: "tickets.access",
    key,
    hash,
    status: 200,
    ticketId,
  });
  return grant;
}

/**
 * Parses a persisted JSON contract without exposing storage row details.
 * @param value - Persisted JSON string.
 * @returns Parsed JSON value.
 */
function parseJson(value: unknown): unknown
{
  if (typeof value !== "string")
  {
    throw new Error("Ticket contract unavailable");
  }
  return JSON.parse(value) as unknown;
}
