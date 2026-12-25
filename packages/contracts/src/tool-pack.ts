import { z } from "zod";

/** Package key in a Controller or Runtime deployment registry. */
export const ToolPackIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
export const ToolPackVersionSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u);

/** Immutable Windows tool disk selected independently of the VM image. */
export const VmToolDiskSchema = z
  .object({
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    mode: z.enum(["read_only", "differencing"]),
  })
  .strict();
export type VmToolDisk = Readonly<z.infer<typeof VmToolDiskSchema>>;

/** Exact tool required before a workload can be delivered. */
export const StartupToolSchema = z
  .object({ toolId: ToolPackIdSchema, version: ToolPackVersionSchema })
  .strict();
export type StartupTool = Readonly<z.infer<typeof StartupToolSchema>>;
export const StartupToolsSchema = z
  .array(StartupToolSchema)
  .max(20)
  .refine(
    (items) =>
      new Set(items.map(({ toolId, version }) => `${toolId}@${version}`))
        .size === items.length,
    "Startup tools must be unique",
  );
export const StartupToolReceiptSchema = StartupToolSchema.extend({
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  manifestDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/u)
    .optional(),
}).strict();
export type StartupToolReceipt = Readonly<
  z.infer<typeof StartupToolReceiptSchema>
>;

/** Managed directory reserved for verified read-only packages. */
export const toolPackMountRoot = "/opt/hitchlet-tools";

/**
 * Resolves a configured package to its managed mount point.
 * @param toolId - Registered package key.
 * @returns The validated path below the platform tool root.
 */
export function toolPackMountPath(toolId: string, version?: string): string {
  const id = ToolPackIdSchema.parse(toolId);
  return `${toolPackMountRoot}/${version === undefined ? id : `${id}@${ToolPackVersionSchema.parse(version)}`}`;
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

export const ToolPackUnmountRequestSchema = ToolPackMountRequestSchema.extend({
  mountOperationId: z.string().uuid(),
}).strict();
export type ToolPackUnmountRequest = z.infer<
  typeof ToolPackUnmountRequestSchema
>;

export const ToolPackUnmountReceiptSchema = ToolPackUnmountRequestSchema.extend(
  {
    ticketId: z.string().uuid(),
    toolId: ToolPackIdSchema,
    operationId: z.string().uuid(),
    status: z.literal("unmounted"),
  },
).strict();
export type ToolPackUnmountReceipt = z.infer<
  typeof ToolPackUnmountReceiptSchema
>;

/** Detach the one mount addressed by its original receipt. */
export const ExactToolPackUnmountRequestSchema =
  ToolPackMountRequestSchema.extend({
    operationId: z.uuid(),
  }).strict();
export type ExactToolPackUnmountRequest = z.infer<
  typeof ExactToolPackUnmountRequestSchema
>;

export const ExactToolPackUnmountReceiptSchema =
  ExactToolPackUnmountRequestSchema.extend({
    ticketId: z.uuid(),
    toolId: ToolPackIdSchema,
    status: z.literal("unmounted"),
  }).strict();
export type ExactToolPackUnmountReceipt = z.infer<
  typeof ExactToolPackUnmountReceiptSchema
>;
