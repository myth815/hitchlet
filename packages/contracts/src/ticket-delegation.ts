import { z } from "zod";
import type { Id } from "./common.js";
import type { AcquireRequest } from "./consumer.js";
import { AcquireRequestSchema, TicketSummarySchema } from "./schemas.js";

/** Application by a Ticket holder for an independently leased child environment. */
export interface TicketDelegationRequest {
  /** Existing consumer that will own and use the child Ticket. */
  readonly recipientId: Id;
  /** Requested child environment under the parent's original grant. */
  readonly request: AcquireRequest;
}

/** Receipt returned to the issuer without exposing the recipient's environment or access material. */
export interface TicketDelegationReceipt {
  /** Original parent Ticket under which the request was made. */
  readonly parentTicketId: Id;
  /** Stable identity of the child Ticket. */
  readonly ticketId: Id;
  /** Original request key echoed for the caller to verify this receipt. */
  readonly idempotencyKey: string;
  /** Whether the request was already accepted under the original key. */
  readonly replayed: boolean;
}

/** Outcome of the domain command before binding it to the HTTP request key. */
export type TicketDelegationOutcome = Omit<
  TicketDelegationReceipt,
  "idempotencyKey"
>;

/** A child relationship visible to its issuing Ticket holder. */
export interface TicketDelegationEntry {
  /** Issued child Ticket. */
  readonly ticketId: Id;
  /** Consumer that can use the child. */
  readonly recipientId: Id;
  /** Current operational phase from the child Ticket. */
  readonly phase: z.infer<typeof TicketSummarySchema.shape.phase>;
  /** Latest time permitted by the original grant. */
  readonly authorityUntilMs: number;
}

/** Inputs needed to replay the original grant. */
export interface PreparedTicketDelegation {
  /** Original parent Ticket ID. */
  readonly parentTicketId: Id;
  /** Idempotency key supplied by the calling issuer. */
  readonly idempotencyKey: string;
  /** Original grant request. */
  readonly request: TicketDelegationRequest;
}

/** Public Ticket subletting operations scoped to the original issuer. */
export interface TicketDelegationClient {
  /**
   * Grants a child environment through the same Foundation contract tree.
   * @param parentTicketId - Ticket held by the authenticated issuer.
   * @param request - Recipient and requested child resources.
   * @param options - Stable key and callback to persist the request before transmission.
   * @returns The original child identity.
   */
  grant(
    parentTicketId: Id,
    request: TicketDelegationRequest,
    options?: {
      readonly idempotencyKey?: string;
      readonly onPrepared?: (
        command: PreparedTicketDelegation,
      ) => Promise<void>;
    },
  ): Promise<TicketDelegationReceipt>;
  /**
   * Lists direct children issued by the holder of the given parent.
   * @param parentTicketId - Original parent Ticket.
   * @returns Relationships and current child phases.
   */
  list(parentTicketId: Id): Promise<readonly TicketDelegationEntry[]>;
  /**
   * Recalls a previously issued child and its branch.
   * @param parentTicketId - Original parent Ticket.
   * @param ticketId - Direct child issued under that parent.
   * @returns The currently recorded relationship and phase.
   */
  recall(parentTicketId: Id, ticketId: Id): Promise<TicketDelegationEntry>;
}

export const TicketDelegationRequestSchema: z.ZodType<TicketDelegationRequest> =
  z
    .object({
      recipientId: z.string().uuid(),
      request: AcquireRequestSchema,
    })
    .strict() as unknown as z.ZodType<TicketDelegationRequest>;

const ticketDelegationKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[ -~]+$/);

export const TicketDelegationReceiptSchema = z
  .object({
    parentTicketId: z.string().uuid(),
    ticketId: z.string().uuid(),
    idempotencyKey: ticketDelegationKeySchema,
    replayed: z.boolean(),
  })
  .strict();

export const TicketDelegationEntrySchema = z
  .object({
    ticketId: z.string().uuid(),
    recipientId: z.string().uuid(),
    phase: TicketSummarySchema.shape.phase,
    authorityUntilMs: z.number().int().positive(),
  })
  .strict();

export const PreparedTicketDelegationSchema: z.ZodType<PreparedTicketDelegation> =
  z
    .object({
      parentTicketId: TicketDelegationReceiptSchema.shape.parentTicketId,
      idempotencyKey: ticketDelegationKeySchema,
      request: TicketDelegationRequestSchema,
    })
    .strict();

/** Parent context already authenticated by the Ticket workflow. */
export interface TicketDelegationIntent {
  /** Issuer's consumer identity. */
  readonly issuerId: string;
  /** Immediate parent Ticket held by the issuer. */
  readonly parentTicketId: string;
  /** Original request key scoped to the issuer and parent. */
  readonly requestKey: string;
  /** Fingerprint including the recipient and original request. */
  readonly requestHash: string;
}

/** Authority and replay facts read by the Ticket delegation use case. */
export interface TicketDelegationDirectory {
  /**
   * Checks ownership without treating a Ticket ID as a capability.
   * @param parentTicketId - Original parent Ticket.
   * @param issuerId - Authenticated consumer.
   * @returns Whether this consumer holds the parent.
   */
  ownsParent(parentTicketId: string, issuerId: string): Promise<boolean>;
  /**
   * Checks eligibility to receive a new Ticket after checking the original grant receipt.
   * @param recipientId - Named consumer that would hold the child Ticket.
   * @returns Whether that consumer can currently receive a grant.
   */
  isRecipientEligible(recipientId: string): Promise<boolean>;
  /**
   * Reads a previously committed grant by its issuer, parent, and caller key.
   * @param parentTicketId - Original parent Ticket.
   * @param issuerId - Authenticated issuing consumer.
   * @param requestKey - Original grant key.
   * @returns The frozen request identity and child Ticket.
   */
  grantReceipt(
    parentTicketId: string,
    issuerId: string,
    requestKey: string,
  ): Promise<
    | {
        readonly ticketId: string;
        readonly requestHash: string;
      }
    | undefined
  >;
  /**
   * Returns current direct child relationships visible to an issuer.
   * @param parentTicketId - Requested parent's ID.
   * @param issuerId - Authenticated issuing consumer.
   * @param ticketId - A particular direct child when supplied.
   * @returns Child identities and phases without access material.
   */
  issuedChildren(
    parentTicketId: string,
    issuerId: string,
    ticketId?: string,
  ): Promise<readonly TicketDelegationEntry[]>;
}
