import { z } from "zod";

export const DeviceHostStateSchema = z
  .object({
    bootId: z.uuid().optional(),
    presence: z.enum(["present", "absent", "unknown"]),
  })
  .strict();
export type DeviceHostState = z.infer<typeof DeviceHostStateSchema>;

export const WolRouteSchema = z
  .object({
    macAddress: z
      .string()
      .regex(/^(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}$/)
      .toLowerCase(),
    broadcastAddress: z.ipv4(),
    interfaceAddress: z.ipv4().optional(),
  })
  .strict();
export type WolRoute = z.infer<typeof WolRouteSchema>;

// Each entry belongs to an IPv4 subnet on the target, never the sender.
export const WolInterfaceSchema = z
  .object({
    name: z.string().min(1).max(128),
    macAddress: WolRouteSchema.shape.macAddress,
    address: z.ipv4(),
    prefix: z.number().int().min(1).max(30),
    controlPath: z.boolean().optional(),
    wireless: z.boolean().optional(),
    magic: z.boolean().optional(),
    shutdown: z.boolean().optional(),
  })
  .strict();
export const WolInterfacesSchema = z.array(WolInterfaceSchema).max(16);
export type WolInterface = z.infer<typeof WolInterfaceSchema>;
const WolOptionSchema = WolInterfaceSchema.extend({
  broadcastAddress: z.ipv4(),
  automatic: z.boolean(),
  relayName: z.string().min(1).optional(),
});
export type WolOption = z.infer<typeof WolOptionSchema>;

// The sender derives the destination from this local IPv4 address and prefix.
// No arbitrary packet, port or destination can be supplied over the channel.
export const DeviceWolRequestSchema = WolInterfaceSchema.pick({
  macAddress: true,
  prefix: true,
}).extend({ interfaceAddress: z.ipv4() });
export const DeviceWolReceiptSchema = z
  .object({
    state: z.enum(["sent", "unavailable"]),
  })
  .strict();

const settings = z
  .object({
    preference: z.enum(["regular", "standby"]).default("regular"),
    energySaving: z.boolean().default(false),
    idleMinutes: z.number().int().min(1).max(10080).default(30),
    graceMinutes: z.number().int().min(0).max(10080).default(5),
    wol: z
      .union([
        WolRouteSchema.extend({ disabled: z.literal(true).optional() }),
        z.object({ mode: z.literal("auto") }).strict(),
      ])
      .nullable()
      .default(null),
  })
  .strict();
export const AcRecoverySchema = z.enum(["always", "lastState", "off"]);
export type AcRecovery = z.infer<typeof AcRecoverySchema>;
export const PowerSettingsSchema = settings.extend({
  acRecoveryFallback: AcRecoverySchema.nullable().default(null),
});
// Only the read view includes device observations.
export const PowerSettingsViewSchema = PowerSettingsSchema.extend({
  reportedAcRecovery: AcRecoverySchema.nullable().default(null),
  wolOptions: z.array(WolOptionSchema).max(16).optional(),
});
export const PowerSettingsUpdateSchema = PowerSettingsSchema;
export type PowerSettings = z.infer<typeof PowerSettingsSchema>;
export type PowerSettingsUpdate = z.infer<typeof PowerSettingsUpdateSchema>;
export const InstancePowerActionSchema = z.enum([
  "shutdown",
  "restart",
  "wake",
  "forceShutdown",
  "forceRestart",
]);
export type InstancePowerAction = z.infer<typeof InstancePowerActionSchema>;
export const InstancePowerRequestSchema = z
  .object({ action: InstancePowerActionSchema })
  .strict();
export const DevicePowerRequestSchema = InstancePowerRequestSchema.extend({
  expectedBindingId: z.uuid().nullable().optional(),
  vmEngineOperationId: z.uuid().optional(),
  action: InstancePowerActionSchema.or(z.literal("restorePower")),
});
export type DevicePowerAction = z.infer<
  typeof DevicePowerRequestSchema
>["action"];
export const DevicePowerReceiptSchema = DevicePowerRequestSchema.omit({
  expectedBindingId: true,
  vmEngineOperationId: true,
}).extend({
  state: z.enum(["accepted", "rejected"]),
});
export const InstancePowerReceiptSchema = DevicePowerReceiptSchema.extend({
  action: InstancePowerActionSchema,
});
export type DevicePowerReceipt = z.infer<typeof DevicePowerReceiptSchema>;
export const DevicePowerViewSchema = z
  .object({
    bindingId: z.uuid().nullable().optional(),
    connected: z.boolean(),
    shutdown: z.boolean(),
    restart: z.boolean(),
    wake: z.boolean(),
    forceShutdown: z.boolean(),
    forceRestart: z.boolean(),
    restorePower: z.boolean(),
    protection: z.enum(["occupied", "unknown"]).nullable(),
    policyStatus: z.enum([
      "disabled",
      "unavailable",
      "no_wake",
      "login",
      "busy",
      "hold",
      "grace",
      "idle",
      "due",
      "transition",
      "review",
      "stopped",
      "partial",
    ]),
    idleSinceMs: z.number().int().nullable(),
    graceUntilMs: z.number().int().nullable(),
    affectedAllocations: z.number().int().nonnegative(),
  })
  .strict();
export type DevicePowerView = z.infer<typeof DevicePowerViewSchema>;
export const PowerSamplesSchema = z.array(
  z
    .object({
      atMs: z.number().int(),
      watts: z.number().nonnegative().nullable(),
    })
    .strict(),
);
