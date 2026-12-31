import { z } from "zod";
import { CheckoutOperationFenceSchema } from "./checkout-runtime.js";
import {
  StorageByteRangeSchema,
  StorageDirectoryReadSchema,
  StorageStreamMetadataSchema,
  StorageDiskSlotSchema,
} from "./storage.js";
import { vmAllocationIdentitySchema } from "./vm-runtime-identity.js";

/** Internal native authority, derived solely from the retained Storage record. */
export const VmRetainedContentSelectionSchema = z
  .object({
    readId: z.uuid(),
    identity: vmAllocationIdentitySchema,
    saveFence: CheckoutOperationFenceSchema,
    replicaId: z.string().min(1).max(200),
    locationRef: z.string().min(1).max(4096),
    stopPointId: z.uuid(),
    evidenceId: z.uuid(),
    slot: StorageDiskSlotSchema,
  })
  .strict()
  .refine(
    (v) =>
      v.identity.purpose === "tenant" &&
      v.identity.allocationId === v.saveFence.allocationId &&
      v.identity.generation === v.saveFence.generation,
  );
export type VmRetainedContentSelection = z.output<
  typeof VmRetainedContentSelectionSchema
>;
const logicalPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) =>
    path
      .split("/")
      .every(
        (name) =>
          name.length > 0 &&
          name.length <= 255 &&
          name !== "." &&
          name !== ".." &&
          !/^[a-z]:/iu.test(name) &&
          !/[/\\\x00-\x1f\x7f]/u.test(name),
      ),
  );
/** Scoped read request, separate from the exact immutable native authority. */
export const VmRetainedContentQuerySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("directory"),
      path: logicalPath.optional(),
      cursor: z.string().min(1).max(2048).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("file"),
      path: logicalPath,
      range: StorageByteRangeSchema.optional(),
    })
    .strict(),
]);
export type VmRetainedContentQuery = z.output<
  typeof VmRetainedContentQuerySchema
>;
export const VmRetainedContentMetadataSchema = z.union([
  StorageDirectoryReadSchema,
  z
    .object({ kind: z.literal("file"), metadata: StorageStreamMetadataSchema })
    .strict(),
]);
export type VmRetainedContentMetadata = z.output<
  typeof VmRetainedContentMetadataSchema
>;
export const VmRetainedContentPipeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("open"),
      selection: VmRetainedContentSelectionSchema,
      query: VmRetainedContentQuerySchema.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("read"), readId: z.uuid() }).strict(),
  z.object({ kind: z.literal("close"), readId: z.uuid() }).strict(),
]);
export const vmRetainedContentChunkBytes = 256 * 1024;
