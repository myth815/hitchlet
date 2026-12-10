import { z } from "zod";
import { HostCleanupTargetSchema } from "./host-enrollment.js";

/** Exact original grant and account identity forwarded through the replacement device. */
export const LegacySshHandoffDeviceRequestSchema =
  HostCleanupTargetSchema.extend({
    installationId: z.uuid(),
    operationId: z.uuid(),
  }).strict();

export const LegacySshHandoffDeviceReceiptSchema = z
  .object({ phase: z.enum(["waiting", "completed", "preserved"]) })
  .strict();
