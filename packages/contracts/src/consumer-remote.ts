import { z } from "zod";
import { DesktopPackSchema } from "./desktop-packs.js";
export { DesktopPackSchema, type DesktopPack } from "./desktop-packs.js";

export const LeaseDesktopProtocolSchema = z.enum(["ssh", "vnc"]);
export type LeaseDesktopProtocol = z.infer<typeof LeaseDesktopProtocolSchema>;

const serviceState = z.enum([
  "closed",
  "opening",
  "ready",
  "closing",
  "unavailable",
]);
export const LeaseRemoteStatusSchema = z.array(
  z
    .object({
      protocol: LeaseDesktopProtocolSchema,
      state: serviceState,
      issue: z.string().nullable(),
      desktop: DesktopPackSchema.optional(),
      desktops: z.array(DesktopPackSchema).optional(),
    })
    .strict(),
);
export const LeaseRemoteChangeSchema = z
  .object({
    protocol: LeaseDesktopProtocolSchema,
    enabled: z.boolean(),
    desktop: DesktopPackSchema.optional(),
  })
  .strict()
  .refine((value) => !value.desktop || value.protocol === "vnc");

export const DockerConsumerTunnelSchema = z
  .object({
    installationId: z.uuid(),
    runtimeIdentityId: z.uuid(),
    engineId: z.string().min(1).max(128),
    allocationId: z.uuid(),
    operationId: z.uuid(),
    generation: z.number().int().positive(),
    containerId: z.string().regex(/^[a-f0-9]{64}$/u),
    contractHash: z.string().regex(/^[a-f0-9]{64}$/u),
    protocol: LeaseDesktopProtocolSchema,
    expiresAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type DockerConsumerTunnel = z.infer<typeof DockerConsumerTunnelSchema>;

export const leaseRemotePorts: Readonly<Record<LeaseDesktopProtocol, number>> =
  {
    ssh: 22220,
    vnc: 25900,
  };
