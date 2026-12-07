import { describe, expect, it } from "vitest";
import type {
    InitialLeaseWindowPort,
    LeaseUsageFacts,
    LeaseUsagePort,
    ProvisioningLeaseTerms,
} from "@hitchlet/contracts/lease-environment";
import { LeaseTiming } from "../src/lease-timing.js";

describe("LeaseTiming", () =>
{
    it("opens the original ten minute first-use window from approved lease terms", () =>
    {
        const policy: InitialLeaseWindowPort = new LeaseTiming();
        const terms: ProvisioningLeaseTerms = { requestedSeconds: 900, maximumLifetimeSeconds: 3600 };

        expect(policy.openInitialWindow(terms, 1000)).toEqual({
            starts: 1000,
            claimBy: 601000,
            expires: 901000,
            renewUntil: 3601000,
        });
        expect(policy.openInitialWindow(terms, Number.MAX_SAFE_INTEGER)).toBeUndefined();
        expect(policy.openInitialWindow({ ...terms, maximumLifetimeSeconds: 20 }, 1000)).toBeUndefined();
    });

    it("permits use after acceptance only while the lease is active and unexpired", () =>
    {
        const policy: LeaseUsagePort = new LeaseTiming();
        const lease: LeaseUsageFacts = { state: "active", claimedAtMs: 1000, expiresAtMs: 2000 };

        expect(policy.isUsable(lease, 1999)).toBe(true);
        expect(policy.isUsable(lease, 2000)).toBe(false);
        expect(policy.isUsable({ ...lease, claimedAtMs: null }, 1999)).toBe(false);
        expect(policy.isUsable({ ...lease, expiresAtMs: null }, 1999)).toBe(false);
        expect(policy.isUsable({ ...lease, claimedAtMs: NaN }, 1999)).toBe(false);
        expect(policy.isUsable({ ...lease, expiresAtMs: Infinity }, 1999)).toBe(false);
        expect(policy.isUsable({ ...lease, state: "revoking" }, 1999)).toBe(false);
    });
});
