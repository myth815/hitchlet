import { z } from "zod";
import {
  validDockerOwnedKinds,
  containerGroupInventorySchema,
} from "./container-group.js";

const Id = z.string().min(1).max(512);
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Positive = z.number().int().positive();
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
    kind: z.enum(["container", "volume", "network_policy", "vm"]),
    ownership: z.literal("owned"),
  })
  .strict();
export const CleanupProofReceiptSchema = z
  .object({
    resourceId: Id,
    kind: CleanupProofObjectSchema.shape.kind,
    presence: z.literal("absent"),
    runtime: CleanupProofRuntimeSchema,
    identity: CleanupProofIdentitySchema,
    networkRules: z.enum(["removed", "never_installed", "not_applicable"]),
    verifiedAtMs: Positive,
  })
  .strict();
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
    objects: z
      .array(CleanupProofObjectSchema)
      .refine((objects) =>
        objects.length === 1 && objects[0]?.kind === "vm"
          ? true
          : validDockerOwnedKinds(objects),
      ),
    receipts: z.array(CleanupProofReceiptSchema).min(1),
    after: z
      .object({
        presence: z.literal("absent"),
        completeness: z.literal("complete"),
        identity: CleanupProofIdentitySchema,
        runtime: CleanupProofRuntimeSchema,
        verifiedAtMs: Positive,
      })
      .strict(),
    claimState: z.literal("released"),
    leaseState: z.literal("revoked"),
    providerCleanup: z.literal("complete"),
    producer: z.literal("controller.allocation.cleanup"),
    readAtMs: Positive,
    io: z.literal("unknown"),
    wholeScopeWriteExclusion: z.literal("unknown"),
  })
  .strict()
  .refine((value) =>
    value.objects[0]?.kind === "vm"
      ? value.containerGroup === undefined &&
        value.receipts.length === 1 &&
        value.receipts[0]?.kind === "vm" &&
        value.receipts[0].resourceId === value.objects[0].id
      : value.receipts.length >= 3 &&
        value.receipts.every((r) => r.kind !== "vm"),
  );

const PreReadyObjectSchema = CleanupProofObjectSchema.extend({
  kind: z.enum(["container", "volume", "network_policy"]),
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
              key: z.enum([
                "container",
                "volume",
                "network_policy",
                "container_gateway",
                "volume_gateway",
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
      CleanupProofReceiptSchema.extend({
        kind: PreReadyObjectSchema.shape.kind,
      }),
    ),
    after: ReadyTicketCleanupProofSchema.shape.after.nullable(),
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
