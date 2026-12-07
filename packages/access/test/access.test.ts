import { describe, expect, it } from "vitest";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import {
    isLeaseAccessible,
    rgb565Png,
    type LeaseAccessFacts,
} from "../src/index.js";

const lease: LeaseAccessFacts = {
    phase: "ready",
    leaseState: "active",
    desiredState: "present",
    observedState: "running",
    claimedAtMs: 10,
    generation: 3,
    expiresAtMs: 500,
    networkRevoked: false,
    storageRevoked: false,
};

const permitUse: LeaseUsagePort = { isUsable: () => true };

describe("access policy", () =>
{
    it("requires a current lease and no revoked grant", () =>
    {
        expect(isLeaseAccessible(lease, 3, 499, permitUse)).toBe(true);
        expect(isLeaseAccessible(lease, 4, 499, permitUse)).toBe(false);
        expect(isLeaseAccessible(lease, 3, 499, { isUsable: () => false })).toBe(false);
        expect(
            isLeaseAccessible({ ...lease, storageRevoked: true }, 3, 499, permitUse),
        ).toBe(false);
        expect(
            isLeaseAccessible({ ...lease, claimedAtMs: null }, 3, 499, permitUse),
        ).toBe(false);
        expect(
            isLeaseAccessible({ ...lease, networkRevoked: null }, 3, 499, permitUse),
        ).toBe(false);
        expect(
            isLeaseAccessible({ ...lease, expiresAtMs: null }, 3, 499, permitUse),
        ).toBe(false);
    });

    it("converts a Hyper-V RGB565 frame to PNG", () =>
    {
        const png: Buffer = rgb565Png(Buffer.alloc(16 * 16 * 2), 16, 16);
        expect(png.subarray(0, 8)).toEqual(
            Buffer.from("89504e470d0a1a0a", "hex"),
        );
    });
});
