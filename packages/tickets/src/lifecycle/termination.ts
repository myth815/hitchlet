import type { CancelRequest, ReleaseRequest, TerminalReason, TicketView } from "@hitchlet/contracts";
import type {
    ConsumerEndCommand,
    IdempotencyCompletionRef,
    RevokeEnvironmentInput,
    TerminationContext,
    TicketEndOperations,
    TicketRevokeCommand,
} from "@hitchlet/contracts/ticket-operations";
import type { TicketTerminationTransition } from "@hitchlet/contracts/ticket-lifecycle";
import { notFound, preconditionFailed } from "@hitchlet/contracts/application-errors";
import { TicketLifecycle } from "./ticket-lifecycle.js";
import { TicketLifecycleEvent, type TicketLifecycleEvents } from "./events.js";
import type { TicketCommandService } from "./commands.js";
import {
    TicketWriteConflict,
    type TicketEndTarget,
    type TicketOperatorScope,
    type TicketRevocationOperator,
    type TicketRevocationTarget,
    type TicketTerminationStore,
} from "./termination-store.js";

export type {
    ConsumerEndCommand,
    IdempotencyCompletionRef,
    RevokeEnvironmentInput,
    TerminationContext,
} from "@hitchlet/contracts/ticket-operations";
export * from "./termination-store.js";

/** Dependencies for the committed termination workflow. */
export interface ReturnEnvironmentOptions
{
    /**
     * Supplies the transition time.
     * @returns The current time in milliseconds.
     */
    readonly now: () => number;
    /**
     * Generates the durable cleanup operation's identifier.
     * @returns A new operation identifier.
     */
    readonly id: () => string;
    /** Committed Ticket notifications. */
    readonly events: Pick<TicketLifecycleEvents, "publish"> | undefined;
}

/** Records termination while preserving identity, versions and the recovery intent. */
export class ReturnEnvironment implements TicketEndOperations
{
    /**
     * Receives the termination transaction and the owner-command journal.
     * @param store - Versioned Ticket and termination writes.
     * @param commands - Owner-scoped receipt recovery for the public end command.
     * @param options - Clock, ID generator, and committed-change notifications.
     */
    public constructor(
        private readonly store: TicketTerminationStore,
        private readonly commands: Pick<TicketCommandService, "idempotent">,
        private readonly options: ReturnEnvironmentOptions,
    )
    {
    }

    /**
     * Runs the public end command through its durable receipt boundary.
     * @param input - Owner, original Ticket, request key and validated command.
     * @returns The latest owner-visible Ticket state.
     */
    public requestConsumerEnd(input: ConsumerEndCommand): Promise<TicketView>
    {
        return this.commands.idempotent(
            { ...input, scope: "tickets.end" },
            this.endPreparedConsumerTicket.bind(this),
        );
    }

    /**
     * Returns a particular generation through the original command journal.
     * @param input - The authenticated owner's request and idempotency key.
     * @returns The current Ticket after return or replay.
     */
    public requestRelease(input: ConsumerEndCommand<ReleaseRequest>): Promise<TicketView>
    {
        return this.commands.idempotent(
            { ...input, scope: "tickets.release" },
            this.releasePreparedTicket.bind(this, input.body.generation),
        );
    }

    /**
     * Cancels the owner's original Ticket through the command journal.
     * @param input - Authenticated owner and original cancellation intent.
     * @returns The current Ticket after cancellation or replay.
     */
    public requestCancel(input: ConsumerEndCommand<CancelRequest>): Promise<TicketView>
    {
        return this.commands.idempotent(
            { ...input, scope: "tickets.cancel" },
            this.cancelPreparedTicket.bind(this),
        );
    }

    /**
     * Checks the operator's authority and replays or records an audited revocation.
     * @param input - Authenticated operator and original administrative intent.
     * @returns The current Ticket after revocation or replay.
     */
    public async requestRevoke(input: TicketRevokeCommand): Promise<TicketView>
    {
        const { body, ...actorAndTarget }: TicketRevokeCommand = input;
        const request: TicketRevokeCommand = { ...actorAndTarget, body: { ...body } };
        await this.authorizeRevoke(request.ticketId, request.consumerId, request.admin);
        return this.commands.idempotent(
            { consumerId: request.consumerId, ticketId: request.ticketId, key: request.key, body: request.body, scope: "tickets.revoke", anyOwner: true },
            this.revokePreparedTicket.bind(this, request),
        );
    }

    /**
     * Commits a return only for the generation visible to the original command.
     * @param generation - The lease generation supplied by the owner.
     * @param current - Ticket snapshot read by the command journal.
     * @param completion - Original receipt identity for the termination transaction.
     */
    private async releasePreparedTicket(generation: number, current: TicketView, completion: IdempotencyCompletionRef): Promise<void>
    {
        if (current.lease?.generation !== generation)
        {
            throw preconditionFailed("generation_conflict");
        }
        await this.cancel(completion.ticketId, completion.consumerId, "consumer_release", { expectedGeneration: generation, completion });
    }

    /**
     * Commits the owner's cancellation with the original receipt identity.
     * @param _current - Ticket snapshot read by the command journal.
     * @param completion - Original receipt identity for the termination transaction.
     */
    private cancelPreparedTicket(_current: TicketView, completion: IdempotencyCompletionRef): Promise<void>
    {
        return this.cancel(completion.ticketId, completion.consumerId, "consumer_cancel", { completion });
    }

    /**
     * Commits the audited revocation with the original receipt identity.
     * @param request - The operator and the previously authorized request.
     * @param current - Ticket snapshot read by the command journal.
     * @param completion - Original receipt identity for the termination transaction.
     */
    private revokePreparedTicket(request: TicketRevokeCommand, current: TicketView, completion: IdempotencyCompletionRef): Promise<void>
    {
        return this.revoke(current.id, {
            operatorId: request.consumerId,
            admin: request.admin,
            termination: {
                expectedTicketVersion: request.body.expectedTicketVersion,
                expectedGeneration: request.body.generation,
                audit: { actorId: request.actorId, requestId: request.requestId, reason: request.body.reason },
                completion,
            },
        });
    }

    /**
     * Passes the original command receipt to the termination transaction.
     * @param _ticket - Ticket read by the journal before preparing the command.
     * @param completion - Journal completion to write with termination.
     */
    private endPreparedConsumerTicket(_ticket: TicketView, completion: IdempotencyCompletionRef): Promise<void>
    {
        return this.endConsumerTicket(completion.ticketId, completion.consumerId, completion);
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
    ): Promise<void>
    {
        if (!reason.trim())
        {
            throw new RangeError("Cancellation reason must not be empty");
        }

        const ticket: TicketEndTarget | undefined = await this.store.cancelTarget(ticketId, consumerId);
        if (!ticket)
        {
            throw notFound();
        }

        await this.terminateTicket(ticketId, consumerId, ticket, reason, context);
    }

    /**
     * Ends the owner's original Ticket and preserves any earlier terminal decision.
     * @param ticketId - Original Ticket identifier.
     * @param consumerId - Authenticated Ticket owner.
     * @param completion - Durable request receipt to commit alongside a new termination.
     */
    public async endConsumerTicket(ticketId: string, consumerId: string, completion: IdempotencyCompletionRef): Promise<void>
    {
        let ticket: TicketEndTarget | undefined = await this.store.cancelTarget(ticketId, consumerId);
        if (!ticket)
        {
            throw notFound();
        }

        for (let attempts: number = 0; ; attempts++)
        {
            if (ticket.phase === "released" || ticket.phase === "releasing")
            {
                return;
            }

            try
            {
                await this.terminateTicket(ticketId, consumerId, ticket, null, { completion });
                return;
            }
            catch (error: unknown)
            {
                if (!(error instanceof TicketWriteConflict))
                {
                    throw error;
                }

                const latest: TicketEndTarget | undefined = await this.store.cancelTarget(ticketId, consumerId);
                if (latest?.phase === "released" || latest?.phase === "releasing")
                {
                    return;
                }

                if (!latest || attempts >= 4 || (latest.version === ticket.version && latest.firstUseConfirmed === ticket.firstUseConfirmed))
                {
                    throw error;
                }

                ticket = latest;
            }
        }
    }

    /**
     * Commits direct cancellation or makes physical cleanup durable.
     * @param ticketId - Original Ticket identifier.
     * @param consumerId - Owner whose versioned record is being changed.
     * @param ticket - Current state used for the version fence.
     * @param reason - Explicit reason, or null for the Ticket to classify the owner's end.
     * @param context - Audit, idempotency receipt and preconditions to preserve.
     */
    private async terminateTicket(
        ticketId: string,
        consumerId: string,
        ticket: TicketEndTarget,
        reason: TerminalReason | null,
        context: TerminationContext,
    ): Promise<void>
    {
        const now: number = this.options.now();
        if (context.expectedTicketVersion !== undefined && ticket.version !== context.expectedTicketVersion)
        {
            throw preconditionFailed("ticket_version_conflict");
        }

        const transition: TicketTerminationTransition = new TicketLifecycle({
            ticketId, phase: ticket.phase, version: ticket.version, firstUseConfirmed: ticket.firstUseConfirmed,
        }).end(reason ?? undefined);
        const auditAndCompletion: Pick<TerminationContext, "audit" | "completion"> = {
            ...(context.audit ? { audit: context.audit } : {}),
            ...(context.completion ? { completion: context.completion } : {}),
        };

        if (transition.to === "released")
        {
            await this.store.cancelQueued({ ticketId, consumerId, version: transition.expectedVersion, now, reason: transition.reason, ...auditAndCompletion });
            return;
        }

        if (context.expectedGeneration !== undefined && context.expectedGeneration !== (ticket.generation ?? 0))
        {
            throw preconditionFailed("generation_conflict");
        }

        await this.store.cancelAllocated({
            ticketId,
            consumerId,
            phase: transition.from,
            version: transition.expectedVersion,
            generation: ticket.generation ?? 1,
            now,
            reason: transition.reason,
            ...(transition.expectedFirstUse === undefined ? {} : { expectedFirstUse: transition.expectedFirstUse }),
            operationId: this.options.id(),
            ...(context.expectedGeneration !== undefined ? { expectedGeneration: context.expectedGeneration } : {}),
            ...auditAndCompletion,
        });
        this.options.events?.publish(TicketLifecycleEvent.Closing, ticketId);
    }

    /**
     * Records an operator's authorized termination at the requested version and generation.
     * @param ticketId - Ticket whose resources are to be reclaimed.
     * @param input - Operator identity, scope and termination preconditions.
     */
    public async revoke(ticketId: string, input: RevokeEnvironmentInput): Promise<void>
    {
        await this.authorizeRevoke(ticketId, input.operatorId, input.admin);
        const target: TicketRevocationTarget | undefined = await this.store.revokeTarget(ticketId);
        if (!target)
        {
            throw notFound();
        }

        if (input.termination.expectedTicketVersion !== undefined && target.version !== input.termination.expectedTicketVersion)
        {
            throw preconditionFailed("ticket_version_conflict");
        }

        if (
            (target.phase === "queued" && input.termination.expectedGeneration !== null) ||
            (target.phase !== "queued" && (target.generation === null || input.termination.expectedGeneration !== target.generation))
        )
        {
            throw preconditionFailed("generation_conflict");
        }

        if (target.phase === "released" || target.phase === "releasing")
        {
            return;
        }

        await this.cancel(ticketId, target.consumerId, "admin_revoke", input.termination);
    }

    /**
     * Checks operator scope against the original Ticket and its placement.
     * @param ticketId - Ticket the operator is attempting to revoke.
     * @param operatorId - Authenticated operator.
     * @param admin - Whether the caller has unrestricted administrator scope.
     */
    public async authorizeRevoke(ticketId: string, operatorId: string, admin: boolean): Promise<void>
    {
        const target: TicketRevocationTarget | undefined = await this.store.revokeTarget(ticketId);
        if (!target)
        {
            throw notFound();
        }

        if (admin)
        {
            return;
        }

        const operator: TicketRevocationOperator | undefined = await this.store.revocationOperator(operatorId);
        if (!operator || !permits(operator.imageIds, target.imageId))
        {
            throw notFound();
        }

        const allowedNodeIds: readonly string[] | undefined = target.requestedNodeIds();
        if (target.nodeId !== null || target.machineId !== null)
        {
            if (!permits(operator.nodeIds, target.nodeId))
            {
                throw notFound();
            }
        }
        else if (
            operator.nodeIds !== "all" &&
            (allowedNodeIds === undefined || allowedNodeIds.length === 0 ||
                !allowedNodeIds.every(permits.bind(undefined, operator.nodeIds)))
        )
        {
            throw notFound();
        }
    }
}

/**
 * Checks whether the operator scope includes the target.
 * @param scope - Authorized resource IDs, or unrestricted access.
 * @param id - Resource ID in the current placement.
 * @returns Whether the target belongs to the scope.
 */
function permits(scope: TicketOperatorScope, id: string | null): boolean
{
    return scope === "all" || (id !== null && scope.includes(id));
}
