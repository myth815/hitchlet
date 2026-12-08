import {
    ConsumerInputSchema,
    HITCHLET_PLATFORM_CONSUMER_ID,
    HITCHLET_PLATFORM_EXPIRY_POLICY_ID,
    HITCHLET_PLATFORM_MAX_LEASE_SECONDS,
    type HitchletPlatformConsumer,
} from "@hitchlet/contracts/admin";

/**
 * Supplies the initial Identity policy for Hitchlet's service Consumer.
 * @returns The durable principal and its default policy for a first placement.
 */
export function hitchletPlatformConsumer(): HitchletPlatformConsumer
{
    return {
        id: HITCHLET_PLATFORM_CONSUMER_ID,
        expiryPolicyName: "Hitchlet environment expiry",
        profile: ConsumerInputSchema.parse({
            name: "Hitchlet",
            kind: "service",
            role: "consumer",
            status: "active",
            authorization: { imageIds: [], nodeIds: [], networkProfileIds: [], storageProfileIds: [] },
            quota: {
                maxQueuedTickets: 10_000,
                maxActiveTickets: 10_000,
                maxLeaseTtlSeconds: HITCHLET_PLATFORM_MAX_LEASE_SECONDS,
                maxLifetimeSeconds: HITCHLET_PLATFORM_MAX_LEASE_SECONDS,
                maxResources: { cpuMillis: 1_000_000, memoryMiB: 1_048_576, scratchMiB: 1_048_576 },
                defaultExpiryPolicyId: HITCHLET_PLATFORM_EXPIRY_POLICY_ID,
            },
        }),
    };
}
