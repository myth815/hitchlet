import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { networkExitSchema } from "./network-destination.js";

const id = z.string().min(1).max(200);
const sha256 = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const cidr = z.string().min(3).max(64);
const port = z.number().int().min(1).max(65535);

const allowedEgress = z
  .object({
    cidr,
    protocol: z.enum(["tcp", "udp"]),
    ports: z.array(port).min(1).max(4096),
  })
  .strict();

const managementDenyRule = z
  .object({
    cidr,
    protocol: z.enum(["any", "tcp", "udp"]),
    ports: z.union([z.literal("any"), z.array(port).min(1).max(4096)]),
  })
  .strict();

/** An isolated project's membership and optional exit are not native IP grants.
 * The controller retains the provider route and credentials. */
export const tartProjectNetworkSchema = z
  .object({
    networkId: z.uuid(),
    access: z
      .object({
        gatewayId: z.uuid(),
        groupId: z.string().regex(/^[a-zA-Z0-9_-]+$/u),
      })
      .strict(),
    nodeIds: z.array(z.uuid()).min(1),
    exit: z
      .object({
        name: networkExitSchema,
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict()
      .optional(),
  })
  .strict();
export type TartProjectNetwork = z.infer<typeof tartProjectNetworkSchema>;

/** The native link permits only the original SSH access path. */
export const tartProjectGrantSchema = z
  .object({
    mode: z.literal("isolated_vm"),
    enforcement: z.literal("tart_agent"),
    verificationRequired: z.literal(true),
    ipv6: z.literal("disabled"),
    allowedEgress: z.tuple([]),
    allowedIngressSourceCidrs: z.array(z.cidrv4()).min(1).max(1024),
    tartProject: tartProjectNetworkSchema,
    exit: networkExitSchema.optional(),
  })
  .refine((grant) => grant.exit === grant.tartProject.exit?.name);

/** Frozen subset of the resolved VM network contract needed by Tart Softnet. */
const baseTartNetworkPlanSchema = z
  .object({
    grantId: id,
    revisionId: id,
    frozenPlatformDenyRevisionId: id,
    platformDenyRevisionId: id,
    mode: z.literal("isolated_vm"),
    enforcement: z.literal("tart_agent"),
    ipv6: z.enum(["disabled", "verified_equivalent"]),
    allowedEgress: z.array(allowedEgress).max(1024),
    allowedIngressSourceCidrs: z.array(cidr).max(1024),
    accessSourceCidrs: z.array(cidr).max(1024),
    accessPorts: z.array(port).max(128),
    managementDenyRules: z.array(managementDenyRule).max(4096),
    contractHash: sha256,
  })
  .strict();

const isolatedTartNetworkPlanSchema = baseTartNetworkPlanSchema.extend({
  tartProject: tartProjectNetworkSchema.optional(),
});
const trustedNatTartNetworkPlanSchema = baseTartNetworkPlanSchema.extend({
  mode: z.literal("trusted_nat"),
  enforcement: z.literal("tart_nat"),
  ipv6: z.literal("not_enforced"),
});
export const tartNetworkPlanSchema = z.discriminatedUnion("mode", [
  isolatedTartNetworkPlanSchema,
  trustedNatTartNetworkPlanSchema,
]);

export type TartNetworkPlan = z.infer<typeof tartNetworkPlanSchema>;

const tartNetworkPlanWithoutHashSchema = z.union([
  isolatedTartNetworkPlanSchema.omit({ contractHash: true }),
  trustedNatTartNetworkPlanSchema.omit({ contractHash: true }),
]);

/** Stable canonical form used to bind the full source and access contract. */
export function canonicalTartNetworkPlan(value: unknown): string {
  const parsed = tartNetworkPlanSchema.safeParse(value);
  if (parsed.success) {
    const plan: Record<string, unknown> = { ...parsed.data };
    delete plan.contractHash;
    return canonicalJson(plan);
  }
  return canonicalJson(tartNetworkPlanWithoutHashSchema.parse(value));
}
