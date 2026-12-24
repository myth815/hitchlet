import type { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";

/** Validated Node Runtime profile shared by recovery and monitoring ports. */
export type NodeRuntimeProfile = ReturnType<typeof NodeRuntimeConfigSchema.parse>;
