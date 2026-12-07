import { z } from "zod";

/**
 * Durable console credential intent bound to one Ticket allocation generation.
 */
export interface ConsoleCredentialIntent
{
  /** Schema revision for the durable intent. */
  version: 1;
  /** Allocation generation that owns the credential. */
  allocationId: string;
  /** Ticket allocation generation. */
  generation: number;
  /** Stable operation nonce. */
  nonce: string;
  /** Reference to encrypted credential material, absent after destruction. */
  secretRef: string | null;
  /** Current credential lifecycle state. */
  state: "reserved" | "prepared" | "unknown" | "applied" | "destroying" | "destroyed";
}

/**
 * Runtime validation for durable console credential intents.
 */
export const ConsoleCredentialIntentSchema: z.ZodType<ConsoleCredentialIntent> = z
  .object({
    version: z.literal(1),
    allocationId: z.string(),
    generation: z.number().int().positive(),
    nonce: z.string().uuid(),
    secretRef: z
      .string()
      .regex(/^secret:[a-f0-9]{32}$/)
      .nullable(),
    state: z.enum([
      "reserved",
      "prepared",
      "unknown",
      "applied",
      "destroying",
      "destroyed",
    ]),
  })
  .strict()
  .refine((value: ConsoleCredentialIntent) => (value.state === "destroyed") === (value.secretRef === null));

/**
 * Observed facts required before credential material may be destroyed.
 */
export interface ConsoleCredentialCleanupEvidence
{
  /** Whether the Ticket has reached its released state. */
  readonly ticketReleased: boolean;
  /** Whether Ticket-owned cleanup has completed. */
  readonly ticketCleanupComplete: boolean;
  /** Whether allocation cleanup has completed. */
  readonly allocationCleanupComplete: boolean;
  /** Whether the allocation is desired absent. */
  readonly allocationDesiredAbsent: boolean;
  /** Whether the allocation is observed absent. */
  readonly allocationObservedAbsent: boolean;
  /** Whether all owned native resources are absent. */
  readonly ownedResourcesAbsent: boolean;
  /** Whether all capacity claims have been released. */
  readonly capacityClaimsReleased: boolean;
}

/**
 * A credential intent and the identifiers needed to reconcile its cleanup.
 */
export interface ConsoleCredentialCleanupIntent
{
  /** Owning consumer identifier. */
  owner: string;
  /** Parent Ticket identifier. */
  ticket: string;
  /** Persisted credential intent. */
  intent: ConsoleCredentialIntent;
}

/**
 * Request digest returned by idempotency reservation.
 */
export interface ConsoleCredentialIdempotencyReservation
{
  /** Canonical request digest associated with the key. */
  requestHash: string;
}

/**
 * Persistence port for credential intents and native cleanup evidence.
 */
export interface ConsoleCredentialIntentPort
{
  /**
   * Reads the current credential intent for an allocation.
   * @param owner - Owning consumer identifier.
   * @param ticket - Parent Ticket identifier.
   * @param generation - Ticket allocation generation.
   * @returns The intent, or undefined when none exists.
   */
  get(owner: string, ticket: string, generation: number): Promise<ConsoleCredentialIntent | undefined>;
  /**
   * Reserves a credential intent if no intent exists.
   * @param owner - Owning consumer identifier.
   * @param ticket - Parent Ticket identifier.
   * @param intent - New durable intent.
   * @param now - Current time in milliseconds.
   * @returns The durable intent, or undefined if the lease no longer permits reservation.
   */
  reserve(owner: string, ticket: string, intent: ConsoleCredentialIntent, now: number): Promise<ConsoleCredentialIntent | undefined>;
  /**
   * Commits an intent state transition.
   * @param owner - Owning consumer identifier.
   * @param ticket - Parent Ticket identifier.
   * @param before - Expected current intent.
   * @param after - Requested next intent.
   * @returns The persisted next intent.
   */
  update(owner: string, ticket: string, before: ConsoleCredentialIntent, after: ConsoleCredentialIntent): Promise<ConsoleCredentialIntent>;
  /**
   * Lists intents that still require native cleanup.
   * @returns Pending cleanup intents and their ownership identifiers.
   */
  pendingCleanup(): Promise<readonly ConsoleCredentialCleanupIntent[]>;
  /**
   * Reads native cleanup facts for one intent.
   * @param owner - Owning consumer identifier.
   * @param ticket - Parent Ticket identifier.
   * @param intent - Credential intent being cleaned up.
   * @returns Cleanup evidence, or undefined while the allocation is unknown.
   */
  cleanupEvidence(owner: string, ticket: string, intent: ConsoleCredentialIntent): Promise<ConsoleCredentialCleanupEvidence | undefined>;
}

/**
 * Durable idempotency port used by the credential request flow.
 */
export interface ConsoleCredentialIdempotencyPort
{
  /**
   * Reserves or reads an idempotency key.
   * @param input - Consumer, operation, request hash, Ticket, and time.
   * @returns The request hash associated with the key.
   */
  reserve(input: {
    /** Consumer that owns the request. */
    consumerId: string;
    /** Idempotency scope. */
    scope: string;
    /** Caller-provided idempotency key. */
    key: string;
    /** Canonical request digest. */
    hash: string;
    /** Ticket identifier associated with the request. */
    ticketId: string;
    /** Current time in milliseconds. */
    now: number;
  }): Promise<ConsoleCredentialIdempotencyReservation>;
}

/**
 * Owns legal state changes for one console credential intent.
 */
export class ConsoleCredentialLifecycle
{
  /** Current validated intent. */
  private readonly current: ConsoleCredentialIntent;

  /**
   * Creates a lifecycle object from persisted or newly constructed intent data.
   * @param value - Untrusted intent data.
   */
  public constructor(value: unknown)
  {
    this.current = ConsoleCredentialIntentSchema.parse(value);
  }

  /**
   * Returns a copy of the current intent.
   * @returns The validated current intent.
   */
  public get intent(): ConsoleCredentialIntent
  {
    return { ...this.current };
  }

  /**
   * Records that a credential has been prepared for application.
   * @returns The updated intent.
   */
  public markPrepared(): ConsoleCredentialIntent
  {
    return this.withState("prepared", this.current.secretRef);
  }

  /**
   * Records the provider's observation of an apply operation.
   * @param status - Provider observation result.
   * @returns The updated intent.
   */
  public recordObservation(status: "applied" | "not_applied" | "unknown"): ConsoleCredentialIntent
  {
    return this.withState(status === "applied" ? "applied" : "unknown", this.current.secretRef);
  }

  /**
   * Records that credential destruction has started.
   * @returns The updated intent.
   */
  public beginDestruction(): ConsoleCredentialIntent
  {
    return this.withState("destroying", this.current.secretRef);
  }

  /**
   * Records completed destruction and removes the secret reference.
   * @returns The updated intent.
   */
  public completeDestruction(): ConsoleCredentialIntent
  {
    return this.withState("destroyed", null);
  }

  /**
   * Creates the next validated state for this intent.
   * @param state - Next lifecycle state.
   * @param secretRef - Secret reference retained by that state.
   * @returns The validated next intent.
   */
  private withState(state: ConsoleCredentialIntent["state"], secretRef: string | null): ConsoleCredentialIntent
  {
    return ConsoleCredentialIntentSchema.parse({ ...this.current, state, secretRef });
  }
}

/**
 * Determines whether the Access domain may permit credential deletion.
 * @param evidence - Current Ticket, allocation, resource, and capacity facts.
 * @returns True only after all required release facts are established.
 */
export function canDestroyConsoleCredential(evidence: ConsoleCredentialCleanupEvidence): boolean
{
  return (
    evidence.ticketReleased &&
    evidence.ticketCleanupComplete &&
    evidence.allocationCleanupComplete &&
    evidence.allocationDesiredAbsent &&
    evidence.allocationObservedAbsent &&
    evidence.ownedResourcesAbsent &&
    evidence.capacityClaimsReleased
  );
}
