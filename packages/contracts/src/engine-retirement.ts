import { z } from "zod";

export const EngineRetirementActionSchema = z.enum(["detach", "uninstall"]);
export type EngineRetirementAction = z.infer<
  typeof EngineRetirementActionSchema
>;

export const EngineRetirementRequestSchema = z
  .object({ action: EngineRetirementActionSchema.default("detach") })
  .strict();

/** Independently drains an engine and keeps its host registered. */
export const EngineRetirementSchema = z
  .object({
    id: z.uuid(),
    nodeId: z.uuid(),
    phase: z.enum([
      "draining",
      "waiting_for_device",
      "waiting_for_restart",
      "waiting_for_dependencies",
      "retired",
    ]),
    action: EngineRetirementActionSchema.optional(),
    pendingAllocations: z.number().int().nonnegative(),
    disposition: z
      .enum(["detached", "removed", "retained", "host_retired"])
      .nullable(),
  })
  .strict();

export type EngineRetirement = z.output<typeof EngineRetirementSchema>;

export const DeviceDockerRetireSchema = z
  .object({
    operationId: z.uuid(),
    engineId: z.string().min(1).max(128),
    uninstall: z.literal(true),
  })
  .strict();

export const DeviceDockerRetireResultSchema = z
  .object({ type: z.enum(["removed", "retained", "retry"]) })
  .strict();

export const DeviceVmEngineRetireSchema = z
  .object({
    operationId: z.uuid(),
    provider: z.enum(["hyperv", "tart"]),
    installationId: z.uuid(),
    nativeRuntimeNamespaceId: z.uuid(),
    removeEngine: z.boolean(),
    uninstall: z.literal(true).optional(),
  })
  .strict();

export const DeviceVmEngineRetireResultSchema = z
  .object({
    type: z.enum(["removed", "retained", "retry", "restart_required"]),
  })
  .strict();
