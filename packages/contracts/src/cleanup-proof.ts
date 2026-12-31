import { z } from "zod";
import {
  validDockerOwnedKinds,
  containerGroupInventorySchema,
} from "./container-group.js";
import {
  checkoutVolumeCreateEffectKeySchema,
  isCheckoutVolumeCreateEffectKey,
} from "./checkout-create-effect.js";

const Id = z.string().min(1).max(512);
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Positive = z.number().int().positive();
const resourceKind = z.enum([
  "container",
  "vm",
  "volume",
  "storage_reference",
  "network_policy",
  "endpoint",
]);
const computeResource = (kind: z.output<typeof resourceKind>) =>
  kind === "container" || kind === "vm";
const dispositionTarget = z
  .object({
    kind: z.enum([
      "storage_replica",
      "execution_checkpoint",
      "managed_network",
    ]),
    id: z.uuid(),
  })
  .strict();
const targetMatches = (
  kind: z.output<typeof resourceKind>,
  target: z.output<typeof dispositionTarget>,
) =>
  target.kind ===
  (computeResource(kind)
    ? "execution_checkpoint"
    : kind === "volume" || kind === "storage_reference"
      ? "storage_replica"
      : "managed_network");

const dispositionFields = {
  resourceId: Id,
  kind: resourceKind,
  operationId: Id,
  evidenceId: Id,
  verifiedAtMs: Positive,
};
/** Settled effect for one resource. A missing or unknown effect cannot settle its claim. */
export const ResourceDispositionProofSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      ...dispositionFields,
      ownership: z.literal("owned"),
      outcome: z.literal("destroyed"),
    })
    .strict(),
  z
    .object({
      ...dispositionFields,
      ownership: z.literal("borrowed"),
      outcome: z.literal("detached"),
    })
    .strict(),
  z
    .object({
      ...dispositionFields,
      ownership: z.literal("owned"),
      outcome: z.literal("transferred"),
      transferredTo: dispositionTarget,
    })
    .strict()
    .refine(({ kind, transferredTo }) => targetMatches(kind, transferredTo), {
      message: "Transfer requires the receiving authority for the resource",
    }),
]);
export type ResourceDispositionProof = z.output<
  typeof ResourceDispositionProofSchema
>;

export const CleanupProofQuerySchema = z
  .object({
    leaseId: z.string().uuid(),
    generation: Positive,
    expected: z
      .object({
        allocationId: Id,
        cleanupOperationId: Id,
        cleanupControlVersion: Positive,
        manifestId: Id,
        manifestHash: Hash,
      })
      .partial()
      .strict()
      .optional(),
  })
  .strict();
export const CleanupProofIdentitySchema = z
  .object({
    installationId: Id,
    allocationId: Id,
    generation: Positive,
    operationId: Id,
    controlVersion: Positive,
    purpose: z.literal("tenant"),
    runtimeIdentityId: Id,
    connectionRevisionId: Id,
  })
  .strict();
export const CleanupProofRuntimeSchema = z
  .object({ runtimeIdentityId: Id, connectionRevisionId: Id })
  .strict();
export const CleanupProofObjectSchema = z
  .object({
    id: Id,
    kind: resourceKind,
    ownership: z.enum(["owned", "borrowed"]),
  })
  .strict();
const cleanupReceipt = z
  .object({
    resourceId: Id,
    kind: resourceKind,
    runtime: CleanupProofRuntimeSchema,
    identity: CleanupProofIdentitySchema,
    networkRules: z.enum(["removed", "never_installed", "not_applicable"]),
    verifiedAtMs: Positive,
  })
  .strict();
export const DestroyedCleanupReceiptSchema = cleanupReceipt.extend({
  presence: z.literal("absent"),
});
export const CleanupProofReceiptSchema = z.discriminatedUnion("presence", [
  DestroyedCleanupReceiptSchema,
  cleanupReceipt.extend({ presence: z.literal("detached") }),
  cleanupReceipt
    .extend({
      presence: z.literal("transferred"),
      transferredTo: dispositionTarget,
    })
    .refine(({ kind, transferredTo }) => targetMatches(kind, transferredTo), {
      message: "Transfer requires the receiving authority for the resource",
    }),
]);
const observation = z
  .object({
    completeness: z.literal("complete"),
    identity: CleanupProofIdentitySchema,
    runtime: CleanupProofRuntimeSchema,
    verifiedAtMs: Positive,
  })
  .strict();
const afterDestruction = observation.extend({ presence: z.literal("absent") });
const afterCleanup = z.discriminatedUnion("presence", [
  afterDestruction,
  observation.extend({ presence: z.literal("inactive") }),
]);

export const ReadyTicketCleanupProofSchema = z
  .object({
    version: z.literal("1.0"),
    ticketId: Id,
    consumerId: Id,
    leaseId: Id,
    generation: Positive,
    allocationId: Id,
    cleanupOperationId: Id,
    cleanupControlVersion: Positive,
    manifest: z.object({ id: Id, hash: Hash }).strict(),
    createIdentity: CleanupProofIdentitySchema,
    containerGroup: containerGroupInventorySchema.optional(),
    cleanupIdentity: CleanupProofIdentitySchema,
    objects: z.array(CleanupProofObjectSchema).min(1),
    receipts: z.array(CleanupProofReceiptSchema).min(1),
    after: afterCleanup,
    claimState: z.literal("released"),
    leaseState: z.literal("revoked"),
    providerCleanup: z.literal("complete"),
    producer: z.literal("controller.allocation.cleanup"),
    readAtMs: Positive,
    io: z.literal("unknown"),
    wholeScopeWriteExclusion: z.literal("unknown"),
  })
  .strict()
  .refine(
    (value) => {
      const owned = value.objects.filter(
        (object) => object.ownership === "owned",
      );
      const compute = owned.filter(({ kind }) => computeResource(kind));
      const hasVm = compute.some(({ kind }) => kind === "vm");
      return hasVm
        ? compute.length === 1 && value.containerGroup === undefined
        : validDockerOwnedKinds(
            owned.filter(
              ({ kind }) =>
                kind === "container" ||
                kind === "volume" ||
                kind === "network_policy",
            ),
          );
    },
    { message: "Cleanup must cover the owned workload inventory" },
  )
  .refine(
    (value) => {
      const objects = new Map(
        value.objects.map((object) => [`${object.kind}:${object.id}`, object]),
      );
      const receipts = new Set<string>();
      for (const receipt of value.receipts) {
        const key = `${receipt.kind}:${receipt.resourceId}`;
        const object = objects.get(key);
        const expectedOwnership =
          receipt.presence === "detached" ? "borrowed" : "owned";
        if (object?.ownership !== expectedOwnership || receipts.has(key))
          return false;
        receipts.add(key);
      }
      const retainedCompute = value.receipts.some(
        (receipt) =>
          computeResource(receipt.kind) && receipt.presence === "transferred",
      );
      return (
        objects.size === value.objects.length &&
        objects.size === receipts.size &&
        (value.after.presence === "inactive") === retainedCompute
      );
    },
    {
      message:
        "Cleanup receipts must settle every exact resource with its original ownership",
    },
  );

const PreReadyObjectSchema = CleanupProofObjectSchema.extend({
  kind: z.enum(["container", "volume", "network_policy"]),
  ownership: z.literal("owned"),
  memberName: z.enum(["workload", "gateway"]).optional(),
}).strict();
export const PreReadyTicketCleanupProofSchema = z
  .object({
    version: z.literal("1.1"),
    basis: z.literal("pre_ready_cleanup"),
    outcome: z.enum(["not_created", "reclaimed"]),
    ticketId: Id,
    consumerId: Id,
    leaseId: Id,
    generation: Positive,
    allocationId: Id,
    cleanupOperationId: Id,
    cleanupControlVersion: Positive,
    createIdentity: CleanupProofIdentitySchema,
    cleanupIdentity: CleanupProofIdentitySchema,
    cleanupManifest: z.object({ id: Id, hash: Hash }).strict(),
    createJournal: z
      .object({
        operationId: Id,
        attemptCount: z.number().int().nonnegative(),
        effects: z.array(
          z
            .object({
              key: z.union([
                z.enum([
                  "container",
                  "volume",
                  "network_policy",
                  "container_gateway",
                  "volume_gateway",
                ]),
                checkoutVolumeCreateEffectKeySchema,
              ]),
              kind: PreReadyObjectSchema.shape.kind,
              resourceId: Id,
            })
            .strict(),
        ),
      })
      .strict(),
    objects: z.array(PreReadyObjectSchema),
    receipts: z.array(
      DestroyedCleanupReceiptSchema.extend({
        kind: PreReadyObjectSchema.shape.kind,
      }),
    ),
    after: afterDestruction.nullable(),
    claimState: z.literal("released"),
    leaseState: z.literal("revoked"),
    providerCleanup: z.literal("complete"),
    producer: z.literal("controller.allocation.cleanup"),
    readAtMs: Positive,
    io: z.literal("unknown"),
    wholeScopeWriteExclusion: z.literal("unknown"),
  })
  .strict()
  .superRefine((v, ctx) => {
    const ids = (rows: readonly { id: string; kind: string }[]) =>
      rows.map((x) => `${x.kind}:${x.id}`).sort();
    const actual = ids(v.objects);
    const receipts = ids(
      v.receipts.map((r) => ({ id: r.resourceId, kind: r.kind })),
    );
    const effects = ids(
      v.createJournal.effects.map((e) => ({ id: e.resourceId, kind: e.kind })),
    );
    if (
      new Set(actual).size !== actual.length ||
      JSON.stringify(actual) !== JSON.stringify(receipts) ||
      JSON.stringify(actual) !== JSON.stringify(effects) ||
      new Set(v.createJournal.effects.map((e) => e.key)).size !==
        effects.length ||
      v.createJournal.effects.some(
        (e) => isCheckoutVolumeCreateEffectKey(e.key) && e.kind !== "volume",
      ) ||
      (v.outcome === "not_created"
        ? actual.length !== 0
        : actual.length === 0 || v.after === null)
    )
      ctx.addIssue({
        code: "custom",
        message: "Cleanup must cover exactly the actual created objects",
      });
  });

export const TicketCleanupProofSchema = z.union([
  ReadyTicketCleanupProofSchema,
  PreReadyTicketCleanupProofSchema,
]);
export const CleanupProofHttpQuerySchema = z
  .object({
    leaseId: z.string().uuid(),
    generation: z.coerce.number().int().positive(),
    allocationId: Id.optional(),
    cleanupOperationId: Id.optional(),
    cleanupControlVersion: z.coerce.number().int().positive().optional(),
    manifestId: Id.optional(),
    manifestHash: Hash.optional(),
  })
  .strict();
export type CleanupProofQuery = z.infer<typeof CleanupProofQuerySchema>;
export type TicketCleanupProof = z.infer<typeof TicketCleanupProofSchema>;
export type ReadyTicketCleanupProof = z.infer<
  typeof ReadyTicketCleanupProofSchema
>;
export type PreReadyTicketCleanupProof = z.infer<
  typeof PreReadyTicketCleanupProofSchema
>;
