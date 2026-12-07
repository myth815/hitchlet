import { z } from "zod";

/** Package key in a Controller or Runtime deployment registry. */
export const ToolPackIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);

/** Managed directory reserved for verified read-only packages. */
export const toolPackMountRoot = "/opt/hitchlet-tools";

/**
 * Resolves a configured package to its managed mount point.
 * @param toolId - Registered package key.
 * @returns The validated path below the platform tool root.
 */
export function toolPackMountPath(toolId: string): string {
  return `${toolPackMountRoot}/${ToolPackIdSchema.parse(toolId)}`;
}

/** Confirmed Lease identity for attaching a tool to the original environment. */
export const ToolPackMountRequestSchema = z
  .object({
    leaseId: z.string().uuid(),
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

/** Request body for the selected registered package. */
export type ToolPackMountRequest = z.infer<typeof ToolPackMountRequestSchema>;

/** Durable verification of a registered immutable package in the original Lease. */
export const ToolPackMountReceiptSchema = ToolPackMountRequestSchema.extend({
  ticketId: z.string().uuid(),
  toolId: ToolPackIdSchema,
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  operationId: z.string().uuid(),
  status: z.literal("mounted"),
  mountPath: z.string(),
})
  .strict()
  .refine(
    (receipt) => receipt.mountPath === `${toolPackMountRoot}/${receipt.toolId}`,
    { path: ["mountPath"] },
  );

/** Public mount receipt. The consumer selects what to execute from the package. */
export type ToolPackMountReceipt = z.infer<typeof ToolPackMountReceiptSchema>;

/** Request syntax of the existing VS Code convenience endpoint. */
export const VsCodeMountRequestSchema = ToolPackMountRequestSchema;

/** Request to mount the registered VS Code package in the confirmed Lease. */
export type VsCodeMountRequest = z.infer<typeof VsCodeMountRequestSchema>;

/** Compatibility receipt returned by the existing VS Code endpoint. */
export const VsCodeMountReceiptSchema = VsCodeMountRequestSchema.extend({
  ticketId: z.string().uuid(),
  operationId: z.string().uuid(),
  status: z.literal("mounted"),
  executable: z.literal("/opt/hitchlet-tools/vscode/bin/code-server"),
}).strict();

/** Verified mount of the VS Code package in the contemporary lease generation. */
export type VsCodeMountReceipt = z.infer<typeof VsCodeMountReceiptSchema>;
