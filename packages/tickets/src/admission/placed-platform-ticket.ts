import { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";
import type {
    AcceptedTicketApplication,
    PlacedPlatformTicket,
} from "@hitchlet/contracts/ticket-admission";
import type { IssuedTicket } from "@hitchlet/contracts/ticket-lifecycle";
import { TicketLifecycle } from "../lifecycle/ticket-lifecycle.js";
import { leaseDeadline } from "../policy/lifecycle.js";

/** Issues and reserves a Ticket for a placement selected by a platform operator. */
export class PlatformTicketAdmission
{
    /**
     * Uses the same lifecycle and deadline policy as a queued application.
     * @param ticketId - New identity allocated for the accepted application.
     * @param consumerId - Service Consumer authorized for this placement.
     * @param input - Application validated against the selected placement.
     * @param now - Ticket acceptance time in Unix milliseconds.
     * @returns Business intent to commit with the Lease, capacity and operation.
     */
    public prepare(ticketId: string, consumerId: string, input: unknown, now: number): PlacedPlatformTicket
    {
        const application: AcceptedTicketApplication = AcceptedAcquireRequestSchema.parse(input);
        const issued: IssuedTicket = TicketLifecycle.issue(ticketId);
        if (application.lease.provisioningTimeoutSeconds === null)
        {
            throw new RangeError("Platform placement requires its authorized preparation deadline");
        }
        return {
            reservation: new TicketLifecycle(issued).reserve(),
            application,
            consumerId,
            queueDeadlineMs: application.lease.queueTimeoutSeconds === null ? null : leaseDeadline(now, application.lease.queueTimeoutSeconds),
            provisionDeadlineMs: leaseDeadline(now, application.lease.provisioningTimeoutSeconds),
        };
    }
}
