import { randomUUID } from "node:crypto";
import type { TerminalReason, TicketView } from "@hitchlet/contracts";
import { admissionOpen } from "../../maintenance/data-maintenance/maintenance.js";
import type { ExecutionSelection } from "../../execution/dispatch/execution-dispatcher.js";
import {
  TicketCandidateMatcher,
  TicketScheduler,
  type BindProvisionContractInput,
  type TicketReservation,
} from "../../scheduling/index.js";
import type { Storage } from "../../persistence/index.js";
import {
  RequestEnvironment,
  type AcquireOptions,
  type AcquirePreview,
  type AcquireResult,
} from "../../workflows/rent-environment/request-environment.js";
import {
  ReturnEnvironment,
  type ConsumerEndCommand,
  type RevokeEnvironmentInput,
} from "@hitchlet/ticket-lifecycle/termination";
import { FoundationLeaseContracts } from "../contract/foundation-lease-contracts.js";
import type { TicketLifecycleEvents } from "../events/ticket-lifecycle-events.js";
import { TicketQueries } from "../read/queries.js";
import type {
  IdempotencyCompletionRef,
  TerminationContext,
} from "@hitchlet/ticket-lifecycle/termination";
import { SQLiteTicketStore } from "@hitchlet/sqlite/tickets";
import { TicketCommandService } from "@hitchlet/ticket-lifecycle/commands";
import {
  SQLiteTicketCommandJournal,
  SQLiteTicketTerminationStore,
} from "@hitchlet/sqlite/tickets";

export type { AcquireResult } from "../../workflows/rent-environment/request-environment.js";

/** Dependencies supplying one controller's Ticket workflows. */
export interface TicketServiceOptions {
  /** Shared persistence used by the operation and contract transactions. */
  readonly storage: Storage;
  /** Source installation used by Simulator observations and placement. */
  readonly installationId?: string;
  /** Controller generation recorded with newly reserved operations. */
  readonly controllerEpoch?: number;
  /** Clock used to observe opportunities and initiate writes. */
  readonly now?: () => number;
  /** ID generator for new Tickets, grants and operation records. */
  readonly id?: () => string;
  /** Maximum admission wait for newly accepted requests. */
  readonly queueTimeoutSeconds?: number;
  /** Maximum provisioning window for newly accepted requests. */
  readonly provisioningTimeoutSeconds?: number;
  /** Limits new reservations; existing operations keep their frozen backend. */
  readonly enabledExecutionMode?: ExecutionSelection;
  /** Post-commit notifications for the new consumer request and return workflows. */
  readonly events?: Pick<TicketLifecycleEvents, "publish">;
}

/** Keeps the Ticket service entry point while giving each workflow explicit dependencies. */
export class TicketService {
  /** Application acceptance and advisory preview. */
  private readonly requests: RequestEnvironment;
  /** Queue placement and reservation. */
  private readonly scheduler: TicketScheduler;
  /** Consumer and operator termination. */
  private readonly returns: ReturnEnvironment;

  /**
   * Composes the Ticket workflows over the same controller and ledger.
   * @param options - Controller storage, scheduling policy, clocks and notifications.
   */
  public constructor(options: TicketServiceOptions) {
    const now: () => number = options.now ?? Date.now;
    const id: () => string = options.id ?? randomUUID;
    const store: SQLiteTicketStore = new SQLiteTicketStore(options.storage);
    const contracts: FoundationLeaseContracts = new FoundationLeaseContracts(
      options.storage,
      now,
    );
    const matching: TicketCandidateMatcher = new TicketCandidateMatcher({
      store,
      isAdmissionOpen: admissionOpen.bind(undefined, options.storage),
      enabledExecutionMode: options.enabledExecutionMode,
    });
    this.requests = new RequestEnvironment(store, contracts, matching, {
      now,
      id,
      queueTimeoutSeconds: options.queueTimeoutSeconds,
      provisioningTimeoutSeconds: options.provisioningTimeoutSeconds,
      events: options.events,
    });
    this.scheduler = new TicketScheduler(store, contracts, matching, {
      now,
      id,
      installationId: options.installationId,
      controllerEpoch: options.controllerEpoch,
    });
    const ownerCommands: TicketCommandService = new TicketCommandService(
      new SQLiteTicketCommandJournal(options.storage),
      new TicketQueries(options.storage),
      now,
    );
    this.returns = new ReturnEnvironment(
      new SQLiteTicketTerminationStore(options.storage),
      ownerCommands,
      {
        now,
        id,
        events: options.events,
      },
    );
  }

  /**
   * Accepts or replays a consumer application.
   * @param consumerId - Authenticated consumer making the application.
   * @param key - The caller's idempotency key.
   * @param input - Submitted resource requirements and preferences.
   * @param options - Lease enrollment and replay controls.
   * @returns The original queue acceptance receipt.
   */
  public acquire(
    consumerId: string,
    key: string,
    input: unknown,
    options: AcquireOptions = {},
  ): Promise<AcquireResult> {
    return this.requests.acquire(consumerId, key, input, options);
  }

  /**
   * Explains current eligibility for an application.
   * @param consumerId - Authenticated consumer whose policies apply.
   * @param input - Candidate application to evaluate.
   * @returns The advisory eligibility snapshot.
   */
  public preview(consumerId: string, input: unknown): Promise<AcquirePreview> {
    return this.requests.preview(consumerId, input);
  }

  /**
   * Advances the next eligible Ticket through reservation.
   * @returns The original Ticket, allocation and Node IDs, or null.
   */
  public reserveNext(): Promise<TicketReservation | null> {
    return this.scheduler.reserveNext();
  }

  /**
   * Binds the resolved provision contract to its original reservation.
   * @param input - Versioned reservation and resolved plan identity.
   */
  public bindProvisionContract(
    input: BindProvisionContractInput,
  ): Promise<void> {
    return this.scheduler.bindProvisionContract(input);
  }

  /**
   * Refreshes the explicitly seeded Simulator fixture observation.
   */
  public refreshSimulatorFixtureObservation(): Promise<void> {
    return this.scheduler.refreshSimulatorFixtureObservation();
  }

  /**
   * Cancels a Ticket or starts its resource recovery.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Ticket owner.
   * @param reason - Explicit cancellation reason.
   * @param context - Optional completion, audit and write preconditions.
   */
  public cancel(
    ticketId: string,
    consumerId: string,
    reason: TerminalReason = "consumer_cancel",
    context: TerminationContext = {},
  ): Promise<void> {
    return this.returns.cancel(ticketId, consumerId, reason, context);
  }

  /**
   * Processes the durable public request to end the owner's Ticket.
   * @param input - Consumer, Ticket, idempotency key and validated request.
   * @returns The latest Ticket state after the command or its replay.
   */
  public requestConsumerEnd(input: ConsumerEndCommand): Promise<TicketView> {
    return this.returns.requestConsumerEnd(input);
  }

  /**
   * Ends a Ticket inside an existing owner's prepared command.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Ticket owner.
   * @param completion - Existing journal completion joining the termination write.
   */
  public endConsumerTicket(
    ticketId: string,
    consumerId: string,
    completion: IdempotencyCompletionRef,
  ): Promise<void> {
    return this.returns.endConsumerTicket(ticketId, consumerId, completion);
  }

  /**
   * Terminates a Ticket according to the operator's approved scope and preconditions.
   * @param ticketId - Original Ticket identifier.
   * @param input - Operator identity, scope and expected state.
   */
  public revoke(
    ticketId: string,
    input: RevokeEnvironmentInput,
  ): Promise<void> {
    return this.returns.revoke(ticketId, input);
  }

  /**
   * Checks current operator access to a Ticket before an explicit revoke action.
   * @param ticketId - Original Ticket identifier.
   * @param operatorId - Authenticated operator.
   * @param admin - Whether the caller may act across all resource scopes.
   */
  public authorizeRevoke(
    ticketId: string,
    operatorId: string,
    admin: boolean,
  ): Promise<void> {
    return this.returns.authorizeRevoke(ticketId, operatorId, admin);
  }
}
