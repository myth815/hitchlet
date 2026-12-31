import { z } from "zod";
import { CheckoutOperationFenceSchema } from "./checkout-runtime.js";
import { StorageDiskSlotSchema } from "./storage.js";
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
export const VmRetainedContentPipeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("open"),
      selection: VmRetainedContentSelectionSchema,
    })
    .strict(),
  z.object({ kind: z.literal("read"), readId: z.uuid() }).strict(),
  z.object({ kind: z.literal("close"), readId: z.uuid() }).strict(),
]);
export const vmRetainedContentChunkBytes = 256 * 1024;
