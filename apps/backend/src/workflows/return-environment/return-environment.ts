import {
  AcceptedAcquireRequestSchema,
  type TerminalReason,
  type TicketView,
} from "@hitchlet/contracts";
import {
  notFound,
  preconditionFailed,
} from "../../common/application-error.js";
import { StorageError } from "../../persistence/index.js";
import type { ReadRow as Row } from "../../persistence/read-projection.js";
import {
  terminalReasonFor,
  type TicketPhase,
} from "../../tickets/domain/ticket.js";
import {
  TicketLifecycleEvent,
  type TicketLifecycleEvents,
} from "../../tickets/events/ticket-lifecycle-events.js";
import type { TicketCommandService } from "../../tickets/lifecycle/commands.js";
import {
  object,
  parseJson,
  permits,
} from "../../tickets/storage/reservation-values.js";
import type {
  IdempotencyCompletionRef,
  TerminationContext,
} from "../../tickets/storage/termination-context.js";
import type { SQLiteTicketStore } from "../../tickets/storage/ticket-store.js";

type ReturnStore = Pick<
  SQLiteTicketStore,
  | "cancelAllocated"
  | "cancelQueued"
  | "cancelTarget"
  | "consumer"
  | "revokeTarget"
>;

interface ReturnEnvironmentOptions {
  readonly now: () => number;
  readonly id: () => string;
  readonly events: Pick<TicketLifecycleEvents, "publish"> | undefined;
}

/** End command submitted by the owner of an existing Ticket. */
export interface ConsumerEndCommand {
  readonly consumerId: string;
  readonly ticketId: string;
  readonly key: string;
  readonly body: unknown;
}

/** Operator-initiated end with the currently authorized scope. */
export interface RevokeEnvironmentInput {
  readonly operatorId: string;
  readonly admin: boolean;
  readonly termination: TerminationContext;
}

/** Records termination while preserving identity, versions and the recovery intent. */
export class ReturnEnvironment {
  /**
   * Receives the termination transaction and the owner-command journal.
   * @param store - Versioned Ticket and termination writes.
   * @param commands - Owner-scoped receipt recovery for the public end command.
   * @param options - Clock, ID generator, and committed-change notifications.
   */
  public constructor(
    private readonly store: ReturnStore,
    private readonly commands: Pick<TicketCommandService, "idempotent">,
    private readonly options: ReturnEnvironmentOptions,
  ) {}

  /**
   * Runs the public end command through its durable receipt boundary.
   * @param input - Owner, original Ticket, request key and validated command.
   * @returns The latest owner-visible Ticket state.
   */
  public requestConsumerEnd(input: ConsumerEndCommand): Promise<TicketView> {
    return this.commands.idempotent(
      {
        consumerId: input.consumerId,
        ticketId: input.ticketId,
        scope: "tickets.end",
        key: input.key,
        body: input.body,
      },
      this.endPreparedConsumerTicket.bind(this),
    );
  }

  /**
   * Passes the original command receipt to the termination transaction.
   * @param _ticket - Ticket read by the journal before preparing the command.
   * @param completion - Journal completion to write with termination.
   */
  private endPreparedConsumerTicket(
    _ticket: TicketView,
    completion: IdempotencyCompletionRef,
  ): Promise<void> {
    return this.endConsumerTicket(
      completion.ticketId,
      completion.consumerId,
      completion,
    );
  }

  /**
   * Cancels a queued application or starts recovery of allocated resources.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Owner whose Ticket can be cancelled.
   * @param reason - Explicit cancellation reason when supplied.
   * @param context - Audit and write preconditions for the cancellation.
   */
  public async cancel(
    ticketId: string,
    consumerId: string,
    reason: TerminalReason = "consumer_cancel",
    context: TerminationContext = {},
  ): Promise<void> {
    if (!reason.trim())
      throw new RangeError("Cancellation reason must not be empty");
    const ticket = await this.store.cancelTarget(ticketId, consumerId);
    if (!ticket) throw notFound();
    return this.terminateTicket(ticketId, consumerId, ticket, reason, context);
  }

  /**
   * Ends the owner's original Ticket and preserves any earlier terminal decision.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Authenticated Ticket owner.
   * @param completion - Durable request receipt to commit alongside a new termination.
   */
  public async endConsumerTicket(
    ticketId: string,
    consumerId: string,
    completion: IdempotencyCompletionRef,
  ): Promise<void> {
    let ticket = await this.store.cancelTarget(ticketId, consumerId);
    if (!ticket) throw notFound();
    for (let attempts = 0; ; attempts++) {
      if (ticket.phase === "released" || ticket.phase === "releasing") return;
      try {
        await this.terminateTicket(ticketId, consumerId, ticket, null, {
          completion,
        });
        return;
      } catch (error: unknown) {
        if (
          !(error instanceof StorageError) ||
          error.code !== "STORAGE_CAS_FAILED"
        )
          throw error;
        const latest = await this.store.cancelTarget(ticketId, consumerId);
        if (latest?.phase === "released" || latest?.phase === "releasing")
          return;
        if (!latest || latest.version === ticket.version || attempts >= 4)
          throw error;
        ticket = latest;
      }
    }
  }

  /**
   * Commits direct cancellation or makes physical cleanup durable.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Owner whose versioned record is being changed.
   * @param ticket - Current state used for the compare-and-swap.
   * @param reason - Explicit reason, or null to decide under the write lock.
   * @param context - Audit, idempotency receipt and preconditions to preserve.
   */
  private async terminateTicket(
    ticketId: string,
    consumerId: string,
    ticket: Row,
    reason: TerminalReason | null,
    context: TerminationContext,
  ): Promise<void> {
    const now = this.options.now();
    if (
      context.expectedTicketVersion !== undefined &&
      Number(ticket.version) !== context.expectedTicketVersion
    )
      throw preconditionFailed("ticket_version_conflict");
    const phase = String(ticket.phase) as TicketPhase;
    const terminal = terminalReasonFor(phase, reason ?? "consumer_cancel");
    if (terminal.phase === "released") {
      await this.store.cancelQueued({
        ticketId,
        consumerId,
        version: Number(ticket.version),
        now,
        reason: terminal.reason,
        ...(context.audit ? { audit: context.audit } : {}),
        ...(context.completion ? { completion: context.completion } : {}),
      });
      return;
    }
    if (
      context.expectedGeneration !== undefined &&
      context.expectedGeneration !== Number(ticket.generation)
    )
      throw preconditionFailed("generation_conflict");
    await this.store.cancelAllocated({
      ticketId,
      consumerId,
      phase,
      version: Number(ticket.version),
      generation:
        typeof ticket.generation === "number" ||
        typeof ticket.generation === "bigint"
          ? Number(ticket.generation)
          : 1,
      now,
      reason,
      operationId: this.options.id(),
      ...(context.expectedGeneration !== undefined
        ? { expectedGeneration: context.expectedGeneration }
        : {}),
      ...(context.audit ? { audit: context.audit } : {}),
      ...(context.completion ? { completion: context.completion } : {}),
    });
    this.options.events?.publish(TicketLifecycleEvent.Closing, ticketId);
  }

  /**
   * Records an operator's authorized termination at the requested version and generation.
   * @param ticketId - Ticket whose resources are to be reclaimed.
   * @param input - Operator identity, scope and termination preconditions.
   */
  public async revoke(
    ticketId: string,
    input: RevokeEnvironmentInput,
  ): Promise<void> {
    await this.authorizeRevoke(ticketId, input.operatorId, input.admin);
    const target = await this.store.revokeTarget(ticketId);
    if (!target) throw notFound();
    if (
      input.termination.expectedTicketVersion !== undefined &&
      Number(target.version) !== input.termination.expectedTicketVersion
    )
      throw preconditionFailed("ticket_version_conflict");
    const phase = String(target.phase);
    const generation =
      typeof target.generation === "number" ||
      typeof target.generation === "bigint"
        ? Number(target.generation)
        : null;
    if (
      (phase === "queued" && input.termination.expectedGeneration !== null) ||
      (phase !== "queued" &&
        (generation === null ||
          input.termination.expectedGeneration !== generation))
    )
      throw preconditionFailed("generation_conflict");
    if (phase === "released" || phase === "releasing") return;
    await this.cancel(
      ticketId,
      String(target.consumer_id),
      "admin_revoke",
      input.termination,
    );
  }

  /**
   * Checks operator scope against the original Ticket and its placement.
   * @param ticketId - Ticket the operator is attempting to revoke.
   * @param operatorId - Authenticated operator.
   * @param admin - Whether the caller has the unrestricted administrator scope.
   */
  public async authorizeRevoke(
    ticketId: string,
    operatorId: string,
    admin: boolean,
  ): Promise<void> {
    const target = await this.store.revokeTarget(ticketId);
    if (!target) throw notFound();
    if (admin) return;
    const operator = await this.store.consumer(operatorId);
    if (!operator || operator.status !== "active") throw notFound();
    const auth = object(
      parseJson(operator.authorization_json, "operator authorization"),
    );
    if (!permits(auth.imageIds, target.image_id)) throw notFound();
    const request = AcceptedAcquireRequestSchema.parse(
      parseJson(target.request_json, "accepted ticket request"),
    );
    if (target.node_id !== null || target.machine_id !== null) {
      if (!permits(auth.nodeIds, target.node_id)) throw notFound();
    } else {
      const nodeBound =
        auth.nodeIds === "all" ||
        (Array.isArray(request.allowedNodeIds) &&
          request.allowedNodeIds.length > 0 &&
          request.allowedNodeIds.every((id) => permits(auth.nodeIds, id)));
      if (!nodeBound) throw notFound();
    }
  }
}
