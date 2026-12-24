import { describe, expect, it, vi, type Mock } from "vitest";
import type {
    LeaseDesktopProtocol,
    OpenRemoteSession,
    RemoteTarget,
} from "@hitchlet/contracts";
import type { LeaseAccessContext } from "@hitchlet/contracts/lease-access";
import type { Principal } from "@hitchlet/identity";
import {
    canUseConsumerRemote,
    LeaseTargets,
    type LeaseTargetRemote,
    type LeaseTargetTicketPage,
    type LeaseTargetTickets,
    type RemoteEndpoint,
} from "../src/index.js";

const ticketA: string = "00000000-0000-4000-8000-000000000001";
const ticketB: string = "00000000-0000-4000-8000-000000000002";
const ticketC: string = "00000000-0000-4000-8000-000000000003";
const now: number = 10_000;

const tenant: Principal = {
    consumerId: "consumer",
    principalId: "principal",
    consumerStatus: "active",
    role: "consumer",
    scopes: ["tickets:write"],
    source: "session",
    csrfHash: "csrf",
};

/** Options controlling one tenant lease access fixture. */
interface ContextOptions
{
    /** Access protocol in the accepted request. */
    protocol?: "ssh" | "rdp" | "vnc" | "none";
    /** Execution backend selected by the lease. */
    executionMode?: string;
    /** Whether the lease has access secret material. */
    accessSecretRef?: string | null;
    /** Whether network access was revoked. */
    networkRevoked?: boolean;
    /** Delivered endpoint facts, or null when delivery is invalid. */
    delivery?: unknown;
}

/**
 * Builds one owner-scoped lease context for target judgment tests.
 * @param options - Protocol, execution and delivery overrides.
 * @returns Current lease context fixture.
 */
function leaseContext(options: ContextOptions = {}): LeaseAccessContext
{
    const protocol: "ssh" | "rdp" | "vnc" | "none" = options.protocol ?? "ssh";
    const delivery: unknown =
        options.delivery === undefined
            ? {
                  host: "192.0.2.10",
                  port: 2022,
                  username: "tenant",
                  hostKeyFingerprint: "SHA256:fixture",
              }
            : options.delivery;
    return {
        leaseId: "lease",
        leaseVersion: 1,
        executionMode: options.executionMode ?? "docker",
        accessSecretRef:
            options.accessSecretRef === undefined
                ? "secret-access"
                : options.accessSecretRef,
        facts: {
            phase: "ready",
            leaseState: "active",
            desiredState: "present",
            observedState: "running",
            claimedAtMs: now,
            generation: 2,
            expiresAtMs: now + 60_000,
            networkRevoked: options.networkRevoked ?? false,
            storageRevoked: false,
        },
        readAcceptedRequest: (): unknown => ({
            image: { versionId: ticketA },
            resources: {
                request: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1024 },
                limit: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1024 },
                scratchEnforcement: "best_effort",
                isolation: "shared_kernel",
                accelerators: [],
            },
            networkProfileId: ticketA,
            kind: "container",
            allowedArchitectures: ["amd64"],
            allowedProviders: ["docker"],
            locality: "local_only",
            siteIds: ["lab"],
            requiredLabels: {},
            requiredCapabilities: [],
            storage: [],
            access: { protocol },
            lease: {
                requestedSeconds: 900,
                maximumLifetimeSeconds: 86400,
                queueTimeoutSeconds: 1800,
                provisioningTimeoutSeconds: 1200,
                expiryPolicyId: ticketA,
                maximumTtlSeconds: 900,
            },
            labels: {},
        }),
        readDeliveryAccess: (): unknown => delivery,
    };
}

describe("tenant lease delivery targets", () =>
{
    it("only permits active non-viewer consumers with ticket write access", () =>
    {
        expect(canUseConsumerRemote(tenant)).toBe(true);
        expect(canUseConsumerRemote({ ...tenant, role: "viewer" })).toBe(false);
        expect(canUseConsumerRemote({ ...tenant, scopes: [] })).toBe(false);
        expect(
            canUseConsumerRemote({ ...tenant, consumerStatus: "suspended" }),
        ).toBe(false);
    });

    it("pages ready Tickets and combines managed and delivered protocols", async () =>
    {
        const ticketQueries: Mock<LeaseTargetTickets["list"]> =
            vi.fn<LeaseTargetTickets["list"]>()
                .mockResolvedValueOnce({
                    items: [{ id: ticketA }, { id: ticketB }],
                    nextCursor: "next-page",
                })
                .mockResolvedValueOnce({
                    items: [{ id: ticketC }],
                    nextCursor: null,
                });
        const contexts: Readonly<Record<string, LeaseAccessContext | undefined>> = {
            [ticketA]: leaseContext({ protocol: "ssh" }),
            [ticketB]: undefined,
            [ticketC]: leaseContext({ protocol: "vnc" }),
        };
        const remote: LeaseTargetRemote = {
            available: async (
                _owner: string,
                ticket: string,
            ): Promise<readonly LeaseDesktopProtocol[]> =>
                ticket === ticketA ? ["vnc"] : [],
            endpoint: async (): Promise<RemoteEndpoint | undefined> => undefined,
        };
        const targets: LeaseTargets = new LeaseTargets({
            tickets: { list: ticketQueries },
            leases: {
                readLeaseAccessContext: async (
                    ticketId: string,
                ): Promise<LeaseAccessContext | undefined> =>
                    contexts[ticketId],
            },
            hasLeaseSecrets: true,
            remote,
            now: () => now,
        });
        const listed: RemoteTarget[] = await targets.list(tenant);
        expect(ticketQueries).toHaveBeenNthCalledWith(1, "consumer", {
            phase: "ready",
            limit: 100,
            cursor: undefined,
        });
        expect(ticketQueries).toHaveBeenNthCalledWith(2, "consumer", {
            phase: "ready",
            limit: 100,
            cursor: "next-page",
        });
        expect(listed).toEqual([
            {
                kind: "lease",
                id: ticketA,
                name: "Ticket " + ticketA.slice(0, 8),
                protocols: ["vnc", "ssh"],
            },
            {
                kind: "lease",
                id: ticketC,
                name: "Ticket " + ticketC.slice(0, 8),
                protocols: ["vnc"],
            },
        ]);
        expect(
            await new LeaseTargets({
                tickets: { list: ticketQueries },
                leases: { readLeaseAccessContext: async () => undefined },
                hasLeaseSecrets: true,
            }).list({ ...tenant, role: "viewer" }),
        ).toEqual([]);
    });

    it("prefers a managed endpoint and otherwise preserves the delivered lease endpoint", async () =>
    {
        const managed: RemoteEndpoint = {
            host: "localhost",
            port: 25900,
            binding: "managed-secret",
            generation: 2,
            username: "ubuntu",
        };
        const endpoint: Mock<LeaseTargetRemote["endpoint"]> =
            vi.fn<LeaseTargetRemote["endpoint"]>()
            .mockResolvedValueOnce(managed)
            .mockResolvedValue(undefined);
        const remote: LeaseTargetRemote = {
            available: async (): Promise<readonly LeaseDesktopProtocol[]> => [],
            endpoint,
        };
        const targets: LeaseTargets = new LeaseTargets({
            tickets: { list: async () => ({ items: [], nextCursor: null }) },
            leases: {
                readLeaseAccessContext: async (): Promise<LeaseAccessContext | undefined> =>
                    leaseContext({ protocol: "ssh" }),
            },
            hasLeaseSecrets: true,
            remote,
            now: () => now,
        });
        const leaseInput: OpenRemoteSession = {
            kind: "lease",
            id: ticketA,
            protocol: "ssh",
        };
        expect(await targets.resolve(tenant, leaseInput)).toEqual(managed);
        expect(endpoint).toHaveBeenCalledWith(
            "consumer",
            ticketA,
            "ssh",
            undefined,
        );
        expect(await targets.resolve(tenant, leaseInput)).toEqual({
            host: "192.0.2.10",
            port: 2022,
            binding: "lease",
            generation: 2,
            username: "tenant",
            hostKeyFingerprint: "SHA256:fixture",
        });
        expect(
            await targets.resolve(tenant, {
                ...leaseInput,
                protocol: "rdp",
            }),
        ).toBeUndefined();
        expect(
            await targets.resolve(tenant, {
                ...leaseInput,
                protocol: "vnc",
                desktop: "xfce",
            }),
        ).toBeUndefined();
        expect(
            await targets.resolve(tenant, {
                kind: "device",
                id: ticketA,
                protocol: "ssh",
            }),
        ).toBeUndefined();
        expect(endpoint).toHaveBeenCalledTimes(3);
    });

    it("requires current authorization, secrets and delivery facts for each protocol", async () =>
    {
        const contexts: Readonly<Record<string, LeaseAccessContext | undefined>> = {
            [ticketA]: leaseContext({ protocol: "vnc" }),
            [ticketB]: leaseContext({
                protocol: "vnc",
                executionMode: "tart",
            }),
            [ticketC]: leaseContext({ protocol: "ssh", accessSecretRef: null }),
            "revoked": leaseContext({ networkRevoked: true }),
        };
        const leaseReader: LeaseTargetTickets["list"] = async () => ({
            items: [],
            nextCursor: null,
        });
        const targets: LeaseTargets = new LeaseTargets({
            tickets: { list: leaseReader },
            leases: {
                readLeaseAccessContext: async (
                    ticketId: string,
                ): Promise<LeaseAccessContext | undefined> =>
                    contexts[ticketId],
            },
            hasLeaseSecrets: true,
            now: () => now,
        });
        const vncInput: OpenRemoteSession = {
            kind: "lease",
            id: ticketA,
            protocol: "vnc",
        };
        expect(await targets.resolve(tenant, vncInput)).toMatchObject({
            binding: "lease",
            generation: 2,
        });
        expect(
            await targets.resolve(tenant, {
                ...vncInput,
                id: ticketB,
            }),
        ).toBeUndefined();
        expect(
            await targets.resolve(tenant, {
                kind: "lease",
                id: ticketC,
                protocol: "ssh",
            }),
        ).toBeUndefined();
        expect(
            await targets.resolve(tenant, {
                kind: "lease",
                id: "revoked",
                protocol: "ssh",
            }),
        ).toBeUndefined();
        expect(
            await new LeaseTargets({
                tickets: { list: leaseReader },
                leases: {
                    readLeaseAccessContext: async (): Promise<LeaseAccessContext> =>
                        leaseContext({ protocol: "ssh" }),
                },
                hasLeaseSecrets: false,
                now: () => now,
            }).resolve(tenant, {
                kind: "lease",
                id: ticketA,
                protocol: "ssh",
            }),
        ).toBeUndefined();
    });
});
