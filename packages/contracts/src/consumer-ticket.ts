import type {
  LeaseMemoryExpansionRequest,
  LeaseMemoryExpansionReceipt,
} from "./lease-memory.js";
import type { CursorPage, Id, UtcTimestamp } from "./common.js";
import type {
  AcquireReceipt,
  AcquireRequest,
  AccessGrant,
  TicketListQuery,
  TicketSummary,
  TicketView,
} from "./consumer.js";
import type {
  ConsoleCommand,
  ConsoleCredentialView,
  ConsoleResult,
} from "./console.js";
import type { CleanupProofQuery, TicketCleanupProof } from "./cleanup-proof.js";
import type {
  ReadyInventoryQuery,
  TicketReadyInventory,
} from "./ready-inventory.js";
import type {
  ExactToolPackUnmountRequest,
  ExactToolPackUnmountReceipt,
  ToolPackMountRequest,
  ToolPackMountReceipt,
  ToolPackUnmountRequest,
  ToolPackUnmountReceipt,
} from "./tool-pack.js";
import type { AcquireDecision } from "./ticket-acquisition.js";
import type {
  CheckoutDiskSet,
  ExecutionRestoreOutcome,
  RetentionIntent,
  SaveReceipt,
} from "./storage.js";

/** Progress a consumer can act on. */
export type ConsumerTicketStatus =
  | "pending"
  | "ready"
  | "closing"
  | "closed"
  | "failed";

/** Hitchlet's verified progress on the original Ticket. */
export interface ConsumerTicketProgress {
  /** The state of delivery, usage or return visible to the consumer. */
  readonly status: ConsumerTicketStatus;
  /** Useful additional detail while the consumer is waiting. */
  readonly progress?: "queued" | "preparing";
  /** A stable reason for waiting, failure or closure when available. */
  readonly reason?: string;
}

/** Summary for the current consumer's Ticket list. */
export interface ConsumerTicketSummary
  extends TicketSummary,
    ConsumerTicketProgress {}

/** Original Ticket and verified delivery information. */
export interface ConsumerTicketView extends TicketView, ConsumerTicketProgress {
  /** The latest confirmed expiration time, null before first use. */
  readonly expiresAt: UtcTimestamp | null;
  /** The exact versions and logical slots opened by Storage. */
  readonly checkoutDisks?: CheckoutDiskSet | undefined;
  readonly executionRestore?: ExecutionRestoreOutcome | undefined;
  /** Reference to the original Storage operation, including while its result is unknown. */
  readonly saveOperationId?: Id | undefined;
  /** Immutable Storage result after all requested local disk versions are protected. */
  readonly saveReceipt?: SaveReceipt | undefined;
}

/** Result of submitting a consumer application. */
export interface ConsumerAcquireReceipt extends AcquireReceipt {
  /** The current view of the original application. */
  readonly ticket: ConsumerTicketView;
}

/** A consumer request to withdraw or return a Ticket. */
export interface ConsumerTicketEndRequest {
  /** Consent to end usage and reclaim any resulting temporary resources. */
  readonly desiredState: "closed";
  readonly retention?: RetentionIntent | undefined;
  readonly retainExecution?: boolean | undefined;
}

/** Information needed to repeat one consumer write. */
interface PreparedConsumerTicketWrite {
  /** The contract used when the original write was prepared. */
  readonly contract: "consumer";
  /** Persistence format version. */
  readonly schemaVersion: 1;
  /** Original request key to reuse when retrying. */
  readonly idempotencyKey: string;
}

/** Save the request and key to recover an application with an unknown result. */
export interface PreparedConsumerAcquireCommand
  extends PreparedConsumerTicketWrite {
  /** Identifies the application write. */
  readonly kind: "acquire";
  /** The original application to submit again. */
  readonly request: AcquireRequest;
}

/** Save the Ticket and key to recover an early end with an unknown result. */
export interface PreparedConsumerEndCommand
  extends PreparedConsumerTicketWrite {
  /** Identifies the early end write. */
  readonly kind: "end";
  /** The original Ticket to end. */
  readonly ticketId: Id;
  /** The original intent to end use and allow recovery. */
  readonly request: ConsumerTicketEndRequest;
}

/** SDK options for a durable consumer write. */
export interface ConsumerTicketWriteOptions<
  Command extends PreparedConsumerAcquireCommand | PreparedConsumerEndCommand,
> {
  /** The original key when repeating a request. The SDK creates a key if omitted. */
  readonly idempotencyKey?: string;
  /** Save the original write before the SDK sends the request. */
  readonly onPrepared?: (command: Command) => Promise<void>;
}

export interface ConsumerTicketEndOptions
  extends ConsumerTicketWriteOptions<PreparedConsumerEndCommand> {
  /** Overrides the original Ticket's default disk retention. */
  readonly retention?: RetentionIntent | undefined;
  /** Requests verified execution capture with a complete Checkout. */
  readonly retainExecution?: boolean | undefined;
}

/** A consumer applies, follows the same Ticket, and may end it early. */
export interface TicketClient {
  /**
   * Submit an application for an environment.
   * @param request - The required environment and requested usage time.
   * @param options - An optional durable request key and persistence callback.
   * @returns The application receipt and original Ticket.
   */
  acquire(
    request: AcquireRequest,
    options?: ConsumerTicketWriteOptions<PreparedConsumerAcquireCommand>,
  ): Promise<ConsumerAcquireReceipt>;

  /**
   * Reads the durable decision for the original application key without changing state.
   * @param prepared - The original prepared application persisted before its first submission.
   * @returns Accepted with the original Ticket, rejected, closed, or unknown when absent.
   */
  lookupAcquire(
    prepared: PreparedConsumerAcquireCommand,
  ): Promise<AcquireDecision>;

  /**
   * Withdraws an original application whose return intent was persisted while its result is unknown.
   * @param prepared - The original prepared application persisted before its first submission.
   * @returns Accepted with the original Ticket, the original rejection, or the terminal closure.
   */
  withdrawAcquire(
    prepared: PreparedConsumerAcquireCommand,
  ): Promise<AcquireDecision>;

  /**
   * Check the progress of the original Ticket.
   * @param ticketId - The consumer's original Ticket ID.
   * @returns Verified progress, delivery or return information.
   */
  get(ticketId: Id): Promise<ConsumerTicketView>;

  /**
   * Withdraw the application or allow Hitchlet to reclaim the environment.
   * @param ticketId - The consumer's original Ticket ID.
   * @param options - An optional durable request key and persistence callback.
   * @returns The current Ticket after the end request has been handled.
   */
  end(
    ticketId: Id,
    options?: ConsumerTicketEndOptions,
  ): Promise<ConsumerTicketView>;

  /**
   * List Tickets owned by the current consumer.
   * @param query - Optional pagination and filtering.
   * @returns One page of the consumer's Tickets.
   */
  list(query?: TicketListQuery): Promise<CursorPage<ConsumerTicketSummary>>;
}

/** Optional delivery and return evidence for consumers that manage related resources. */
export interface TicketEvidenceClient {
  /**
   * Reads the original owned allocation's verified delivery inventory.
   * @param ticketId - Consumer Ticket being integrated.
   * @param query - Original lease and allocation generation.
   * @returns The verified manifest and identity evidence.
   */
  readyInventory(
    ticketId: Id,
    query: ReadyInventoryQuery,
  ): Promise<TicketReadyInventory>;
  /**
   * Reads verified resource settlement for the original allocation.
   * @param ticketId - Consumer Ticket being integrated.
   * @param query - Original lease and allocation generation.
   * @returns The verified cleanup evidence.
   */
  cleanupProof(
    ticketId: Id,
    query: CleanupProofQuery,
  ): Promise<TicketCleanupProof>;
}

/** A prepared access request frozen to its original environment generation. */
export interface PreparedTicketAccess {
  /** Version of the persisted access request. */
  readonly schemaVersion: 1;
  /** Identifies the access operation. */
  readonly kind: "access";
  /** Stable key for replaying the original request. */
  readonly idempotencyKey: string;
  /** Ticket whose environment is accessed. */
  readonly ticketId: Id;
  /** Original lease observed when preparing the request. */
  readonly leaseId?: Id | undefined;
  /** Original allocation generation. */
  readonly request: { readonly generation: number };
}

/** Durable request options for issuing access to a current environment. */
export interface TicketAccessOptions {
  /** Stable key identifying the request across retries. */
  readonly idempotencyKey?: string;
  /** Persists only the intent before sending the request. */
  readonly onPrepared?: (command: PreparedTicketAccess) => Promise<void>;
}

/** Capabilities the consumer may choose to use on an acquired environment. */
export interface TicketCapabilityClient {
  /**
   * Issues access to the consumer's active environment.
   * @param ticketId - The consumer's original Ticket ID.
   * @param options - Options for persisting and repeating the original request.
   * @returns Short-lived access material.
   */
  getAccess(ticketId: Id, options?: TicketAccessOptions): Promise<AccessGrant>;
  /**
   * Replays a prepared access request using its original generation and key.
   * @param command - Previously persisted access intent.
   * @returns Short-lived access material for that request.
   */
  resumeAccess(command: PreparedTicketAccess): Promise<AccessGrant>;
  /**
   * Sends a bounded console command identified by its original command ID.
   * @param ticketId - The consumer's original Ticket ID.
   * @param command - Console request and replay identity.
   * @returns Verified console command result.
   */
  console(ticketId: Id, command: ConsoleCommand): Promise<ConsoleResult>;
  /**
   * Mounts a registered read-only package into the original leased environment.
   * @param ticketId - The consumer's original Ticket ID.
   * @param toolId - Package key approved by the Controller.
   * @param request - Current Lease and environment generation.
   * @param options - Original mount idempotency key.
   * @returns The verified mount point and content digest.
   */
  mountToolPack(
    ticketId: Id,
    toolId: string,
    request: ToolPackMountRequest,
    options: { readonly idempotencyKey: string },
  ): Promise<ToolPackMountReceipt>;
  /** Idempotently removes the original activation from the same lease generation. */
  unmountToolPack(
    ticketId: Id,
    toolId: string,
    request: ToolPackUnmountRequest,
    options: { readonly idempotencyKey: string },
  ): Promise<ToolPackUnmountReceipt>;
  /** Uses the original mount receipt as the replay identity. */
  unmountToolPack(
    ticketId: Id,
    toolId: string,
    request: ExactToolPackUnmountRequest,
  ): Promise<ExactToolPackUnmountReceipt>;
  /** Expands memory for the current Docker lease after reserving the additional capacity. */
  expandMemory(
    ticketId: Id,
    request: LeaseMemoryExpansionRequest,
  ): Promise<LeaseMemoryExpansionReceipt>;
  /**
   * Prepare the one-time credential for a console connection.
   * @param ticketId - The consumer's original Ticket ID.
   * @param generation - The generation of the authorized environment.
   * @param options - The original request's idempotency key.
   * @returns The credential receipt.
   */
  prepareConsoleCredentials(
    ticketId: Id,
    generation: number,
    options: { readonly idempotencyKey: string },
  ): Promise<ConsoleCredentialView>;

  /**
   * Read a previously prepared console credential.
   * @param ticketId - The consumer's original Ticket ID.
   * @param generation - The generation of the authorized environment.
   * @returns The credential receipt for that generation.
   */
  getConsoleCredentials(
    ticketId: Id,
    generation: number,
  ): Promise<ConsoleCredentialView>;
}
