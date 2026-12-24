import { describe, expect, it } from "vitest";
import {
    AcquireRequestSchema,
    AcceptedAcquireRequestSchema,
    TicketPlacementViewSchema,
    type AcceptedAcquireRequest,
    type AcquireRequest,
    type LeaseRequest,
    type ResourceContract,
} from "@hitchlet/contracts";
import {
    normalizeAcquireRequest,
    type AcquireNormalizationContext,
} from "../src/index.js";

/** Mutable labels fixture used to prove caller data is detached. */
interface MutableLabels extends Record<string, string>
{
    /** Label value changed after normalization. */
    purpose: string;
}

/** Mutable storage fixture used to prove caller data is detached. */
interface MutableStorageRequest
{
    /** Authorized storage profile identifier. */
    storageProfileId: string;
    /** Requested authorized subpath. */
    authorizedSubpath: string;
    /** Mount path inside the environment. */
    mountPath: string;
    /** Requested mount access mode. */
    mode: "read_only" | "read_write";
}

const id: string = "00000000-0000-4000-8000-000000000001";
const request: AcquireRequest = {
    image: { versionId: id },
    networkProfileId: id,
    resources: { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 0 },
};
const context: AcquireNormalizationContext = {
    resolvedImageVersionId: id,
    authorizedArchitectures: ["amd64", "arm64"],
    authorizedProviders: ["docker"],
    authorizedSiteIds: [id],
    authorizedMachineIds: [id],
    authorizedNodeIds: [id],
    resourceMaximums: { cpuMillis: 4000, memoryMiB: 4096, scratchMiB: 8192 },
    maximumTtlSeconds: 3600,
    maximumLifetimeSeconds: 7200,
    queueTimeoutSeconds: 600,
    provisioningTimeoutSeconds: 300,
    defaultExpiryPolicyId: id,
};

describe("pure admission normalization", () =>
{
    it("does not add deadlines when neither the consumer nor the installation requests them", () =>
    {
        const {
            queueTimeoutSeconds: _queue,
            provisioningTimeoutSeconds: _provision,
            ...withoutLimits
        }: AcquireNormalizationContext = context;
        expect(normalizeAcquireRequest(request, withoutLimits).lease).toMatchObject(
            { queueTimeoutSeconds: null, provisioningTimeoutSeconds: null },
        );
        const longerLease: LeaseRequest = {
            queueTimeoutSeconds: 3600,
            provisioningTimeoutSeconds: 2400,
        };
        const longer: AcquireRequest = {
            ...request,
            lease: longerLease,
        };
        expect(
            normalizeAcquireRequest(
                AcquireRequestSchema.parse(longer) as unknown as AcquireRequest,
                withoutLimits,
            ).lease,
        ).toMatchObject(longerLease);
        expect(() => normalizeAcquireRequest(longer, context)).toThrow(
            "queueTimeoutSeconds exceeds the authorized maximum",
        );
        expect(() =>
            normalizeAcquireRequest(
                { ...request, lease: { provisioningTimeoutSeconds: 301 } },
                context,
            ),
        ).toThrow("provisioningTimeoutSeconds exceeds the authorized maximum");
        expect(() =>
            AcquireRequestSchema.parse({
                ...request,
                lease: { provisioningTimeoutSeconds: 86401 },
            }),
        ).toThrow();
    });
    it("freezes defaults and accepted policy across later configuration changes", () =>
    {
        const accepted: AcceptedAcquireRequest = normalizeAcquireRequest(request, context);
        expect(accepted.kind).toBe("container");
        expect(accepted.resources.isolation).toBe("shared_kernel");
        expect(accepted.resources.scratchEnforcement).toBe("best_effort");
        expect(accepted.lease).toEqual({
            requestedSeconds: 900,
            maximumLifetimeSeconds: 7200,
            queueTimeoutSeconds: null,
            provisioningTimeoutSeconds: 300,
            expiryPolicyId: id,
            maximumTtlSeconds: 3600,
        });
        const changed: AcquireNormalizationContext = {
            ...context,
            maximumTtlSeconds: 120,
            defaultExpiryPolicyId: "00000000-0000-4000-8000-000000000002",
        };
        expect(accepted.lease.maximumTtlSeconds).toBe(3600);
        expect(
            normalizeAcquireRequest(request, changed).lease.maximumTtlSeconds,
        ).toBe(120);
    });

    it("accepts a per-request deadline on a consumer that can wait indefinitely", () =>
    {
        const unbounded: AcquireNormalizationContext = {
            ...context,
            defaultQueueTimeoutSeconds: null,
        };
        const accepted: AcceptedAcquireRequest = normalizeAcquireRequest(
            request,
            unbounded,
        );
        expect(
            AcceptedAcquireRequestSchema.parse(accepted).lease.queueTimeoutSeconds,
        ).toBeNull();
        expect(
            normalizeAcquireRequest(
                { ...request, lease: { queueTimeoutSeconds: 120 } },
                unbounded,
            ).lease.queueTimeoutSeconds,
        ).toBe(120);
    });

    it("validates which capacity reservations can use different execution limits", () =>
    {
        const limits: ResourceContract["limit"] = {
            cpuMillis: 1600,
            memoryMiB: 2048,
            scratchMiB: 0,
        };
        const container: AcquireRequest = {
            ...request,
            resources: { ...request.resources, limits },
        };
        expect(
            normalizeAcquireRequest(
                AcquireRequestSchema.parse(container) as unknown as AcquireRequest,
                context,
            ).resources,
        ).toMatchObject({
            request: request.resources,
            limit: limits,
        });
        expect(() =>
            normalizeAcquireRequest({ ...container, kind: "vm" }, context),
        ).toThrow("Virtual machine limits must equal the reservation");
        for (const [override, message] of [
            [{ cpuMillis: 500 }, "cpuMillis limit must cover the reservation"],
            [{ memoryMiB: 8192 }, "memoryMiB exceeds the authorized maximum"],
            [{ scratchMiB: 1 }, "scratchMiB limit must equal the reservation"],
        ] as const)
        {
            expect(() =>
                normalizeAcquireRequest(
                    {
                        ...container,
                        resources: {
                            ...container.resources,
                            limits: { ...limits, ...override },
                        },
                    },
                    context,
                ),
            ).toThrow(message);
        }
    });

    it("rejects policy overruns and never widens authorized scopes", () =>
    {
        const narrowed: AcceptedAcquireRequest = normalizeAcquireRequest(
            {
                ...request,
                allowedNodeIds: [id, "00000000-0000-4000-8000-000000000002"],
            },
            context,
        );
        expect(narrowed.allowedNodeIds).toEqual([id]);
        expect(() =>
            normalizeAcquireRequest(
                {
                    ...request,
                    allowedNodeIds: ["00000000-0000-4000-8000-000000000002"],
                },
                context,
            ),
        ).toThrow(RangeError);
        expect(() =>
            normalizeAcquireRequest(request, { ...context, authorizedNodeIds: [] }),
        ).toThrow(RangeError);
        expect(() =>
            normalizeAcquireRequest(
                { ...request, resources: { ...request.resources, cpuMillis: 5000 } },
                context,
            ),
        ).toThrow(RangeError);
        expect(() =>
            normalizeAcquireRequest(
                { ...request, lease: { requestedSeconds: 3601 } },
                context,
            ),
        ).toThrow(RangeError);
        expect(() =>
            normalizeAcquireRequest(
                { ...request, lease: { maximumLifetimeSeconds: 7201 } },
                context,
            ),
        ).toThrow(RangeError);
    });

    it("freezes a Docker CPU ceiling and an independent memory growth budget", () =>
    {
        const elastic: AcquireRequest = AcquireRequestSchema.parse({
            ...request,
            resources: {
                ...request.resources,
                cpuLimitMillis: 5000,
                memoryLimitMiB: 2048,
            },
        }) as unknown as AcquireRequest;
        expect(normalizeAcquireRequest(elastic, context).resources).toMatchObject({
            request: { cpuMillis: 1000, memoryMiB: 512 },
            limit: { cpuMillis: 5000, memoryMiB: 512 },
            memoryCeilingMiB: 2048,
        });
        expect(() =>
            normalizeAcquireRequest({ ...elastic, kind: "vm" }, context),
        ).toThrow();
        expect(() =>
            normalizeAcquireRequest(
                {
                    ...elastic,
                    resources: { ...elastic.resources, memoryLimitMiB: 256 },
                },
                context,
            ),
        ).toThrow("An execution ceiling cannot be below the initial request");
    });

    it("copies nested caller data into the accepted snapshot", () =>
    {
        const features: string[] = ["avx2"];
        const labels: MutableLabels = { purpose: "build" };
        const storage: MutableStorageRequest[] = [
            {
                storageProfileId: id,
                authorizedSubpath: "work",
                mountPath: "/work",
                mode: "read_write",
            },
        ];
        const accepted: AcceptedAcquireRequest = normalizeAcquireRequest(
            {
                ...request,
                resources: {
                    ...request.resources,
                    accelerators: [{ api: "cuda", requiredFeatures: features }],
                },
                labels,
                storage,
            },
            context,
        );
        features.push("mutated");
        labels.purpose = "changed";
        storage[0]!.authorizedSubpath = "changed";
        expect(accepted.resources.accelerators[0]?.requiredFeatures).toEqual([
            "avx2",
        ]);
        expect(accepted.labels).toEqual({ purpose: "build" });
        expect(accepted.storage[0]?.authorizedSubpath).toBe("work");
    });
});

it("treats guest OS independently of architecture and keeps legacy contracts readable", () =>
{
    const parsed: AcquireRequest = AcquireRequestSchema.parse({
        ...request,
        guestOs: "linux",
        allowedArchitectures: ["arm64"],
    }) as unknown as AcquireRequest;
    expect(parsed.guestOs).toBe("linux");
    const accepted: AcceptedAcquireRequest = normalizeAcquireRequest(
        { ...request, guestOs: "linux" },
        context,
    );
    expect(AcceptedAcquireRequestSchema.parse(accepted).guestOs).toBe("linux");
    expect(
        AcceptedAcquireRequestSchema.parse(
            normalizeAcquireRequest(request, context),
        ).guestOs,
    ).toBeUndefined();
    const oldPlacement: Record<string, string> = {
        machineId: id,
        nodeId: id,
        provider: "docker",
        architecture: "arm64",
        imageArtifactId: id,
    };
    expect(TicketPlacementViewSchema.parse(oldPlacement).guestOs).toBeUndefined();
    expect(
        TicketPlacementViewSchema.parse({ ...oldPlacement, guestOs: "linux" })
            .guestOs,
    ).toBe("linux");
});
