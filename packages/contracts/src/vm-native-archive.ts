import { z } from "zod";
import { OciDigestSchema } from "./artifact-sources.js";
import { RegistryObjectRefSchema } from "./checkout-runtime.js";
import { StorageDiskSlotSchema } from "./storage.js";
import { vmAllocationIdentitySchema } from "./vm-runtime-identity.js";
import { VmRetainedContentSelectionSchema } from "./vm-retained-content.js";
const size = z.number().int().safe().nonnegative();
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u);
const format = z.enum(["raw-disk", "vhdx"]);
const members = z
  .array(z.object({ name, digest: OciDigestSchema, sizeBytes: size }).strict())
  .min(1)
  .max(256)
  .refine((parts) => new Set(parts.map((x) => x.name)).size === parts.length);
/** The private Runtime supplies an already protected source; callers cannot choose a file path. */
export const VmNativeArchiveOpenSchema = z
  .object({
    kind: z.literal("open"),
    selection: VmRetainedContentSelectionSchema,
    parentVersionIds: z
      .array(z.uuid())
      .max(256)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
export type VmNativeArchiveOpen = z.output<typeof VmNativeArchiveOpenSchema>;
export const VmNativeArchiveDescriptionSchema = z
  .object({
    readId: z.uuid(),
    root: z.string().min(1).max(4096),
    format,
    members: z
      .array(
        z
          .object({
            name,
            relativePath: z.string().min(1).max(2048),
            fileSizeBytes: size,
            offset: size,
            sizeBytes: size,
            digest: OciDigestSchema,
          })
          .strict()
          .refine((m) => m.offset === 0 && m.sizeBytes === m.fileSizeBytes),
      )
      .min(1)
      .max(256)
      .refine(
        (parts) => new Set(parts.map((x) => x.name)).size === parts.length,
      ),
  })
  .strict();
export type VmNativeArchiveDescription = z.output<
  typeof VmNativeArchiveDescriptionSchema
>;
/** Internal exact receiving allocation; actual provider derives its registered native backing. */
export const VmNativeArchiveStageSelectionSchema = z
  .object({
    identity: vmAllocationIdentitySchema,
    ownerId: z.uuid(),
    versionId: z.uuid(),
    replicaId: z.uuid(),
    sourceReplicaId: z.uuid(),
    root: RegistryObjectRefSchema,
    slot: StorageDiskSlotSchema,
    parentVersionIds: z
      .array(z.uuid())
      .max(256)
      .refine((ids) => new Set(ids).size === ids.length),
    members,
    backingPathDigest: OciDigestSchema,
    format,
  })
  .strict()
  .refine(
    (v) =>
      v.identity.purpose === "tenant" &&
      v.root.source === "delta" &&
      v.replicaId !== v.sourceReplicaId,
  );
export type VmNativeArchiveStageSelection = z.output<
  typeof VmNativeArchiveStageSelectionSchema
>;
export const VmNativeArchivePipeSchema = z.discriminatedUnion("kind", [
  VmNativeArchiveOpenSchema,
  z.object({ kind: z.literal("close"), readId: z.uuid() }).strict(),
  z
    .object({
      kind: z.literal("prepare-stage"),
      selection: VmNativeArchiveStageSelectionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("accept-stage"),
      selection: VmNativeArchiveStageSelectionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("release-stage"),
      selection: VmNativeArchiveStageSelectionSchema,
    })
    .strict(),
]);
