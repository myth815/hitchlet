import { z } from "zod";
import { networkDestinationSchema } from "./network-destination.js";
import { runtimeMemberLinkSchema } from "./container-group.js";

const id = z.string().min(1).max(200);
const sha256 = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const cidr = z.string().min(3).max(64);
const ports = z.union([
  z.literal("any"),
  z.array(z.number().int().min(1).max(65535)).min(1),
]);
const networkRule = z
  .object({
    cidr,
    protocol: z.enum(["any", "tcp", "udp"]),
    ports,
  })
  .strict();
const publishedPort = z
  .object({
    containerId: id,
    protocol: z.enum(["tcp", "udp"]),
    hostPort: z.number().int().min(1).max(65535),
    containerPort: z.number().int().min(1).max(65535),
    hostAddress: z.string().min(2).max(64),
  })
  .strict();

/** Small, internal protocol for the fixed Linux Docker iptables executor. */
export const runtimeNetworkPlanSchema = z
  .object({
    installationId: id,
    runtimeIdentityId: id,
    nativeEngineId: id,
    allocationId: id,
    generation: z.number().int().positive(),
    operationId: id,
    controlVersion: z.number().int().positive(),
    networkId: id,
    networkName: id,
    networkSubnet: cidr,
    containerIds: z.array(id),
    isolatedProject: z.literal(true).optional(),
    // A group's peer belongs to its workload, never the first enumerated member.
    isolatedWorkloadId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    isolatedStateId: z.uuid().optional(),
    isolatedReplacementId: z.uuid().optional(),
    isolatedPeerId: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    memberLinks: z.array(runtimeMemberLinkSchema).min(1).optional(),
    bridgeInterface: z.string().regex(/^[a-zA-Z0-9_.-]{1,15}$/),
    bridgeGateway: z.string().min(2).max(64),
    userlandProxy: z.boolean(),
    publishedPorts: z.array(publishedPort),
    grantId: id,
    networkRevisionId: id,
    frozenDenyRevisionId: id,
    effectiveDenyRevisionId: id,
    ingressSourceCidrs: z.array(cidr),
    egress: z.array(networkDestinationSchema),
    managementDeny: z.array(networkRule),
    expectedRulesetHash: sha256,
  })
  .strict();

const linksBound = (v: { plan: z.infer<typeof runtimeNetworkPlanSchema> }) =>
  v.plan.memberLinks === undefined ||
  v.plan.memberLinks.every(
    (l) =>
      v.plan.containerIds.includes(l.fromContainerId) &&
      v.plan.containerIds.includes(l.toContainerId),
  );

const envelope = z.object({
  installationId: id,
  runtimeIdentityId: id,
  agentId: id,
  commandId: id,
  operationId: id,
  allocationId: id,
  generation: z.number().int().positive(),
  controlVersion: z.number().int().positive(),
  controllerEpoch: z.number().int().positive(),
  deadline: z.string().datetime({ offset: true }),
  contentHash: sha256,
});

const commandBase = envelope
  .extend({ plan: runtimeNetworkPlanSchema })
  .strict();

export const runtimeNetworkCommandSchema = z
  .discriminatedUnion("kind", [
    commandBase
      .extend({ kind: z.literal("network.ensure") })
      .refine(
        (value) => value.plan.containerIds.length > 0,
        "ensure needs container evidence",
      )
      .refine(linksBound, "ensure needs all member link containers"),
    commandBase
      .extend({ kind: z.literal("network.inspect") })
      .refine(
        (value) => value.plan.containerIds.length > 0,
        "inspect needs container evidence",
      )
      .refine(linksBound, "inspect needs all member link containers"),
    commandBase.extend({ kind: z.literal("network.revoke") }),
    commandBase
      .extend({ kind: z.literal("network.remove") })
      .refine(
        (value) => value.plan.containerIds.length === 0,
        "remove requires empty container list",
      ),
  ])
  .refine(
    (c) =>
      c.plan.isolatedWorkloadId === undefined ||
      (c.plan.isolatedProject === true &&
        (c.kind === "network.revoke" ||
          c.kind === "network.remove" ||
          (!!c.plan.memberLinks &&
            c.plan.containerIds.length === 2 &&
            c.plan.containerIds.includes(c.plan.isolatedWorkloadId)))),
    "Group workload identity requires an isolated project and bound links",
  )
  .refine(
    (c) =>
      c.plan.isolatedStateId === undefined || c.plan.isolatedProject === true,
    "Project state requires an isolated network",
  )
  .refine(
    (c) =>
      c.plan.isolatedReplacementId === undefined ||
      (c.plan.isolatedStateId !== undefined &&
        (c.kind === "network.revoke" || c.kind === "network.remove")),
    "Replacement identity requires isolated project cleanup",
  )
  .refine(
    (c) =>
      c.plan.isolatedPeerId === undefined ||
      (c.plan.isolatedProject === true &&
        (c.kind === "network.revoke" || c.kind === "network.remove")),
    "Peer cleanup identity requires isolated project revocation",
  );

export const runtimeNetworkResultSchema = z
  .object({
    commandId: id,
    operationId: id,
    allocationId: id,
    generation: z.number().int().positive(),
    nativeEngineId: id.nullable(),
    status: z.enum([
      "installed",
      "revoked",
      "removed",
      "present",
      "absent",
      "unknown",
    ]),
    rulesetHash: sha256.nullable(),
    verifiedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type RuntimeNetworkPlan = z.infer<typeof runtimeNetworkPlanSchema>;
export type RuntimeNetworkCommand = z.infer<typeof runtimeNetworkCommandSchema>;
export type RuntimeNetworkResult = z.infer<typeof runtimeNetworkResultSchema>;

export { canonicalJson as canonicalRuntimeNetworkValue } from "./canonical-json.js";
