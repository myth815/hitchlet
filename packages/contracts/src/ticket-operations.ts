import type { CursorPage, TerminalReason } from "./common.js";
import type {
  CancelRequest,
  ReleaseRequest,
  RevokeRequest,
  TicketSummary,
  TicketView,
} from "./consumer.js";
import type {
  ConsumerTicketSummary,
  ConsumerTicketView,
} from "./consumer-ticket.js";
import type { CleanupProofQuery, TicketCleanupProof } from "./cleanup-proof.js";
import type { LeaseUsageFacts } from "./lease-environment.js";
import type {
  ReadyInventoryQuery,
  TicketReadyInventory,
} from "./ready-inventory.js";

/** Owner-scoped Ticket list filters. */
export interface TicketPageRequest {
  readonly cursor?: string | undefined;
  readonly phase?: string | undefined;
  readonly limit?: number | undefined;
}

/** A Ticket summary and the lease facts captured in the same page read. */
export interface TicketListEntry {
  readonly ticket: TicketSummary;
  readonly lease: LeaseUsageFacts;
}

/** Authorized Ticket fields and the raw health observation used to render them. */
export interface TicketDetailFacts {
  readonly ticket: Omit<TicketView, "health" | "cleanupBlockedResources">;
  readonly observation: TicketHealthObservation;
  /** Live inherited authority for the access projection of a delegated Ticket. */
  readonly authorityUntilMs?: number;
  readonly cleanupBlockers: readonly TicketCleanupBlockerFact[];
}

/** Durable blocker facts interpreted by the Ticket read policy. */
export interface TicketCleanupBlockerFact {
  readonly managedResourceId: string;
  readonly kind: string;
  readonly retainUntilMs: number | null;
}

/** Health reported by the environment before applying the Ticket's view policy. */
export interface TicketHealthObservation {
  readonly state: string | null;
  readonly observedAtMs: number | null;
}

/** Reads authorized, already decoded Ticket views. */
export interface TicketCommandReads {
  get(consumerId: string, ticketId: string): Promise<TicketView | null>;
  getAny(ticketId: string): Promise<TicketView | null>;
}

/** Supplies decoded facts without applying the Ticket's lifecycle projections. */
export interface TicketViewReader {
  get(consumerId: string, ticketId: string): Promise<TicketDetailFacts | null>;
  getAny(ticketId: string): Promise<TicketDetailFacts | null>;
  page(
    consumerId: string,
    query: TicketPageRequest,
  ): Promise<CursorPage<TicketListEntry>>;
}

/** Ticket queries used by transport and administration. */
export interface TicketReadOperations extends TicketCommandReads {
  list(
    consumerId: string,
    query: TicketPageRequest,
  ): Promise<CursorPage<TicketSummary>>;
  listConsumer(
    consumerId: string,
    query: TicketPageRequest,
  ): Promise<CursorPage<ConsumerTicketSummary>>;
  forConsumer(ticket: TicketView): ConsumerTicketView;
}

/** Delivery proof available to an authorized Ticket owner. */
export interface TicketReadyInventoryPort {
  read(
    consumerId: string,
    ticketId: string,
    query: ReadyInventoryQuery,
  ): Promise<TicketReadyInventory | null>;
}

/** Return proof available to an authorized Ticket owner. */
export interface TicketCleanupProofPort {
  read(
    consumerId: string,
    ticketId: string,
    query: CleanupProofQuery,
  ): Promise<TicketCleanupProof | null>;
}

/** Original receipt reservation completed atomically with the Ticket write. */
export interface IdempotencyCompletionRef {
  readonly consumerId: string;
  readonly routeScope: string;
  readonly key: string;
  readonly requestHash: string;
  readonly ticketId: string;
}

/** Attribution for an authorized Ticket termination. */
export interface TicketTerminationAudit {
  /** Distinguishes recall by a grant issuer from revocation by the Controller. */
  readonly kind?: "delegation_recall";
  readonly actorId: string;
  readonly requestId: string;
  readonly reason: string;
}

/** Preconditions and effects accompanying a Ticket termination. */
export interface TerminationContext {
  readonly expectedTicketVersion?: number;
  readonly expectedGeneration?: number | null;
  readonly audit?: TicketTerminationAudit;
  readonly completion?: IdempotencyCompletionRef;
}

/** Original authenticated command and target for a Ticket operation. */
export interface ConsumerEndCommand<Body = unknown> {
  readonly consumerId: string;
  readonly ticketId: string;
  readonly key: string;
  readonly body: Body;
}

/** Operator-initiated termination with the original authorization and write fences. */
export interface RevokeEnvironmentInput {
  readonly operatorId: string;
  readonly admin: boolean;
  readonly termination: TerminationContext;
}

/** The transport-neutral administrative revoke request. */
export interface TicketRevokeCommand extends ConsumerEndCommand<RevokeRequest> {
  readonly admin: boolean;
  readonly actorId: string;
  readonly requestId: string;
}

/** Ticket termination commands used by callers after authentication. */
export interface TicketEndOperations {
  requestConsumerEnd(input: ConsumerEndCommand): Promise<TicketView>;
  requestRelease(
    input: ConsumerEndCommand<ReleaseRequest>,
  ): Promise<TicketView>;
  requestCancel(input: ConsumerEndCommand<CancelRequest>): Promise<TicketView>;
  requestRevoke(input: TicketRevokeCommand): Promise<TicketView>;
  cancel(
    ticketId: string,
    consumerId: string,
    reason?: TerminalReason,
    context?: TerminationContext,
  ): Promise<void>;
  endConsumerTicket(
    ticketId: string,
    consumerId: string,
    completion?: IdempotencyCompletionRef,
  ): Promise<void>;
  revoke(ticketId: string, input: RevokeEnvironmentInput): Promise<void>;
  authorizeRevoke(
    ticketId: string,
    operatorId: string,
    admin: boolean,
  ): Promise<void>;
}
