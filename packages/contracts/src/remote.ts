import { z } from "zod";
import { DesktopPackSchema } from "./desktop-packs.js";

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
    desktop: DesktopPackSchema.optional(),
  })
  .strict()
  .refine(({ protocol, desktop }) => !desktop || protocol === "vnc");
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

export const EnableRemoteDesktopSchema = z
  .object({ desktop: DesktopPackSchema.optional() })
  .strict();

export const DisableRemoteDesktopSchema = z
  .object({ desktop: DesktopPackSchema })
  .strict();

const graphicalProtocol = RemoteProtocolSchema.extract(["rdp", "vnc"]);

export const DesktopSetupReasonSchema = z.enum([
  "offline",
  "device_service_required",
  "device_service_update",
  "account_unavailable",
  "linux_system",
  "windows_edition",
  "macos_screen_sharing",
  "macos_account_access",
  "desktop_port_busy",
  "desktop_tool_unavailable",
  "desktop_unreachable",
]);

/** The configured protocol and the protocol this device can configure. */
export const ConfiguredDesktopSchema = z.object({
  protocol: graphicalProtocol.nullable(),
  setupProtocol: graphicalProtocol.nullable(),
  reason: DesktopSetupReasonSchema.optional(),
  desktop: DesktopPackSchema.optional(),
  desktops: z.array(DesktopPackSchema).optional(),
});

export const RemoteDesktopStatusSchema = z.object({
  protocol: graphicalProtocol,
  state: z.enum(["ready", "manual", "unsupported", "unavailable"]),
  reason: DesktopSetupReasonSchema.optional(),
  desktop: DesktopPackSchema.optional(),
});
