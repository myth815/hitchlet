import { z } from "zod";

const memoryMiB = z.number().int().positive().max(1_048_576);

/** Desired total memory for the original lease generation. */
export const LeaseMemoryExpansionRequestSchema = z
  .object({
    leaseId: z.uuid(),
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    memoryMiB,
  })
  .strict();
export type LeaseMemoryExpansionRequest = z.infer<
  typeof LeaseMemoryExpansionRequestSchema
>;

export const LeaseMemoryExpansionReceiptSchema =
  LeaseMemoryExpansionRequestSchema.extend({
    ticketId: z.uuid(),
    maximumMemoryMiB: memoryMiB,
  });
export type LeaseMemoryExpansionReceipt = z.infer<
  typeof LeaseMemoryExpansionReceiptSchema
>;

/** Durable memory evidence carried alongside the original provisioning receipt. */
export const memoryExpansionEvidenceSchema = z
  .object({
    initialMiB: memoryMiB,
    confirmedMiB: memoryMiB,
    pendingMiB: memoryMiB.nullable(),
  })
  .strict()
  .refine(
    ({ initialMiB, confirmedMiB, pendingMiB }) =>
      initialMiB <= confirmedMiB &&
      (pendingMiB === null || pendingMiB > confirmedMiB),
  );
