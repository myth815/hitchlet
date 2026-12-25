import { expect, it } from "vitest";
import type { AcceptedAcquireRequest, AcquireRequest } from "@hitchlet/contracts";
import { leaseDeadline } from "@hitchlet/tickets";
import {
    NoMatchingEnvironmentError,
    normalizeAcquireRequest,
    type AcquireNormalizationContext,
} from "@hitchlet/ticket-admission";

/** An authorized directory supplied by any application implementing admission. */
const context: AcquireNormalizationContext = {
    resolvedImageVersionId: "image-version",
    authorizedArchitectures: ["arm64"],
    authorizedProviders: ["tart"],
    authorizedSiteIds: ["local"],
    authorizedMachineIds: ["studio"],
    authorizedNodeIds: ["node"],
    resourceMaximums: { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 0 },
    maximumTtlSeconds: 300,
    maximumLifetimeSeconds: 180,
    queueTimeoutSeconds: 60,
    defaultQueueTimeoutSeconds: 60,
    defaultExpiryPolicyId: "return",
};

/** Resource request used to verify the package's public admission surface. */
const request: AcquireRequest = {
    image: { imageId: "image", alias: "current" },
    kind: "vm",
    guestOs: "linux",
    networkProfileId: "private-network",
    resources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
};

it("normalizes authorized scopes and enforces the accepted lease and release boundaries", testAdmissionPolicy);

/**
 * Exercises the package entry point with accepted and refused applications.
 */
function testAdmissionPolicy(): void
{
    const accepted: AcceptedAcquireRequest = normalizeAcquireRequest(request, context);
    expect(accepted).toMatchObject({
        image: { versionId: "image-version" },
        allowedArchitectures: ["arm64"],
        allowedNodeIds: ["node"],
        resources: { isolation: "virtual_machine" },
        lease: { requestedSeconds: 180, maximumTtlSeconds: 180, queueTimeoutSeconds: 60 },
    });
    expect(() => normalizeAcquireRequest({ ...request, allowedNodeIds: ["other"] }, context))
        .toThrow(NoMatchingEnvironmentError);
    expect(() => normalizeAcquireRequest({ ...request, lease: { requestedSeconds: 181 } }, context))
        .toThrow("requestedSeconds exceeds the authorized maximum");
    expect(leaseDeadline(1000, 60)).toBe(61_000);
    expect(() => leaseDeadline(Number.MAX_SAFE_INTEGER, 1)).toThrow(RangeError);
}
