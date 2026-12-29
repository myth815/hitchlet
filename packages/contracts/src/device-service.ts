import { z } from "zod";

/** Request an independent stream for a service already bound to this session. */
export const DeviceServiceOpenSchema = z
  .object({
    type: z.literal("service.open"),
    serviceId: z.uuid(),
    id: z.uuid(),
  })
  .strict();

export type DeviceServiceOpen = z.infer<typeof DeviceServiceOpenSchema>;

export type DeviceServiceReply = {
  readonly type: "service.ready" | "service.rejected";
  readonly id: string;
};
