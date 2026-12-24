import { describe, expect, it } from "vitest";
import type { LeaseAccessContext } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import {
    issueLeaseAccessGrant,
    LeaseAccessIssueError,
    type LeaseAccessConfirmation,
    type LeaseAccessGrant,
    type LeaseAccessIdempotency,
} from "../src/index.js";

const ticketId: string = "00000000-0000-4000-8000-000000000001";
const leaseId: string = "00000000-0000-4000-8000-000000000002";
const now: number = 10_000;
const usage: LeaseUsagePort = { isUsable: () => true };

/** Options controlling one lease access context fixture. */
interface ContextOptions
{
    /** Access protocol in the accepted request. */
    protocol?: "ssh" | "vnc";
    /** Whether the lease was revoked. */
    revoked?: boolean;
}

/**
 * Builds one active lease access context for issuance tests.
 * @param options - Protocol and revocation overrides.
 * @returns Current owner-scoped lease context.
 */
function leaseContext(options: ContextOptions = {}): LeaseAccessContext
{
    const protocol: "ssh" | "vnc" = options.protocol ?? "ssh";
    return {
        leaseId,
        leaseVersion: 1,
        executionMode: "docker",
        accessSecretRef: "secret-access",
        facts: {
            phase: "ready",
            leaseState: "active",
            desiredState: "present",
            observedState: "running",
            claimedAtMs: now,
            generation: 1,
            expiresAtMs: now + 60_000,
            networkRevoked: options.revoked ?? false,
            storageRevoked: false,
        },
        readAcceptedRequest: (): unknown => ({
            image: { versionId: ticketId },
            resources: {
                request: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1024 },
                limit: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1024 },
                scratchEnforcement: "best_effort",
                isolation: "shared_kernel",
                accelerators: [],
            },
            networkProfileId: ticketId,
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
                expiryPolicyId: ticketId,
                maximumTtlSeconds: 900,
            },
            labels: {},
        }),
        readDeliveryAccess: (): unknown => ({
            host: "192.0.2.10",
            port: 2022,
            username: "tenant",
            hostKeyFingerprint: "SHA256:fixture",
        }),
    };
}

/** In-memory idempotency ledger keyed by consumer, scope and request key. */
class TestIdempotency implements LeaseAccessIdempotency
{
    /** Reservation hashes by owner-scoped key. */
    private readonly hashes: Map<string, string> = new Map<string, string>();
    /** Last confirmed receipt, when confirmation was requested. */
    public confirmation: LeaseAccessConfirmation | undefined;
    /** Whether confirmation succeeds. */
    public confirmResult: boolean = true;

    /**
     * Reserves the first hash for each owner-scoped key.
     * @param input - Consumer, scope, key and canonical request hash.
     * @returns Hash bound to that key.
     */
    public async reserve(
        input: Parameters<LeaseAccessIdempotency["reserve"]>[0],
    ): ReturnType<LeaseAccessIdempotency["reserve"]>
    {
        const key: string = JSON.stringify([
            input.consumerId,
            input.scope,
            input.key,
        ]);
        const existing: string | undefined = this.hashes.get(key);
        if (existing !== undefined)
        {
            return { requestHash: existing };
        }
        this.hashes.set(key, input.hash);
        return { requestHash: input.hash };
    }

    /**
     * Records the safe receipt when the fixture permits confirmation.
     * @param input - Authorized lease and delivered endpoint facts.
     * @returns Whether the grant was confirmed.
     */
    public async confirm(input: LeaseAccessConfirmation): Promise<boolean>
    {
        if (!this.confirmResult)
        {
            return false;
        }
        this.confirmation = input;
        return true;
    }
}

describe("lease access grant issuance", () =>
{
    it("reads the original secret and confirms the owner-scoped endpoint receipt", async () =>
    {
        const idempotency: TestIdempotency = new TestIdempotency();
        const secrets: string[] = [];
        const grant: LeaseAccessGrant = await issueLeaseAccessGrant(
            {
                usage,
                idempotency,
                readLeaseAccessContext: async (): Promise<LeaseAccessContext> =>
                    leaseContext(),
                readPrivateKey: async (ref: string): Promise<string> =>
                {
                    secrets.push(ref);
                    return "private-key";
                },
                readVncPassword: async (): Promise<string> => "unused-password",
            },
            {
                consumerId: "consumer",
                ticketId,
                key: "same-key",
                generation: 1,
                now: () => now,
            },
        );
        expect(grant).toMatchObject({
            ticketId,
            leaseId,
            leaseVersion: 1,
            generation: 1,
            access: {
                protocol: "ssh",
                host: "192.0.2.10",
                port: 2022,
                username: "tenant",
                hostKeyFingerprint: "SHA256:fixture",
            },
            authentication: {
                kind: "ephemeral_private_key",
                privateKey: "private-key",
            },
        });
        expect(secrets).toEqual(["secret-access"]);
        expect(idempotency.confirmation).toMatchObject({
            scope: "tickets.access",
            key: "same-key",
            status: 200,
            endpoint: {
                host: "192.0.2.10",
                port: 2022,
                username: "tenant",
                hostKeyFingerprint: "SHA256:fixture",
            },
        });
        await expect(
            issueLeaseAccessGrant(
                {
                    usage,
                    idempotency,
                    readLeaseAccessContext: async (): Promise<LeaseAccessContext> =>
                        leaseContext(),
                    readPrivateKey: async (): Promise<string> => "private-key",
                },
                {
                    consumerId: "consumer",
                    ticketId,
                    key: "same-key",
                    generation: 2,
                    now: () => now,
                },
            ),
        ).rejects.toMatchObject({ code: "idempotency_key_reused" });
    });

    it("maps revoked and unconfirmed grants to stable access errors", async () =>
    {
        const idempotency: TestIdempotency = new TestIdempotency();
        const ports: Parameters<typeof issueLeaseAccessGrant>[0] = {
            usage,
            idempotency,
            readLeaseAccessContext: async (): Promise<LeaseAccessContext> =>
                leaseContext({ revoked: true }),
            readPrivateKey: async (): Promise<string> => "private-key",
        };
        await expect(
            issueLeaseAccessGrant(ports, {
                consumerId: "consumer",
                ticketId,
                key: "revoked-key",
                generation: 1,
                now: () => now,
            }),
        ).rejects.toMatchObject({ code: "profile_grant_revoked" });
        idempotency.confirmResult = false;
        await expect(
            issueLeaseAccessGrant(
                {
                    ...ports,
                    readLeaseAccessContext: async (): Promise<LeaseAccessContext> =>
                        leaseContext(),
                },
                {
                    consumerId: "consumer",
                    ticketId,
                    key: "unconfirmed-key",
                    generation: 1,
                    now: () => now,
                },
            ),
        ).rejects.toBeInstanceOf(LeaseAccessIssueError);
    });
});
