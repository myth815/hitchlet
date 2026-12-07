import { TicketLifecycleAction, type TicketPhase } from "@hitchlet/contracts/ticket-lifecycle";
import { TicketLifecycle } from "@hitchlet/tickets";
import { describe, expect, it } from "vitest";

describe("TicketLifecycle", () =>
{
    it("fences issue, placement, delivery and return to their legal phases and revisions", () =>
    {
        expect(TicketLifecycle.issue("ticket")).toEqual({
            action: TicketLifecycleAction.Issue, ticketId: "ticket", phase: "queued", version: 1,
        });
        expect(new TicketLifecycle({ ticketId: "ticket", phase: "queued", version: 1 }).reserve()).toEqual({
            action: TicketLifecycleAction.Reserve, ticketId: "ticket", from: "queued", to: "reserved", expectedVersion: 1,
        });
        expect(new TicketLifecycle({ ticketId: "ticket", phase: "reserved", version: 2 }).beginProvisioning()).toEqual({
            action: TicketLifecycleAction.BeginProvisioning, ticketId: "ticket", from: "reserved", to: "provisioning", expectedVersion: 2,
        });
        expect(new TicketLifecycle({ ticketId: "ticket", phase: "provisioning", version: 3 }).confirmDelivery()).toEqual({
            action: TicketLifecycleAction.ConfirmDelivery, ticketId: "ticket", from: "provisioning", to: "ready", expectedVersion: 3,
        });
        expect(new TicketLifecycle({ ticketId: "ticket", phase: "releasing", version: 5 }).confirmReturn()).toEqual({
            action: TicketLifecycleAction.ConfirmReturn, ticketId: "ticket", from: "releasing", to: "released", expectedVersion: 5,
        });
        expect(() => new TicketLifecycle({ ticketId: "ticket", phase: "reserved", version: 2 }).confirmDelivery()).toThrow("requires provisioning");
        expect(() => new TicketLifecycle({ ticketId: "ticket", phase: "ready", version: 4 }).confirmReturn()).toThrow("requires releasing");
        expect(() => new TicketLifecycle({ ticketId: "ticket", phase: "released", version: 6 }).expire()).toThrow("already has a terminal decision");
    });

    it("distinguishes withdrawal, return and expiry using current first-use facts", () =>
    {
        const queued: TicketLifecycle = new TicketLifecycle({ ticketId: "ticket", phase: "queued", version: 1 });
        expect(queued.end()).toMatchObject({ action: TicketLifecycleAction.End, to: "released", reason: "consumer_cancel" });
        expect(queued.expire()).toMatchObject({ action: TicketLifecycleAction.Expire, to: "released", reason: "queue_timeout" });
        const reserved: TicketLifecycle = new TicketLifecycle({ ticketId: "ticket", phase: "reserved", version: 2 });
        expect(reserved.expire()).toMatchObject({ to: "releasing", reason: "provision_timeout" });

        const unclaimed: TicketLifecycle = new TicketLifecycle({ ticketId: "ticket", phase: "ready", version: 4, firstUseConfirmed: false });
        expect(unclaimed.end()).toMatchObject({ to: "releasing", reason: "consumer_cancel", expectedFirstUse: false });
        expect(unclaimed.expire()).toMatchObject({ to: "releasing", reason: "unclaimed_timeout", expectedFirstUse: false });

        const claimed: TicketLifecycle = new TicketLifecycle({ ticketId: "ticket", phase: "ready", version: 4, firstUseConfirmed: true });
        expect(claimed.end()).toMatchObject({ to: "releasing", reason: "consumer_release", expectedFirstUse: true });
        expect(claimed.expire()).toMatchObject({ to: "releasing", reason: "lease_expired", expectedFirstUse: true });
        expect(claimed.end("admin_revoke")).not.toHaveProperty("expectedFirstUse");
    });

    it("answers whether a first terminal action remains legal", () =>
    {
        expect(new TicketLifecycle({ ticketId: "ticket", phase: "queued", version: 1 }).canEnd()).toBe(true);
        expect(new TicketLifecycle({ ticketId: "ticket", phase: "releasing", version: 2 }).canEnd()).toBe(false);
        expect(new TicketLifecycle({ ticketId: "ticket", phase: "released", version: 3 }).canEnd()).toBe(false);
    });

    it("projects progress without treating physical delivery or failed cleanup as usable service", () =>
    {
        const ready: TicketLifecycle = new TicketLifecycle({ ticketId: "ticket", phase: "ready", version: 4, firstUseConfirmed: false });
        expect(ready.consumerProgress(false)).toEqual({ status: "pending", progress: "preparing" });
        expect(ready.consumerProgress(true)).toEqual({ status: "ready" });

        const failure: "resource_lost" = "resource_lost";
        const closing: TicketPhase = "releasing";
        const returning: TicketLifecycle = new TicketLifecycle({ ticketId: "ticket", phase: closing, version: 5, terminalReason: failure });
        expect(returning.consumerProgress(false)).toEqual({ status: "closing", reason: failure });
        const released: TicketLifecycle = new TicketLifecycle({ ticketId: "ticket", phase: "released", version: 6, terminalReason: failure });
        expect(released.consumerProgress(false)).toEqual({ status: "failed", reason: failure });
    });
});
