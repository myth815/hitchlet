import { describe, expect, it } from "vitest";
import {
    EnvironmentLifecycleAction,
    type EnvironmentActionTarget,
    type EnvironmentLifecycleFacts,
} from "@hitchlet/contracts/environment-lifecycle";
import { Environment } from "@hitchlet/environments";

const original: EnvironmentActionTarget = {
    allocationId: "allocation",
    generation: 2,
    controlVersion: 3,
};
const reserved: EnvironmentLifecycleFacts = {
    ...original,
    desiredState: "present",
    observedState: "unknown",
    cleanupStatus: "pending",
    drainRequested: false,
    deliveryVerified: false,
    cleanupRunning: false,
};
const delivered: EnvironmentLifecycleFacts = {
    ...reserved,
    observedState: "running",
    cleanupStatus: "running",
    deliveryVerified: true,
};

describe("Environment lifecycle", () =>
{
    it("keeps preparation, committed delivery, technical availability, and return separate", () =>
    {
        expect(new Environment(reserved).status()).toEqual({
            phase: "preparing", availability: "not_ready", returnProgress: "not_requested",
        });
        expect(new Environment(delivered).status()).toEqual({
            phase: "delivered", availability: "available", returnProgress: "not_requested",
        });
        expect(new Environment({ ...delivered, observedState: "unknown" }).status()).toEqual({
            phase: "delivered", availability: "unknown", returnProgress: "not_requested",
        });
        expect(new Environment({ ...delivered, drainRequested: true }).status()).toEqual({
            phase: "draining", availability: "available", returnProgress: "pending",
        });
    });

    it("reports return blocked separately from verified absence and released capacity", () =>
    {
        const reclaiming: EnvironmentLifecycleFacts = { ...delivered, desiredState: "absent" };
        expect(new Environment(reclaiming).status()).toEqual({
            phase: "reclaiming", availability: "unavailable", returnProgress: "pending",
        });
        expect(new Environment({ ...reclaiming, cleanupRunning: true }).status().returnProgress).toBe("running");
        expect(new Environment({ ...reclaiming, cleanupStatus: "blocked" }).status().returnProgress).toBe("blocked");
        expect(new Environment({ ...reclaiming, observedState: "absent" }).status().phase).toBe("reclaiming");
        expect(new Environment({ ...reclaiming, observedState: "absent", cleanupStatus: "complete" }).status().phase).toBe("released");
    });

    it("accepts only actions for the original generation and current control intent", () =>
    {
        const preparing: Environment = new Environment(reserved);
        expect(preparing.allows(EnvironmentLifecycleAction.BeginProvisioning, original)).toBe(true);
        expect(preparing.allows(EnvironmentLifecycleAction.ConfirmDelivery, { ...original, generation: 5 })).toBe(false);
        expect(preparing.allows(EnvironmentLifecycleAction.Reclaim, original)).toBe(false);

        const reclaiming: Environment = new Environment({ ...delivered, desiredState: "absent", controlVersion: 4 });
        expect(reclaiming.allows(EnvironmentLifecycleAction.ConfirmReturn, original)).toBe(false);
        expect(reclaiming.allows(EnvironmentLifecycleAction.ConfirmReturn, { ...original, controlVersion: 4 })).toBe(true);
        expect(reclaiming.allows(EnvironmentLifecycleAction.ConfirmDelivery, { ...original, controlVersion: 4 })).toBe(false);
    });
});
