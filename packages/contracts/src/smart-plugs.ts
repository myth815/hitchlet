import { z } from "zod";
const site = z.string().trim().min(1).max(128);
const name = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const id = z.uuid();
const subnet = z.cidrv4().refine((value) => {
  const prefix = Number(value.split("/")[1]);
  return prefix >= 1 && prefix <= 30;
}, "Expected an IPv4 broadcast subnet with a prefix from 1 to 30");
export const PlugScanSiteSchema = z.strictObject({
  siteId: site.default("local"),
});
export const PlugScanSettingsSchema = PlugScanSiteSchema.extend({
  subnets: z.array(subnet).min(1).nullable(),
});
export const PlugScanSettingsViewSchema = PlugScanSettingsSchema.extend({
  detectedSubnets: z.array(subnet),
  effectiveSubnets: z.array(subnet),
  routedSubnets: z.array(subnet),
});
export type PlugScanSettings = z.infer<typeof PlugScanSettingsSchema>;
export type PlugScanSettingsView = z.infer<typeof PlugScanSettingsViewSchema>;

export const PlugScanSchema = PlugScanSiteSchema.extend({
  address: z.ipv4().optional(),
});
const provider = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const PlugProviderSchema = z.strictObject({
  id: provider,
  name,
  credential: z.strictObject({ hint: name }).nullable(),
  models: z.array(name).optional(),
});
export type PlugProvider = z.infer<typeof PlugProviderSchema>;
export const PlugInputSchema = PlugScanSchema.extend({
  provider: provider.optional(),
  deviceId: name,
  name: name.optional(),
  token: z.string().min(1).max(4096).optional(),
});
export const PlugEditSchema = PlugInputSchema.omit({
  siteId: true,
  provider: true,
  deviceId: true,
});
export const PlugBindingSchema = z.strictObject({
  peripheralId: id.nullable(),
  expectedBindingId: id.nullable(),
});
export const PlugAbandonSchema = z.strictObject({
  operationId: id,
  bindingId: id,
});
export const PlugRemovalSchema = PlugBindingSchema.pick({
  expectedBindingId: true,
});
export const PlugListQuerySchema = z.strictObject({ machineId: id.optional() });
export const PlugDiscoverySchema = z.strictObject({
  candidates: z.array(
    z.strictObject({
      provider,
      deviceId: name,
      address: z.ipv4(),
      sources: z.array(z.string()),
    }),
  ),
  paths: z.number().int().nonnegative(),
});
export const SmartPlugSchema = z.strictObject({
  peripheralId: id,
  siteId: site,
  provider,
  deviceId: name,
  name,
  model: name.nullable(),
  metered: z.boolean().nullable(),
  address: z.ipv4().nullable(),
  credential: z.boolean(),
  status: z.enum(["pending", "verified", "offline", "mismatch", "relayOnly"]),
  on: z.boolean().nullable(),
  watts: z.number().nonnegative().nullable(),
  lastSeen: z.number().int().nullable(),
  machineId: id.nullable(),
  machineName: z.string().nullable(),
  bindingId: id.nullable(),
  pendingOperationId: id.nullable(),
  selectable: z.boolean(),
});
export const PlugListSchema = z.strictObject({
  providers: z.array(PlugProviderSchema),
  plugs: z.array(SmartPlugSchema),
  sites: z.array(site),
  bindingId: id.nullable(),
  canChange: z.boolean(),
});
export const MiioRequestSchema = z.strictObject({
  interfaceAddress: z.ipv4(),
  address: z.ipv4().optional(),
  packet: z.base64().max(2732),
});
export const MiioRepliesSchema = z
  .array(z.strictObject({ address: z.ipv4(), packet: z.base64().max(2732) }))
  .max(64);
export type SmartPlug = z.infer<typeof SmartPlugSchema>;
export type PlugInput = z.input<typeof PlugInputSchema>;
export type PlugBinding = z.infer<typeof PlugBindingSchema>;
export type PlugDiscovery = z.infer<typeof PlugDiscoverySchema>;
