import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
    CleanupProofQuerySchema,
    CleanupProofIdentitySchema,
    CleanupProofRuntimeSchema,
    CleanupProofObjectSchema,
    CleanupProofReceiptSchema,
    ReadyTicketCleanupProofSchema,
    TicketCleanupProofSchema,
    type CleanupProofQuery,
    type TicketCleanupProof,
} from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { TicketCleanupProofPort } from "@hitchlet/contracts/ticket-operations";
import type {
    ReadyTicketCleanupFacts,
    TicketProofManifest,
    TicketProofStore,
} from "@hitchlet/contracts/ticket-proof";
import {
    containerGroupFromRequirements,
    expectedContainerKinds,
    memberDetailsSchema,
} from "@hitchlet/contracts/internal";
import { groupInventory } from "./group-inventory.js";
import { PreReadyTicketCleanupProofReader } from "./pre-ready-cleanup-proof.js";

/** Identity shared by readiness, inventory, and cleanup evidence. */
type ProofIdentity = z.infer<typeof CleanupProofIdentitySchema>;

/** Resource identifier fields used when comparing the expected and actual sets. */
interface ResourceKey
{
    /** Persisted resource identifier. */
    readonly id: string;
    /** Resource kind. */
    readonly kind: string;
}

/** Original manifest inventory does not include the new endpoint disposition proof. */
const LegacyManifestKind: z.ZodEnum<{
/** Legacy container resource manifest discriminator. */
container:"container";
/** Legacy virtual machine resource manifest discriminator. */
vm:"vm";
/** Legacy volume resource manifest discriminator. */
volume:"volume";
/** Legacy storage-reference resource manifest discriminator. */
storage_reference:"storage_reference";
/** Legacy network-policy resource manifest discriminator. */
network_policy:"network_policy";}> = z.enum(["container", "vm", "volume", "storage_reference", "network_policy"]);

/** Resolved provider resources which the original allocation may destroy. */
type OwnedResource = z.infer<typeof Owned>;

/** Verified resource or reference from the original inventory. */
type InventoryResource = z.infer<typeof InventoryObject>;

/** Managed resource or reference observed after cleanup. */
type ManagedResource = z.infer<typeof ManagedObject>;

/** Evidence written with the delivery manifest. */
interface ReadyManifest
{
    /** Owner and generation at delivery. */
    identity: ProofIdentity;
    /** Original allocation contract hash. */
    contractHash: string;
    /** Original manifest ID. */
    manifestId: string;
    /** Original manifest contents hash. */
    manifestHash: string;
    /** Resource IDs included when the manifest was created. */
    objectIds: string[];
}

/** Verified native destruction receipt. */
type DestructionReceipt = z.infer<typeof CleanupProofReceiptSchema>;

/** Cleanup result from the operation journal. */
interface CleanupEvidence
{
    /** Time when the runtime last verified absence. */
    verifiedAbsentAtMs: number;
    /** Provider's optional assertion that creation never started. */
    noExternalCreate?: boolean | 0 | 1 | null | undefined;
    /** Complete inventory observation of the original allocation. */
    inventory: Omit<z.infer<typeof ReadyTicketCleanupProofSchema>["after"], "presence" | "verifiedAtMs">;
    /** Verified absent owned resources. */
    resources: z.infer<typeof CleanupProofObjectSchema>[];
    /** One destruction receipt per owned resource. */
    destructionReceipts: DestructionReceipt[];
}

/** Successful operation on the original allocation and its verified receipts. */
interface CleanupOperation
{
    /** Identifier of this cleanup operation. */
    id: string;
    /** Identifier of the delivered allocation. */
    allocationId: string;
    /** Installation that owns the operation. */
    installationId: string;
    /** Allocation generation. */
    generation: number;
    /** Control version when cleanup was authorized. */
    controlVersion: number;
    /** Runtime that originally created the allocation. */
    runtimeIdentityId: string;
    /** Connection used to resolve the runtime. */
    connectionRevisionId: string;
    /** Cleanup operation discriminator. */
    kind: "allocation.cleanup";
    /** Completed operation state. */
    state: "succeeded";
    /** Time when cleanup started. */
    createdAtMs: number;
    /** Time when cleanup was recorded as succeeded. */
    updatedAtMs: number;
    /** Verified provider result. */
    evidence: CleanupEvidence;
}

const Id: z.ZodString = z.string().min(1).max(512);
const Hash: z.ZodString = z.string().regex(/^[a-f0-9]{64}$/);
const Owned: z.ZodObject<{
    /** Original resource identifier. */
    id: z.ZodString;
    /** Kind of owned resource in the delivery manifest. */
    kind: typeof LegacyManifestKind;
    /** Ownership recorded at delivery. */
    ownership: z.ZodLiteral<"owned">;
    /** Allocation identity at delivery. */
    identity: typeof CleanupProofIdentitySchema;
    /** Hash of the frozen allocation contract. */
    contractHash: z.ZodString;
    /** Optional container group member details. */
    details: z.ZodOptional<z.ZodNullable<typeof memberDetailsSchema>>;
    /** Digests and access protocol reported by the provider. */
    evidence: z.ZodType<{
        /** Digest of the original image artifact. */
        artifactDigest: string;
        /** Digest of approved resource requirements. */
        resourcesHash: string;
        /** Digest of the original network rules. */
        networkHash: string;
        /** Digest of authorized mount points. */
        mountsHash: string;
        /** Access protocol observed at delivery. */
        accessProtocol: "ssh" | "vnc" | "none";
    }>;
}> = z.object({
    id: Id,
    kind: LegacyManifestKind,
    ownership: z.literal("owned"),
    identity: CleanupProofIdentitySchema,
    contractHash: Hash,
    details: memberDetailsSchema.nullish(),
    evidence: z.object({
        artifactDigest: Id,
        resourcesHash: Id,
        networkHash: Id,
        mountsHash: Id,
        accessProtocol: z.enum(["ssh", "vnc", "none"]),
    }),
});
// References are accounted for, but never require a destruction receipt.
const Reference: z.ZodObject<Omit<typeof Owned.shape, "evidence" | "kind" | "ownership"> & {
    /** Existing storage referenced by the allocation. */
    kind: z.ZodLiteral<"storage_reference">;
    /** Reference ownership recorded at delivery. */
    ownership: z.ZodLiteral<"reference">;
}> = Owned.omit({ evidence: true }).extend({
    kind: z.literal("storage_reference"),
    ownership: z.literal("reference"),
});
const InventoryObject: z.ZodDiscriminatedUnion<[typeof Owned, typeof Reference]> =
    z.discriminatedUnion("ownership", [Owned, Reference]);
const Ready: z.ZodType<ReadyManifest> = z.object({
    identity: CleanupProofIdentitySchema,
    contractHash: Hash,
    manifestId: Id,
    manifestHash: Hash,
    objectIds: z.array(Id).min(1),
});
const Managed: z.ZodObject<{
    /** Original resource identifier. */
    id: z.ZodString;
    /** Kind of owned resource that must be confirmed absent. */
    kind: typeof CleanupProofObjectSchema.shape.kind;
    /** Original allocation's ownership. */
    ownership: z.ZodLiteral<"owned">;
    /** Latest observed absence of the resource. */
    state: z.ZodLiteral<"absent">;
    /** Allocation identity associated with the observation. */
    identity: typeof CleanupProofIdentitySchema;
}> = z.object({
    id: Id,
    kind: CleanupProofObjectSchema.shape.kind,
    ownership: z.literal("owned"),
    state: z.literal("absent"),
    identity: CleanupProofIdentitySchema,
});
const ManagedReference: z.ZodObject<Omit<typeof Managed.shape, "kind" | "ownership"> & {
    /** Existing storage reference associated with the allocation. */
    kind: z.ZodLiteral<"storage_reference">;
    /** Reference that requires no destruction receipt. */
    ownership: z.ZodLiteral<"reference">;
}> = Managed.extend({
    kind: z.literal("storage_reference"),
    ownership: z.literal("reference"),
});
const ManagedObject: z.ZodDiscriminatedUnion<[typeof Managed, typeof ManagedReference]> =
    z.discriminatedUnion("ownership", [Managed, ManagedReference]);
const Evidence: z.ZodType<CleanupEvidence> = z.object({
    verifiedAbsentAtMs: z.number().int().positive(),
    noExternalCreate: z
        .union([z.boolean(), z.literal(0), z.literal(1)])
        .nullable()
        .optional(),
    inventory: z.object({
        completeness: z.literal("complete"),
        runtime: CleanupProofRuntimeSchema,
        identity: CleanupProofIdentitySchema,
    }),
    resources: z.array(CleanupProofObjectSchema).min(1),
    destructionReceipts: z.array(CleanupProofReceiptSchema).min(1),
});
const Operation: z.ZodType<CleanupOperation> = z.object({
    id: Id,
    allocationId: Id,
    installationId: Id,
    generation: z.number().int().positive(),
    controlVersion: z.number().int().positive(),
    runtimeIdentityId: Id,
    connectionRevisionId: Id,
    kind: z.literal("allocation.cleanup"),
    state: z.literal("succeeded"),
    createdAtMs: z.number().int().positive(),
    updatedAtMs: z.number().int().positive(),
    evidence: Evidence,
});

/**
  * Builds the safe conflict for proof that cannot be certified.
  * @returns The conflict exposed to the owner.
  */
function unavailable(): ApplicationError
{
    return new ApplicationError("conflict");
}

/**
  * Rejects cleanup evidence that fails an ownership or proof condition.
  * @param value - Result of the condition.
  */
function requireProof(value: unknown): void
{
    if (!value)
    {
        throw unavailable();
    }
}

/**
  * Requires a nonnegative safe integer from the proof snapshot.
  * @param value - Original numeric evidence.
  * @returns The validated number.
  */
function proofInteger(value: unknown): number
{
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    {
        throw unavailable();
    }
    return value;
}

/**
  * Creates a sorted comparison key for each resource.
  * @param items - Resources to compare.
  * @returns Sorted kind and ID keys.
  */
function ids(items: readonly ResourceKey[]): string[]
{
    return items.map((item: ResourceKey): string => item.kind + ":" + item.id).sort();
}

/**
  * Retains stable allocation identity shared by delivery and cleanup.
  * @param value - Identity at either control version.
  * @returns Original identity without its mutable version.
  */
function identityWithoutControl(value: ProofIdentity): Omit<ProofIdentity, "controlVersion">
{
    const { controlVersion: _, ...stable }: ProofIdentity = value;
    return stable;
}

/** Verifies allocation cleanup proof scoped to the authenticated Ticket owner. */
export class TicketCleanupProofReader implements TicketCleanupProofPort
{
    /** Verifies the original create journal when the Ticket never reached ready. */
    private readonly preReady: PreReadyTicketCleanupProofReader;

    /**
      * Connects verified cleanup facts to the original manifest producer.
      * @param store - Owner-scoped cleanup snapshots for both delivery states.
      * @param manifest - Canonical Environment manifest digest.
      * @param now - Controller clock in milliseconds.
      */
    public constructor(
        private readonly store: Pick<
            TicketProofStore,
            "readReadyCleanup" | "readPreReadyCleanup"
        >,
        private readonly manifest: TicketProofManifest,
        private readonly now: () => number = Date.now,
    )
    {
        this.preReady = new PreReadyTicketCleanupProofReader(store, now);
    }
    /**
      * Certifies the verified cleanup of the requested Lease.
      * @param consumerId - Authenticated owner.
      * @param ticketId - Original Ticket identifier.
      * @param input - Lease generation and optional expected cleanup facts.
      * @returns Proof from the delivery manifest or original create journal, when available.
      */
    public async read(
        consumerId: string,
        ticketId: string,
        input: CleanupProofQuery,
    ): Promise<TicketCleanupProof | null>
    {
        Id.parse(consumerId);
        z.string().uuid().parse(ticketId);
        const query: CleanupProofQuery = CleanupProofQuerySchema.parse(input);
        const facts: ReadyTicketCleanupFacts | undefined =
            await this.store.readReadyCleanup({
                ticketId,
                consumerId,
                leaseId: query.leaseId,
                generation: query.generation,
            });
        if (!facts)
        {
            return this.preReady.read(consumerId, ticketId, query);
        }
        try
        {
            requireProof(
                facts.ticketId === ticketId &&
                    facts.consumerId === consumerId &&
                    facts.leaseId === query.leaseId &&
                    proofInteger(facts.generation) === query.generation &&
                    proofInteger(facts.allocationGeneration) === query.generation,
            );
            // A trusted NAT Tart allocation has the same single-VM receipt as
            // Hyper-V. An isolated Tart allocation also needs native policy evidence.
            const isVm: boolean =
                facts.executionMode === "hyperv" ||
                (facts.executionMode === "tart" && facts.networkEnforcement === "tart_nat");
            requireProof(
                facts.ticketPhase === "released" &&
                    facts.ticketCleanup === "complete" &&
                    facts.leaseState === "revoked" &&
                    facts.desiredState === "absent" &&
                    facts.observedState === "absent" &&
                    facts.allocationCleanup === "complete" &&
                    proofInteger(facts.manifestComplete) === 1 &&
                    (facts.executionMode === "docker" || isVm) &&
                    proofInteger(facts.revokedAtMs) > 0 &&
                    proofInteger(facts.claimCount) > 0 &&
                    proofInteger(facts.unreleasedClaims) === 0 &&
                    proofInteger(facts.unresolvedOperations) === 0,
            );
            const readyRaw: unknown = facts.readReady();
            const objectsRaw: unknown = facts.readObjects();
            const group: ReturnType<typeof containerGroupFromRequirements> = isVm
                ? undefined
                : containerGroupFromRequirements(facts.readRequirements());
            const expectedKinds: readonly string[] = isVm ? ["vm"] : expectedContainerKinds(group);
            const ready: ReadyManifest = Ready.parse(readyRaw);
            const inventory: InventoryResource[] = z.array(InventoryObject).parse(objectsRaw);
            if (isVm)
            {
                requireProof(inventory.length === 1 && inventory[0]?.kind === "vm");
            }
            const objects: OwnedResource[] = z
                .array(Owned)
                .length(expectedKinds.length)
                .parse(inventory.filter((object: InventoryResource): boolean => object.ownership === "owned"));
            const managed: ManagedResource[] = z.array(ManagedObject).parse(facts.readManaged());
            const operations: CleanupOperation[] = z.array(Operation).length(1).parse(facts.readCleanup());
            const op: CleanupOperation = operations[0]!;
            const evidence: CleanupEvidence = op.evidence;
            const create: ProofIdentity = ready.identity;
            requireProof(
                create.allocationId === facts.allocationId &&
                    create.generation === query.generation &&
                    ready.contractHash === facts.contractHash &&
                    facts.manifestId === ready.manifestId &&
                    evidence.noExternalCreate !== true &&
                    evidence.noExternalCreate !== 1,
            );
            const set: string[] = ids(objects);
            requireProof(
                new Set<string>(set).size === expectedKinds.length &&
                    equal(objects.map((object: OwnedResource): OwnedResource["kind"] => object.kind).sort(), expectedKinds),
            );
            requireProof(
                inventory.every(
                    (object: InventoryResource): boolean =>
                        equal(object.identity, create) &&
                        object.contractHash === ready.contractHash &&
                        (object.ownership === "reference" ||
                            object.evidence.accessProtocol === facts.accessProtocol),
                ),
            );
            // Producer hashes JSON property order, not a normalized DTO. Both raw values
            // are runtime validated above; retain their original identity key order.
            const rawReady: ReadyManifest = readyRaw as ReadyManifest;
            const rawObjects: InventoryResource[] = objectsRaw as InventoryResource[];
            const manifest: ReturnType<TicketProofManifest> = this.manifest(
                {
                    identity: rawReady.identity,
                    resolved: { contractHash: ready.contractHash },
                },
                rawObjects,
            );
            requireProof(
                manifest.manifestId === ready.manifestId &&
                    manifest.manifestHash === ready.manifestHash &&
                    new Set<string>(ready.objectIds).size === inventory.length &&
                    equal(
                        [...ready.objectIds].sort(),
                        inventory.map((object: InventoryResource): string => object.id).sort(),
                    ) &&
                    equal(ids(managed), ids(inventory)),
            );
            const cleanup: ProofIdentity = {
                ...create,
                controlVersion: proofInteger(facts.controlVersion),
            };
            requireProof(
                cleanup.controlVersion > create.controlVersion &&
                    op.allocationId === create.allocationId &&
                    op.installationId === create.installationId &&
                    op.generation === create.generation &&
                    op.controlVersion === cleanup.controlVersion &&
                    op.runtimeIdentityId === create.runtimeIdentityId &&
                    op.connectionRevisionId === create.connectionRevisionId,
            );
            requireProof(
                managed.every(
                    (object: ManagedResource): boolean =>
                        equal(
                            identityWithoutControl(object.identity),
                            identityWithoutControl(create),
                        ) &&
                        [create.controlVersion, cleanup.controlVersion].includes(
                            object.identity.controlVersion,
                        ),
                ),
            );
            requireProof(
                equal(ids(evidence.resources), set) &&
                    equal(evidence.inventory.identity, cleanup) &&
                    equal(evidence.inventory.runtime, {
                        runtimeIdentityId: create.runtimeIdentityId,
                        connectionRevisionId: create.connectionRevisionId,
                    }),
            );
            const receiptSet: ResourceKey[] = evidence.destructionReceipts.map(
                (receipt: DestructionReceipt): ResourceKey => ({ id: receipt.resourceId, kind: receipt.kind }),
            );
            requireProof(equal(ids(receiptSet), set));
            const readAtMs: number = this.now();
            requireProof(
                evidence.verifiedAbsentAtMs >= op.createdAtMs &&
                    evidence.verifiedAbsentAtMs <= op.updatedAtMs &&
                    op.updatedAtMs <= readAtMs &&
                    proofInteger(facts.revokedAtMs) <= readAtMs,
            );
            for (const receipt of evidence.destructionReceipts)
            {
                if (receipt.presence !== "absent")
                {
                    throw unavailable();
                }
                requireProof(
                    equal(receipt.identity, cleanup) &&
                        equal(receipt.runtime, evidence.inventory.runtime) &&
                        receipt.verifiedAtMs >= op.createdAtMs &&
                        receipt.verifiedAtMs <= evidence.verifiedAbsentAtMs &&
                        (receipt.kind === "network_policy"
                            ? receipt.networkRules ===
                                (facts.networkEnforcement === "docker_bridge"
                                    ? "not_applicable"
                                    : "removed")
                            : receipt.networkRules === "not_applicable"),
                );
            }
            const actual: Required<NonNullable<CleanupProofQuery["expected"]>> = {
                allocationId: create.allocationId,
                cleanupOperationId: op.id,
                cleanupControlVersion: cleanup.controlVersion,
                manifestId: manifest.manifestId,
                manifestHash: manifest.manifestHash,
            };
            for (const [key, value] of Object.entries(query.expected ?? {}))
            {
                requireProof(value === actual[key as keyof typeof actual]);
            }
            return TicketCleanupProofSchema.parse({
                version: "1.0",
                ticketId,
                consumerId,
                leaseId: query.leaseId,
                generation: query.generation,
                allocationId: create.allocationId,
                cleanupOperationId: op.id,
                cleanupControlVersion: cleanup.controlVersion,
                manifest: { id: manifest.manifestId, hash: manifest.manifestHash },
                createIdentity: create,
                cleanupIdentity: cleanup,
                ...(group === undefined
                    ? {}
                    : {
                            containerGroup: groupInventory(
                                group,
                                facts.primaryDigest,
                                inventory,
                            ),
                        }),
                objects: objects.map(
                    ({ id, kind, ownership }: OwnedResource): z.infer<typeof CleanupProofObjectSchema> => ({ id, kind, ownership }),
                ),
                receipts: evidence.destructionReceipts,
                after: {
                    presence: "absent",
                    ...evidence.inventory,
                    verifiedAtMs: evidence.verifiedAbsentAtMs,
                },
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
            throw unavailable();
        }
    }
}
