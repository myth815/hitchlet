import { z } from "zod";

export const RemoteProtocolSchema = z.enum(["ssh", "rdp", "vnc"]);
const kind = z.enum(["device", "lease"]);

export const RemoteTargetSchema = z.object({
  kind,
  id: z.uuid(),
  name: z.string(),
  protocols: z.array(RemoteProtocolSchema),
});
export const RemoteTargetsSchema = z.array(RemoteTargetSchema);
export const OpenRemoteSessionSchema = z
  .object({
    kind,
    id: z.uuid(),
    protocol: RemoteProtocolSchema,
  })
  .strict();
export const RemoteSessionSchema = z.object({
  id: z.uuid(),
  destination: z.string().optional(),
  desktop: z
    .object({ username: z.string(), password: z.string().min(1) })
    .optional(),
});

export type RemoteProtocol = z.infer<typeof RemoteProtocolSchema>;
export type RemoteTarget = z.infer<typeof RemoteTargetSchema>;
export type OpenRemoteSession = z.infer<typeof OpenRemoteSessionSchema>;
export type RemoteSession = z.infer<typeof RemoteSessionSchema>;

export const EnableRemoteDesktopSchema = z.object({}).strict();

export const ConfiguredDesktopSchema = z.object({
  protocol: RemoteProtocolSchema.extract(["rdp", "vnc"]).nullable(),
});

export const RemoteDesktopStatusSchema = z.object({
  protocol: RemoteProtocolSchema.extract(["rdp", "vnc"]),
  state: z.enum(["ready", "manual", "unsupported", "unavailable"]),
});
