import { z } from "zod";

export const HealthResponseSchema = z
  .object({
    status: z.literal("ok"),
    // Health protocol stage reported by the controller.
    stage: z.literal("D05"),
    executionMode: z.enum([
      "disabled",
      "simulator",
      "docker",
      "tart",
      "hyperv",
      "registered",
    ]),
    recoveryState: z.enum(["ready", "recovering", "unavailable"]),
  })
  .strict();

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
