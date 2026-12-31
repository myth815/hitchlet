import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
    CleanupProofIdentitySchema as Identity,
    CleanupProofObjectSchema,
    CleanupProofRuntimeSchema as Runtime,
    PreReadyTicketCleanupProofSchema,
    type CleanupProofQuery,
    type PreReadyTicketCleanupProof,
} from "@hitchlet/contracts";
import {
    checkoutVolumeCreateEffectKey,
    containerGroupFromRequirements,
    isCheckoutVolumeCreateEffectKey,
    type CheckoutVolumeCreateEffectKey,
    type ContainerGroup,
} from "@hitchlet/contracts/internal";
import type { PreReadyTicketCleanupFacts, TicketProofStore } from "@hitchlet/contracts/ticket-proof";
import { ApplicationError } from "@hitchlet/contracts/application-errors";

/** Original tenant identity included in a durable execution record. */
type ProofIdentity = z.output<typeof Identity>;

const ObjectRecord: z.ZodObject<Omit<typeof CleanupProofObjectSchema.shape, "kind"> & {
    /** Only container resources participate in this create journal. */
    kind: z.ZodEnum<Record<"container", "container"> & Record<"volume", "volume"> & Record<"network_policy", "network_policy">>;
}> = CleanupProofObjectSchema.extend({
    kind: z.enum(["container", "volume", "network_policy"]),
});
const Receipt: typeof PreReadyTicketCleanupProofSchema.shape.receipts.element =
    PreReadyTicketCleanupProofSchema.shape.receipts.element;

/** Native object recorded by the execution provider. */
type ProofObject = z.output<typeof ObjectRecord>;

/** Resource identifier and kind used to compare evidence sets. */
type ResourceKey = Pick<ProofObject, "id" | "kind">;

/** Public projection of an effect from the original create journal. */
type PublishedEffect = PreReadyTicketCleanupProof["createJournal"]["effects"][number];

/** Observed create journal effect with its durable evidence. */
type ObservedEffect = PublishedEffect & Record<"name", string> & Record<"state", "observed"> &
    Record<"requestedAt" | "observedAt", number>;

/** Provider receipt for a verified absent resource. */
type CleanupReceipt = z.output<typeof Receipt>;

/** Provider's verified inventory before conversion into a public receipt. */
type CleanupInventory = Pick<NonNullable<PreReadyTicketCleanupProof["after"]>, "completeness" | "identity" | "runtime">;

/** Persisted create operation and its original observed effects. */
interface CreateJournal
{
    /** Original operation identity. */
    readonly identity: ProofIdentity;
    /** The create stopped before a ready delivery. */
    readonly state: "cancelled";
    /** Number of provider create attempts. */
    readonly attemptCount: number;
    /** Original create time, in epoch milliseconds. */
    readonly createdAt: number;
    /** Last write to the create journal, in epoch milliseconds. */
    readonly updatedAt: number;
    /** Provider whose operations are eligible for this proof. */
    readonly executionMode: "docker";
    /** Durable create journal version, when available. */
    readonly journalVersion: 1 | null;
    /** Effects observed before the original create stopped. */
    readonly effects: ObservedEffect[];
}

/** Persisted cleanup operation and its verified provider evidence. */
interface CleanupJournal
{
    /** Original cleanup operation identity. */
    readonly identity: ProofIdentity;
    /** Cleanup completed successfully. */
    readonly state: "succeeded";
    /** Cleanup creation time, in epoch milliseconds. */
    readonly createdAt: number;
    /** Last write to the cleanup record, in epoch milliseconds. */
    readonly updatedAt: number;
    /** Provider verification time, in epoch milliseconds. */
    readonly verifiedAt: number;
    /** Whether no external create needed a cleanup. */
    readonly noExternalCreate: boolean | 0 | 1 | null;
    /** Verified inventory for the same allocation. */
    readonly inventory: CleanupInventory | null;
    /** Owned objects covered by the cleanup. */
    readonly resources: ProofObject[] | null;
    /** Provider receipts for the objects verified absent. */
    readonly receipts: CleanupReceipt[];
}

const id: z.ZodString = z.string().min(1).max(512);
const positive: z.ZodNumber = z.number().int().positive();
const Effect: z.ZodType<ObservedEffect> =
    PreReadyTicketCleanupProofSchema.shape.createJournal.shape.effects.element.extend({
        name: id,
        state: z.literal("observed"),
        requestedAt: positive,
        observedAt: positive,
    });
const Create: z.ZodType<CreateJournal> = z.object({
    identity: Identity,
    state: z.literal("cancelled"),
    attemptCount: z.number().int().nonnegative(),
    createdAt: positive,
    updatedAt: positive,
    executionMode: z.literal("docker"),
    journalVersion: z.literal(1).nullable(),
    effects: z.array(Effect),
});
const Cleanup: z.ZodType<CleanupJournal> = z.object({
    identity: Identity,
    state: z.literal("succeeded"),
    createdAt: positive,
    updatedAt: positive,
    verifiedAt: positive,
    noExternalCreate: z.union([z.boolean(), z.literal(0), z.literal(1)]).nullable(),
    inventory: z.object({ completeness: z.literal("complete"), identity: Identity, runtime: Runtime }).nullable(),
    resources: z.array(ObjectRecord).nullable(),
    receipts: z.array(Receipt),
});

/** Validators shared by owned objects and references. */
type ManagedShape = {
    /** Provider resource identifier. */
    readonly id: z.ZodString;
    /** Expected persisted resource state. */
    readonly state: z.ZodLiteral<"absent">;
    /** Native allocation identity and operation fence. */
    readonly identity: typeof Identity;
    /** Optional role in a grouped container plan. */
    readonly memberName: z.ZodNullable<z.ZodEnum<Record<"workload", "workload"> & Record<"gateway", "gateway">>>;
    /** Frozen slot of a named Workspace volume. */
    readonly checkoutSlotId: z.ZodNullable<z.ZodUUID>;
    /** Provider name observed by the create journal. */
    readonly nativeName: z.ZodNullable<z.ZodString>;
    /** Digest of the frozen allocation contract. */
    readonly contractHash: z.ZodString;
};

const ManagedFacts: z.ZodObject<ManagedShape> = z.object({
    id,
    state: z.literal("absent"),
    identity: Identity,
    memberName: z.enum(["workload", "gateway"]).nullable(),
    checkoutSlotId: z.uuid().nullable(),
    nativeName: id.nullable(),
    contractHash: z.string().regex(/^[a-f0-9]{64}$/),
});

/** An allocation-owned managed object. */
type ManagedOwned = z.output<typeof ManagedFacts> & Pick<ProofObject, "kind"> & Record<"ownership", "owned">;

/** An owned managed object or a reference to external storage. */
type ManagedResource = ManagedOwned | (z.output<typeof ManagedFacts> & Record<"kind", "storage_reference"> & Record<"ownership", "reference">);

const Managed: z.ZodType<ManagedResource> = z.discriminatedUnion("ownership", [
    ManagedFacts.extend({
        kind: z.enum(["container", "volume", "network_policy"]),
        ownership: z.literal("owned"),
    }),
    ManagedFacts.extend({
        kind: z.literal("storage_reference"),
        ownership: z.literal("reference"),
    }),
]);

/** Role-specific effects mapped to their actual provider resource kinds. */
const effectKinds: Readonly<Record<Exclude<PublishedEffect["key"], CheckoutVolumeCreateEffectKey>, ProofObject["kind"]>> = {
    container: "container",
    volume: "volume",
    network_policy: "network_policy",
    container_gateway: "container",
    volume_gateway: "volume",
};

/**
 * Rejects a proof when any required observation disagrees with the durable records.
 * @param value - A condition that must hold for the proof to be certified.
 */
function requireProof(value: unknown): void
{
    if (!value)
    {
        throw new ApplicationError("conflict");
    }
}

/**
 * Parses an observed nonnegative integer.
 * @param value - Persisted observation requiring an explicit numeric value.
 * @returns The validated integer.
 */
function num(value: unknown): number
{
    return z.number().int().nonnegative().parse(value);
}

/**
 * Lists comparable native resource identifiers in deterministic order.
 * @param rows - Resource identities to compare.
 * @returns Sorted resource keys including their kind.
 */
function ids(rows: readonly ResourceKey[]): string[]
{
    return rows.map((row: ResourceKey): string => `${row.kind}:${row.id}`).sort();
}

/**
 * Identifies managed objects in their native resource namespace.
 * @param resource - Managed allocation fact.
 * @returns Identity shared by an owned volume and a reference to that same volume.
 */
function managedIdentity(resource: ManagedResource): string
{
    const kind: string = resource.ownership === "reference" ? "volume" : resource.kind;
    return `${kind}:${resource.id}`;
}

/**
 * Retains the immutable identity fields for comparison across control versions.
 * @param value - Current identity and its write fence.
 * @returns Tenant identity without the changing control version.
 */
function stable(value: ProofIdentity): Omit<ProofIdentity, "controlVersion">
{
    const { controlVersion: _, ...rest }: ProofIdentity = value;
    return rest;
}

/**
 * Computes the digest of a cleanup manifest's serialized facts.
 * @param value - Manifest facts in their defined serialization order.
 * @returns SHA-256 digest in hexadecimal.
 */
function hash(value: unknown): string
{
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Checks whether a recorded create effect matches its managed resource and cleanup timeline.
 * @param owned - Allocation-owned managed objects found in the inventory.
 * @param group - Frozen group recipe, when applicable.
 * @param createAt - Original create time, in epoch milliseconds.
 * @param verifiedAt - Cleanup verification time, in epoch milliseconds.
 * @param effect - Create evidence to check.
 * @returns Whether the effect is supported by the managed inventory.
 */
function matchesCreateEffect(
    owned: readonly ManagedOwned[],
    group: ContainerGroup | undefined,
    createAt: number,
    verifiedAt: number,
    effect: ObservedEffect,
): boolean
{
    const object: ManagedOwned | undefined = owned.find(
        (resource: ManagedOwned): boolean => resource.id === effect.resourceId && resource.kind === effect.kind,
    );
    if (!object || object.nativeName !== effect.name || effect.requestedAt < createAt ||
        effect.observedAt < effect.requestedAt || effect.observedAt > verifiedAt)
    {
        return false;
    }
    if (isCheckoutVolumeCreateEffectKey(effect.key))
    {
        return effect.kind === "volume" && object.checkoutSlotId !== null &&
            checkoutVolumeCreateEffectKey(object.checkoutSlotId) === effect.key;
    }
    const member: "gateway" | "workload" = effect.key.endsWith("_gateway") ? "gateway" : "workload";
    return object.checkoutSlotId === null && effect.kind === effectKinds[effect.key] &&
        (group !== undefined || member === "workload") &&
        (!group || effect.kind === "network_policy" || object.memberName === member);
}

/** Verifies returns that never laid down a ready delivery receipt. */
export class PreReadyTicketCleanupProofReader
{
    /**
     * Reads the original create and cleanup facts for a withheld delivery.
     * @param store - Owner-scoped lookup of the original create journal and verified cleanup.
     * @param now - Controller clock in milliseconds.
     */
    public constructor(
        private readonly store: Pick<TicketProofStore, "readPreReadyCleanup">,
        private readonly now: () => number,
    )
    {
    }

    /**
     * Certifies a return that occurred before the original delivery was ready.
     * @param consumerId - Authenticated owner.
     * @param ticketId - Original Ticket identifier.
     * @param query - Lease generation and optional expected cleanup facts.
     * @returns Proof from the verified create journal and cleanup, when available.
     */
    public async read(
        consumerId: string,
        ticketId: string,
        query: CleanupProofQuery,
    ): Promise<PreReadyTicketCleanupProof | null>
    {
        const facts: PreReadyTicketCleanupFacts | undefined = await this.store.readPreReadyCleanup({
            ticketId,
            consumerId,
            leaseId: query.leaseId,
            generation: query.generation,
        });
        if (!facts)
        {
            return null;
        }
        try
        {
            const readAtMs: number = this.now();
            requireProof(
                facts.ticketId === ticketId &&
                    facts.consumerId === consumerId &&
                    facts.leaseId === query.leaseId &&
                    num(facts.generation) === query.generation,
            );
            requireProof(
                facts.phase === "released" &&
                    facts.ticketCleanup === "complete" &&
                    facts.leaseState === "revoked" &&
                    facts.desiredState === "absent" &&
                    facts.observedState === "absent" &&
                    facts.allocationCleanup === "complete" &&
                    facts.manifestId === null &&
                    num(facts.manifestComplete) === 0 &&
                    facts.readyAt === null &&
                    num(facts.claimCount) > 0 &&
                    num(facts.unreleasedClaims) === 0 &&
                    num(facts.unresolvedOperations) === 0 &&
                    num(facts.revokedAt) > 0 &&
                    num(facts.revokedAt) <= readAtMs,
            );
            const create: CreateJournal = z.array(Create).length(1).parse(facts.readCreates())[0]!;
            const cleanup: CleanupJournal = z.array(Cleanup).length(1).parse(facts.readCleanup())[0]!;
            const managed: ManagedResource[] = z.array(Managed).parse(facts.readManaged());
            const owner: ProofIdentity = create.identity;
            const operation: ProofIdentity = cleanup.identity;
            // Native cleanup keeps the original provision operation identity, just as the ready proof does.
            const end: ProofIdentity = { ...owner, controlVersion: operation.controlVersion };
            requireProof(
                owner.installationId === facts.installationId &&
                    owner.allocationId === facts.allocationId &&
                    owner.generation === query.generation &&
                    owner.runtimeIdentityId === facts.runtimeIdentityId &&
                    end.controlVersion === num(facts.controlVersion) &&
                    end.controlVersion > owner.controlVersion &&
                    operation.operationId !== owner.operationId &&
                    equal(stable({ ...operation, operationId: owner.operationId }), stable(owner)) &&
                    create.createdAt <= create.updatedAt &&
                    create.updatedAt <= readAtMs &&
                    cleanup.createdAt <= cleanup.verifiedAt &&
                    cleanup.verifiedAt <= cleanup.updatedAt &&
                    cleanup.updatedAt <= readAtMs,
            );
            const group: ContainerGroup | undefined = containerGroupFromRequirements(facts.readRequirements());
            const owned: ManagedOwned[] = managed.filter((resource: ManagedResource) => resource.ownership === "owned");
            requireProof(
                new Set<string>(managed.map(managedIdentity)).size === managed.length &&
                    managed.every(
                        (resource: ManagedResource): boolean =>
                            equal(stable(resource.identity), stable(owner)) &&
                            [owner.controlVersion, end.controlVersion].includes(resource.identity.controlVersion) &&
                            resource.contractHash === facts.contractHash,
                    ),
            );
            requireProof(
                new Set<PublishedEffect["key"]>(create.effects.map((effect: ObservedEffect): PublishedEffect["key"] => effect.key)).size === create.effects.length &&
                    create.effects.every(matchesCreateEffect.bind(undefined, owned, group, create.createdAt, cleanup.verifiedAt)) &&
                    equal(
                        ids(owned),
                        ids(create.effects.map((effect: ObservedEffect): ResourceKey => ({ id: effect.resourceId, kind: effect.kind }))),
                    ),
            );
            const noExternal: boolean = cleanup.noExternalCreate === true || cleanup.noExternalCreate === 1;
            if (noExternal)
            {
                requireProof(
                    (create.attemptCount === 0 || facts.resolvedId === null) &&
                        (create.attemptCount === 0 || create.journalVersion === 1) &&
                        managed.length === 0 &&
                        create.effects.length === 0 &&
                        cleanup.inventory === null &&
                        (cleanup.resources === null || cleanup.resources.length === 0) &&
                        cleanup.receipts.length === 0,
                );
            }
            else
            {
                requireProof(
                    create.attemptCount > 0 &&
                        create.journalVersion === 1 &&
                        typeof facts.contractHash === "string" &&
                        equal(ids(cleanup.resources ?? []), ids(owned)) &&
                        equal(
                            ids(cleanup.receipts.map((receipt: CleanupReceipt): ResourceKey => ({ id: receipt.resourceId, kind: receipt.kind }))),
                            ids(owned),
                        ) &&
                        equal(cleanup.inventory?.identity, end) &&
                        equal(cleanup.inventory?.runtime, {
                            runtimeIdentityId: owner.runtimeIdentityId,
                            connectionRevisionId: owner.connectionRevisionId,
                        }),
                );
                for (const receipt of cleanup.receipts)
                {
                    requireProof(
                        equal(receipt.identity, end) &&
                            equal(receipt.runtime, cleanup.inventory!.runtime) &&
                            receipt.verifiedAtMs >= cleanup.createdAt &&
                            receipt.verifiedAtMs <= cleanup.verifiedAt &&
                            (receipt.kind === "network_policy"
                                ? (facts.networkEnforcement === "docker_bridge"
                                    ? ["not_applicable"]
                                    : ["removed", "never_installed"]
                                ).includes(receipt.networkRules)
                                : receipt.networkRules === "not_applicable"),
                    );
                }
            }
            const objects: PreReadyTicketCleanupProof["objects"] = owned.map((resource: ManagedOwned): PreReadyTicketCleanupProof["objects"][number] => ({
                id: resource.id,
                kind: resource.kind,
                ownership: "owned",
                ...(group && resource.memberName && resource.kind !== "network_policy" ? { memberName: resource.memberName } : {}),
            })).sort((a: ProofObject, b: ProofObject): number => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
            const effects: PublishedEffect[] = create.effects.map(({ key, kind, resourceId }: ObservedEffect): PublishedEffect => ({
                key,
                kind,
                resourceId,
            })).sort((a: PublishedEffect, b: PublishedEffect): number => a.key.localeCompare(b.key));
            const cleanupManifest: PreReadyTicketCleanupProof["cleanupManifest"] = {
                id: `cleanup-manifest-${hash({ allocationId: owner.allocationId, generation: owner.generation, operationId: operation.operationId })}`,
                hash: hash({
                    create: owner,
                    cleanup: end,
                    cleanupOperationId: operation.operationId,
                    contractHash: facts.contractHash,
                    objects,
                    effects,
                }),
            };
            const expected: NonNullable<CleanupProofQuery["expected"]> = {
                allocationId: owner.allocationId,
                cleanupOperationId: operation.operationId,
                cleanupControlVersion: end.controlVersion,
                manifestId: cleanupManifest.id,
                manifestHash: cleanupManifest.hash,
            };
            for (const [key, value] of Object.entries(query.expected ?? {}))
            {
                requireProof(value === expected[key as keyof typeof expected]);
            }
            return PreReadyTicketCleanupProofSchema.parse({
                version: "1.1",
                basis: "pre_ready_cleanup",
                outcome: objects.length ? "reclaimed" : "not_created",
                ticketId,
                consumerId,
                leaseId: query.leaseId,
                generation: query.generation,
                allocationId: owner.allocationId,
                cleanupOperationId: operation.operationId,
                cleanupControlVersion: end.controlVersion,
                createIdentity: owner,
                cleanupIdentity: end,
                cleanupManifest,
                createJournal: {
                    operationId: owner.operationId,
                    attemptCount: create.attemptCount,
                    effects,
                },
                objects,
                receipts: cleanup.receipts,
                after: cleanup.inventory
                    ? {
                        presence: "absent",
                        ...cleanup.inventory,
                        verifiedAtMs: cleanup.verifiedAt,
                    }
                    : null,
                claimState: "released",
                leaseState: "revoked",
                providerCleanup: "complete",
                producer: "controller.allocation.cleanup",
                readAtMs,
                io: "unknown",
                wholeScopeWriteExclusion: "unknown",
            });
        }
        catch
        {
            throw new ApplicationError("conflict");
        }
    }
}
