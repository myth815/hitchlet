import {
    EventDispatcher,
    type IEventSource,
} from "@differentiableai/foundation/events";

/** Committed Ticket changes that wake controller lanes in the current process. */
export enum TicketLifecycleEvent
{
    /** An accepted request is available to the scheduler. */
    Queued = "ticket.queued",
    /** Provisioning is verified and its receipt has been committed. */
    Provisioned = "ticket.ready",
    /** A committed termination can be reconciled by the cleanup lane. */
    Closing = "ticket.terminated",
}

/** Payload sent to a listener when a lifecycle event is published. */
interface TicketLifecycleNotice
{
    /** Original durable Ticket identifier. */
    readonly ticketId: string;
}

/** Event-name-to-payload mapping consumed by Foundation EventDispatcher. */
interface TicketLifecycleNotices
{
    /** Notice published when a Ticket enters the scheduling queue. */
    [TicketLifecycleEvent.Queued]: TicketLifecycleNotice;
    /** Notice published when provisioning has been verified. */
    [TicketLifecycleEvent.Provisioned]: TicketLifecycleNotice;
    /** Notice published when termination has been committed. */
    [TicketLifecycleEvent.Closing]: TicketLifecycleNotice;
}

/** Structural publication port used by Ticket lifecycle use cases. */
export interface TicketLifecycleEventSource
{
    /**
     * Publishes a committed lifecycle fact as a process-local notification.
     * @param type - Committed lifecycle fact.
     * @param ticketId - Original durable Ticket identifier.
     */
    publish(type: TicketLifecycleEvent, ticketId: string): void;
}

/** Broadcasts committed changes as hints; durable operation records stay authoritative. */
export class TicketLifecycleEvents implements IEventSource<TicketLifecycleNotices>, TicketLifecycleEventSource
{
    /** Foundation dispatcher that owns all process-local Ticket listeners. */
    private readonly dispatcher: EventDispatcher<TicketLifecycleNotices> = new EventDispatcher<TicketLifecycleNotices>();

    /**
     * Synchronous Foundation subscription entry point bound to this dispatcher.
     * @returns An event subscription function preserving the dispatcher receiver.
     */
    public readonly subscribe: IEventSource<TicketLifecycleNotices>["subscribe"] = this.dispatcher.subscribe.bind(this.dispatcher);

    /**
     * Makes an already committed Ticket change available to process-local listeners.
     * @param type - Committed lifecycle fact.
     * @param ticketId - Original durable Ticket identifier.
     */
    public publish(type: TicketLifecycleEvent, ticketId: string): void
    {
        try
        {
            this.dispatcher.dispatch(type, { ticketId });
        }
        catch (error: unknown)
        {
            // A subscriber cannot undo a committed fact. The existing scan will recover it.
            process.emitWarning(error instanceof Error ? error : String(error));
        }
    }

    /**
     * Releases process-local subscriptions when the controller stops.
     */
    public dispose(): void
    {
        this.dispatcher.dispose();
    }
}
