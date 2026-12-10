import { z } from "zod";

/** Independently drains an engine and keeps its host registered. */
export const EngineRetirementSchema = z
  .object({
    id: z.uuid(),
    nodeId: z.uuid(),
    phase: z.enum([
      "draining",
      "waiting_for_device",
      "waiting_for_restart",
      "retired",
    ]),
    pendingAllocations: z.number().int().nonnegative(),
    disposition: z
      .enum(["detached", "removed", "retained", "host_retired"])
      .nullable(),
  })
  .strict();

export type EngineRetirement = z.output<typeof EngineRetirementSchema>;

export const DeviceDockerRetireSchema = z
  .object({ operationId: z.uuid(), engineId: z.string().min(1).max(128) })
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
  })
  .strict();

export const DeviceVmEngineRetireResultSchema = z
  .object({
    type: z.enum(["removed", "retained", "retry", "restart_required"]),
  })
  .strict();
