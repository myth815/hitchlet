import { z } from "zod";

/** Confirmed lease identity for enabling the IDE inside the original environment. */
export const VsCodeMountRequestSchema = z
  .object({
    leaseId: z.string().uuid(),
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

/** Request to mount the registered VS Code package in the confirmed lease. */
export type VsCodeMountRequest = z.infer<typeof VsCodeMountRequestSchema>;

/** Durable receipt, issued after the runtime observes the actual read-only mount. */
export const VsCodeMountReceiptSchema = VsCodeMountRequestSchema.extend({
  ticketId: z.string().uuid(),
  operationId: z.string().uuid(),
  status: z.literal("mounted"),
  executable: z.literal("/opt/hitchlet-tools/vscode/bin/code-server"),
}).strict();

/** Verified mount of the VS Code package in the contemporary lease generation. */
export type VsCodeMountReceipt = z.infer<typeof VsCodeMountReceiptSchema>;
