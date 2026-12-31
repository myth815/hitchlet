import { z } from "zod";

export const VM_RUNTIME_REQUEST_BYTES = 256 * 1024;
export const VM_RUNTIME_RESPONSE_BYTES = 1024 * 1024;
/** Largest duration an individual Node.js Runtime timer can represent. */
export const MAX_RUNTIME_TIMER_MS = 2_147_483_647;
export const VmRuntimeDeviceRequestSchema = z
  .object({
    nativeRuntimeNamespaceId: z.uuid(),
    request: z.record(z.string(), z.unknown()),
  })
  .strict();

export const VmRuntimePipeRequestSchema = VmRuntimeDeviceRequestSchema.extend({
  id: z.uuid(),
  operation: z.enum(["facts", "action", "content", "archive"]),
}).strict();

export const VmRuntimeExchangeResultSchema = z
  .object({
    status: z.number().int().min(200).max(599),
    body: z.unknown().optional(),
  })
  .strict();

export type VmRuntimeExchangeResult = z.infer<
  typeof VmRuntimeExchangeResultSchema
>;
