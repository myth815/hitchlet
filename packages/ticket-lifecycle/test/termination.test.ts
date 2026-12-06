import { describe, expect, it, vi } from "vitest";
import { TicketLifecycleEvent, TicketLifecycleEvents } from "@hitchlet/ticket-lifecycle/events";
import type { TicketCommandService } from "@hitchlet/ticket-lifecycle/commands";
import {
    ReturnEnvironment,
    TicketWriteConflict,
    type AllocatedTicketEnd,
    type IdempotencyCompletionRef,
    type TicketEndTarget,
    type TicketTerminationStore,
} from "@hitchlet/ticket-lifecycle/termination";

describe("ReturnEnvironment through a database-independent store", () =>
{
    it("uses the next Ticket version after a race and publishes only after durable cleanup is recorded", async () =>
    {
        const completion: IdempotencyCompletionRef = {
            consumerId: "owner",
            routeScope: "tickets.end",
            key: "end",
            requestHash: "original",
            ticketId: "ticket",
        };
        const first: TicketEndTarget = { phase: "provisioning", version: 7, generation: 2 };
        const next: TicketEndTarget = { phase: "ready", version: 8, generation: 2 };
        const events: TicketLifecycleEvents = new TicketLifecycleEvents();
        const closing: ReturnType<typeof vi.fn<(notice: unknown) => void>> = vi.fn<(notice: unknown) => void>();
        events.subscribe(TicketLifecycleEvent.Closing, closing);
        const write: ReturnType<typeof vi.fn<TicketTerminationStore["cancelAllocated"]>> =
            vi.fn<TicketTerminationStore["cancelAllocated"]>().mockRejectedValueOnce(new TicketWriteConflict());
        const store: TicketTerminationStore = {
            cancelTarget: vi.fn<TicketTerminationStore["cancelTarget"]>().mockResolvedValueOnce(first).mockResolvedValueOnce(next),
            revokeTarget: vi.fn<TicketTerminationStore["revokeTarget"]>(),
            revocationOperator: vi.fn<TicketTerminationStore["revocationOperator"]>(),
            cancelQueued: vi.fn<TicketTerminationStore["cancelQueued"]>(),
            cancelAllocated: write,
        };
        const commands: Pick<TicketCommandService, "idempotent"> = {
            idempotent: vi.fn<TicketCommandService["idempotent"]>(),
        };
        const workflow: ReturnEnvironment = new ReturnEnvironment(store, commands, {
            now: (): number => 10,
            id: (): string => "cleanup",
            events,
        });
        await workflow.endConsumerTicket(completion.ticketId, completion.consumerId, completion);

        const committed: AllocatedTicketEnd = {
            ticketId: "ticket",
            consumerId: "owner",
            version: 8,
            phase: "ready",
            generation: 2,
            now: 10,
            reason: null,
            operationId: "cleanup",
            completion,
        };
        expect(store.cancelQueued).not.toHaveBeenCalled();
        expect(write).toHaveBeenCalledTimes(2);
        expect(write).toHaveBeenLastCalledWith(committed);
        expect(closing).toHaveBeenCalledExactlyOnceWith({ ticketId: "ticket" });
        expect(closing.mock.invocationCallOrder[0]).toBeGreaterThan(write.mock.invocationCallOrder[1]!);
    });
});
