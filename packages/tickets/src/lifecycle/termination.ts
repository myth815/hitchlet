import { RetentionIntentSchema, type TerminalReason, type TicketView } from "@hitchlet/contracts";
import type {
    ConsumerEndCommand,
    IdempotencyCompletionRef,
    RevokeEnvironmentInput,
    TerminationContext,
    TicketEndOperations,
    TicketRevokeCommand,
} from "@hitchlet/contracts/ticket-operations";
import type { TicketTerminationTransition } from "@hitchlet/contracts/ticket-lifecycle";
import { ApplicationError, notFound, preconditionFailed } from "@hitchlet/contracts/application-errors";
import { TicketLifecycle } from "./ticket-lifecycle.js";
import { TicketLifecycleEvent, type TicketLifecycleEvents } from "./events.js";
import type { TicketCommandService } from "./commands.js";
import {
    TicketWriteConflict,
    type TicketEndTarget,
    type TicketEndWrite,
    type QueuedTicketEnd,
    type TicketOperatorScope,
    type TicketRevocationOperator,
    type TicketRevocationTarget,
    type TicketTerminationStore,
    type TicketTerminationIntent,
} from "./termination-store.js";

export type {
    ConsumerEndCommand,
    IdempotencyCompletionRef,
    RevokeEnvironmentInput,
    TerminationContext,
} from "@hitchlet/contracts/ticket-operations";
export * from "./termination-store.js";

/** Termination uses the original validated selection for the return operation. */
interface ReturnTerminationContext extends Omit<TerminationContext, "retention" | "retainExecution">
{
    /** Selection carried from the command to cleanup without re-reading mutable state. */
    readonly retention?: unknown;
    /** Independent selection of saved execution. */
    readonly retainExecution?: boolean | undefined;
}

/** Selection carried from the existing end command to the terminating write. */
type ReturnSelection = Pick<ReturnTerminationContext, "retention" | "retainExecution">;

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
        const body: ConsumerEndCommand["body"] = structuredClone(input.body);
        const selection: ReturnSelection = {
            ...("retention" in body ? { retention: body.retention } : {}),
            retainExecution: "retainExecution" in body && body.retainExecution === true,
        };
        return this.commands.idempotent(
            { ...input, body, scope: "tickets.end" },
            (_ticket: TicketView, completion: IdempotencyCompletionRef): Promise<void> =>
                this.endConsumerTicket(completion.ticketId, completion.consumerId, completion, selection),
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
        context: ReturnTerminationContext = {},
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
     * @param completion - Optional durable receipt for an external end command.
     * @param selection - Validated return intent supplied by the owner command.
     */
    public async endConsumerTicket(
        ticketId: string,
        consumerId: string,
        completion?: IdempotencyCompletionRef,
        selection: ReturnSelection = {},
    ): Promise<void>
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
                await this.terminateTicket(ticketId, consumerId, ticket, null, { ...selection, ...(completion ? { completion } : {}) });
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
        context: ReturnTerminationContext,
    ): Promise<void>
    {
        const intent: TicketTerminationIntent = ReturnEnvironment.prepareEnd(
            ticketId, consumerId, ticket, reason, context, this.options.now(), this.options.id.bind(this.options),
        );
        if (intent.kind === "queued")
        {
            await this.store.cancelQueued(intent.write);
            return;
        }

        await this.store.cancelAllocated(intent.write);
        this.options.events?.publish(TicketLifecycleEvent.Closing, ticketId);
    }

    /**
     * Prepares a termination for an already authorized revocation of a bound resource grant.
     * @param ticket - Affected Ticket and owner from the frozen grant snapshot.
     * @param audit - Attribution for the authorized revocation.
     * @param now - Time of the parent revocation.
     * @param operationId - Supplies a cleanup identity when physical resources are assigned.
     * @returns The versioned intent for the parent transaction, or undefined for a Ticket already closing.
     * @remarks The caller commits the intent with the grant revocation and rechecks the affected set under its write lock.
     */
    public static prepareProfileRevocation(
        ticket: TicketEndTarget & Pick<TicketEndWrite, "ticketId" | "consumerId">,
        audit: NonNullable<TerminationContext["audit"]>,
        now: number,
        operationId: () => string,
    ): TicketTerminationIntent | undefined
    {
        const lifecycle: TicketLifecycle = new TicketLifecycle(ticket);
        if (!lifecycle.canEnd())
        {
            return undefined;
        }

        return ReturnEnvironment.prepareEnd(ticket.ticketId, ticket.consumerId, ticket, "admin_revoke", {
            expectedGeneration: ticket.generation,
            audit,
        }, now, operationId);
    }

    /**
     * Converts the Ticket lifecycle decision to a versioned termination write.
     * @param ticketId - Original Ticket identity.
     * @param consumerId - Original owner.
     * @param ticket - Snapshot used for the write predicates.
     * @param reason - Explicit termination reason, or null when the Ticket selects it.
     * @param context - Authority and write preconditions.
     * @param now - Time attributed to the write.
     * @param operationId - Generates the cleanup operation identity when needed.
     * @returns A queued close or an allocated cleanup intent.
     */
    private static prepareEnd(
        ticketId: string,
        consumerId: string,
        ticket: TicketEndTarget,
        reason: TerminalReason | null,
        context: ReturnTerminationContext,
        now: number,
        operationId: () => string,
    ): TicketTerminationIntent
    {
        if (context.expectedTicketVersion !== undefined && ticket.version !== context.expectedTicketVersion)
        {
            throw preconditionFailed("ticket_version_conflict");
        }

        let retention: unknown = context.retention;
        if (context.retainExecution === true)
        {
            if (ticket.phase === "ready")
            {
                const effective: ReturnType<typeof RetentionIntentSchema.safeParse> = RetentionIntentSchema.safeParse(
                    retention ?? ticket.acceptedRetention?.() ?? { mode: "discard" },
                );
                if (!effective.success || effective.data.mode !== "checkout")
                {
                    throw new ApplicationError("invalid_request");
                }
                // The delivered execution checkpoint capability has not been
                // qualified end to end. Do not create a save intent which would
                // promise execution state the current return route cannot provide.
                throw new ApplicationError("environment_unsupported");
            }
            // No delivered execution exists to capture. Withdrawal still closes
            // the original Ticket and only reclaims its ordinary resources.
            retention = { mode: "discard" };
        }
        const requestsRetention: boolean = retention != null &&
            !(typeof retention === "object" && "mode" in retention && retention.mode === "discard");
        if (ticket.phase !== "ready" && requestsRetention)
        {
            throw preconditionFailed("ticket_version_conflict");
        }

        const transition: TicketTerminationTransition = new TicketLifecycle({
            ticketId, phase: ticket.phase, version: ticket.version, firstUseConfirmed: ticket.firstUseConfirmed,
        }).end(reason ?? undefined);
        const write: QueuedTicketEnd = {
            ticketId, consumerId, version: transition.expectedVersion, now, reason: transition.reason,
            ...(context.audit ? { audit: context.audit } : {}),
            ...(context.completion ? { completion: context.completion } : {}),
        };

        if (transition.to === "released")
        {
            return { kind: "queued", write };
        }

        if (context.expectedGeneration !== undefined && context.expectedGeneration !== (ticket.generation ?? 0))
        {
            throw preconditionFailed("generation_conflict");
        }

        return {
            kind: "allocated",
            write: {
                ...write,
                phase: transition.from,
                ...(retention === undefined ? {} : { retention }),
                generation: ticket.generation ?? 1,
                ...(transition.expectedFirstUse === undefined ? {} : { expectedFirstUse: transition.expectedFirstUse }),
                operationId: operationId(),
                ...(context.expectedGeneration !== undefined ? { expectedGeneration: context.expectedGeneration } : {}),
            },
        };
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
