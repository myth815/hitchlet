import {
  PowerExecutionStartSchema,
  PowerExecutionCommandSchema,
  PowerExecutionSchema,
  MachinePowerExecutionStatusSchema,
} from "./power-execution.js";
import { z } from "zod";
import { ResourceNodeStatusSchema } from "./resource-node-status.js";
import { DockerFailureSchema } from "./execution-diagnostic.js";
import { supportsContainerEntrypoint } from "./container-entrypoint.js";
import { networkDestinationSchema } from "./network-destination.js";
import {
  containerGroupSchema,
  containerGroupFromRequirements,
} from "./container-group.js";
import {
  StorageRequestSchema,
  ResourceContractSchema,
  RevokeRequestSchema,
  TicketViewSchema,
} from "./schemas.js";
import { ManagementSchemas as M } from "./management.js";
import { tartRuntimeFactsSchema } from "./tart-transport.js";
import { hyperVRuntimeFactsSchema } from "./hyperv-runtime.js";
import { dockerToolSessionSchema } from "./runtime-tool-pack.js";
import { MachineDisplayNameSchema } from "./host-enrollment.js";

const id = z.string().uuid();
const admissionState = z.enum(["enabled", "draining", "disabled"]);
const nodeHealth = z.enum(["healthy", "degraded", "unknown", "lost"]);
const minimumResources = z
  .object({
    cpuMillis: z.number().int().positive(),
    memoryMiB: z.number().int().positive(),
    scratchMiB: z.number().int().nonnegative(),
  })
  .strict();
/** Native Hyper-V Ubuntu with an operator-owned Docker management channel. */
export const HYPERV_UBUNTU_PLATFORM_BOOTSTRAP = "hyperv-platform-ubuntu-v1";
export const MachineResourcesSchema = z
  .object({
    cpuMillis: z.number().int().nonnegative().safe(),
    memoryMiB: z.number().int().nonnegative().safe(),
    scratchMiB: z.number().int().nonnegative().safe(),
  })
  .strict();
const bootstrap = z
  .object({
    mechanism: z.string().min(1),
    contractVersion: z.string().min(1),
    identityReset: z.literal(true),
  })
  .strict();
const requirements = z
  .object({
    bootstrap,
    requiredCapabilities: z.array(z.string().min(1)).default([]),
    containerGroup: containerGroupSchema.optional(),
  })
  .strict();
const access = z
  .object({
    accessProtocols: z.array(z.enum(["ssh", "rdp", "vnc"])),
    ports: z.array(z.number().int().min(1).max(65535)),
    account: z.string().min(1),
    allowedSourceCidrs: z.array(z.string()),
    discovery: z.string().min(1),
    readiness: z.string().min(1),
  })
  .strict();
const networkPolicy = z
  .object({
    /** Each backend freezes its own declared mode. Omitted Docker mode retains filtered leases. */
    tartMode: z.enum(["trusted_nat", "isolated"]).optional(),
    dockerMode: z.enum(["bridge", "filtered"]).optional(),
    allowedEgress: z.array(networkDestinationSchema),
    allowedIngressSourceCidrs: z.array(z.string().min(1)),
    ipv6: z.enum(["disabled", "verified_equivalent"]),
  })
  .strict()
  .refine(
    (p) =>
      p.dockerMode !== "bridge" ||
      (p.allowedEgress.length === 0 &&
        p.allowedIngressSourceCidrs.length === 0 &&
        p.ipv6 === "disabled"),
    {
      message:
        "Docker bridge mode uses native networking without fine-grained ingress/egress rules",
    },
  );
const storageConfig = z
  .object({
    sourceRef: z.string().min(1),
    allowedSubpaths: z.array(z.string().min(1)).min(1),
    allowedModes: z.array(z.enum(["read_only", "read_write"])).min(1),
  })
  .strict();
const sha = z.string().regex(/^sha256:[a-f0-9]{64}$/);
function validateDraftPlatform(
  value: {
    backendKind: "docker" | "tart" | "hyperv";
    kind: "container" | "vm";
    architecture: "amd64" | "arm64";
    guestOs: "linux" | "macos" | "windows";
    artifactRef: string;
    bootstrap?: unknown;
    requirements?: { bootstrap: unknown; containerGroup?: unknown };
    containerGroup?: unknown;
    access: z.infer<typeof access>;
  },
  context: z.RefinementCtx,
) {
  const requirements = value.requirements ?? {
    bootstrap: value.bootstrap,
    ...(value.containerGroup === undefined
      ? {}
      : { containerGroup: value.containerGroup }),
  };
  const parsedBootstrap = bootstrap.safeParse(requirements.bootstrap);
  if (
    parsedBootstrap.success &&
    parsedBootstrap.data.mechanism === HYPERV_UBUNTU_PLATFORM_BOOTSTRAP &&
    (value.backendKind !== "hyperv" ||
      value.kind !== "vm" ||
      value.guestOs !== "linux")
  )
    context.addIssue({
      code: "custom",
      path: ["bootstrap"],
      message: "Ubuntu platform bootstrap requires a Linux Hyper-V VM",
    });
  try {
    const group = containerGroupFromRequirements(requirements);
    if (
      group &&
      (value.backendKind !== "docker" ||
        value.kind !== "container" ||
        !supportsContainerEntrypoint(requirements, value.access))
    )
      throw new Error("Container group requires the no-access Docker recipe");
  } catch (error) {
    context.addIssue({
      code: "custom",
      path: ["containerGroup"],
      message:
        error instanceof Error ? error.message : "Invalid container group",
    });
  }
  if (
    (!value.access.accessProtocols.length || !value.access.ports.length) &&
    !(
      value.backendKind === "docker" &&
      value.kind === "container" &&
      supportsContainerEntrypoint(requirements, value.access)
    )
  )
    context.addIssue({
      code: "custom",
      path: ["access"],
      message: "Empty access requires the fixed container entrypoint recipe",
    });
  if (value.backendKind === "docker") {
    if (
      value.kind !== "container" ||
      value.guestOs !== "linux" ||
      !/^.+@sha256:[a-f0-9]{64}$/.test(value.artifactRef)
    )
      context.addIssue({
        code: "custom",
        message:
          "Docker artifacts must be Linux containers pinned by OCI digest",
        path: ["artifactRef"],
      });
    return;
  }
  if (value.backendKind === "hyperv") {
    if (
      value.kind !== "vm" ||
      value.architecture !== "amd64" ||
      !["windows", "linux"].includes(value.guestOs) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.artifactRef)
    )
      context.addIssue({
        code: "custom",
        message:
          "Hyper-V artifacts must name a local amd64 Windows or Linux VM template",
        path: ["artifactRef"],
      });
    return;
  }
  if (
    value.kind !== "vm" ||
    value.architecture !== "arm64" ||
    !["linux", "macos"].includes(value.guestOs) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.artifactRef)
  )
    context.addIssue({
      code: "custom",
      message:
        "Tart artifacts must name an immutable local arm64 Linux or macOS VM template",
      path: ["artifactRef"],
    });
}
export type AdminImageValidationRequest = z.input<
  typeof ImageValidationRequestSchema
>;
export type AdminImageVersionSummary = z.infer<
  typeof AdminImageVersionSummarySchema
>;
export type AdminValidationHistoryItem = z.infer<
  typeof AdminValidationHistoryItemSchema
>;
export type AdminImageAliasView = z.infer<typeof AdminImageAliasViewSchema>;
export type AdminDraftVersionView = z.infer<typeof DraftVersionViewSchema>;
export const ProviderOperationReceiptSchema = z
  .object({
    operationId: id,
    state: z.enum(["planned", "running", "unknown", "succeeded"]),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    retryable: z.boolean(),
    result: z
      .object({
        connectionId: id.optional(),
        engineId: z.string().min(1).optional(),
        connectionRevisionId: id.optional(),
        revision: z.number().int().positive().optional(),
        duplicateRuntime: z.boolean().optional(),
        errorCode: z.string().optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const MachineInputSchema = z
  .object({
    /** Standalone physical Host qualification, with no implied external Docker infrastructure. */
    powerOnly: z.boolean().optional(),
    name: z.string().min(1).max(120),
    hostOs: z.enum(["linux", "windows", "macos"]),
    architecture: z.enum(["amd64", "arm64"]),
    capacity: minimumResources,
  })
  .strict();
export const MachineDisplayNameUpdateSchema = z
  .object({ name: MachineDisplayNameSchema })
  .strict();
export const MachineDisplayNameReceiptSchema =
  MachineDisplayNameUpdateSchema.extend({
    machineId: id,
  });
export const HumanUsePolicySchema = z
  .object({
    blockShutdownForAnyInteractiveSession: z.literal(true),
    blockShutdownOnUnknownPresence: z.literal(true),
    maximumObservationAgeSeconds: z.number().int().min(1).max(3600),
    admissionDuringInteraction: z.enum(["block_new", "within_reserved_budget"]),
    /** Explicit, time-bounded compute consent only; never permits power or attests idle work. */
    unmanagedComputeConsentUntilMs: z
      .number()
      .int()
      .positive()
      .safe()
      .optional(),
    /** humanReserved is included in systemReserve; it must never be subtracted twice. */
    humanReserved: MachineResourcesSchema,
    systemReserve: MachineResourcesSchema,
    /** Physical root claim envelope, including infrastructure backing. Child claims are not charged twice. */
    unattendedMaximum: MachineResourcesSchema,
    attendedMaximum: MachineResourcesSchema,
    cpuPressureLimitPercent: z.number().finite().min(1).max(100),
    memoryPressureLimitPercent: z.number().finite().min(1).max(100),
  })
  .strict()
  .superRefine((policy, ctx) => {
    for (const resource of ["cpuMillis", "memoryMiB", "scratchMiB"] as const) {
      if (policy.attendedMaximum[resource] > policy.unattendedMaximum[resource])
        ctx.addIssue({
          code: "custom",
          path: ["attendedMaximum", resource],
          message: "attended ceiling cannot exceed unattended ceiling",
        });
      if (policy.humanReserved[resource] > policy.systemReserve[resource])
        ctx.addIssue({
          code: "custom",
          path: ["humanReserved", resource],
          message:
            "human reserve is included in system reserve and cannot exceed it",
        });
      if (
        policy.unattendedMaximum[resource] + policy.systemReserve[resource] >
          Number.MAX_SAFE_INTEGER ||
        policy.attendedMaximum[resource] + policy.systemReserve[resource] >
          Number.MAX_SAFE_INTEGER
      )
        ctx.addIssue({
          code: "custom",
          path: ["systemReserve", resource],
          message: "resource budget exceeds safe integer range",
        });
    }
  });
/** An engine's verified connection is independent of placement eligibility. */
const engineConnection = z.enum(["unverified", "verified"]);
const runtimeReleaseLabel = z.string().trim().min(1).max(160);
const dockerDistribution = z.enum(["Colima", "Docker Desktop"]);

/** The management binding of each engine domain attached to an OS. */
export const HostEngineBindingSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("docker-engine"),
      provider: z.enum(["docker"]),
      connection: engineConnection,
      distribution: dockerDistribution.optional(),
      version: runtimeReleaseLabel.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("virtual-machine-engine"),
      provider: z.enum(["hyperv", "tart"]),
      connection: engineConnection,
    })
    .strict(),
]);

/** Engine facts from proved or pending Inventory bindings. */
export type HostEngineBinding = z.infer<typeof HostEngineBindingSchema>;

/** Platform facts used by the inventory topology. */
const topologyRuntime = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("os"),
      os: z.enum(["linux", "windows", "macos"]),
      architecture: z.enum(["amd64", "arm64"]),
      release: runtimeReleaseLabel.optional(),
    })
    .strict(),
  ...HostEngineBindingSchema.options,
]);

export const MachineDependencyViewSchema = z
  .object({
    machineId: id,
    name: z.string(),
    source: z.enum(["local", "cloud"]),
    cloudAccountId: id.nullable(),
    usageMode: z.enum(["shared", "dedicated"]),
    admission: admissionState,
    hostObservation: z
      .object({
        state: z.enum(["fresh", "stale", "missing", "revoked"]),
        humanPresence: z.enum(["present", "absent", "unknown"]),
        cpuPercent: z.number().nullable(),
        /** Legacy raw used ratio, retained for diagnostics only; never an admission/power signal. */
        memoryPercent: z.number().nullable(),
        /** Available-derived estimate (100 - OS available percentage), not raw used RAM. */
        memoryPressurePercent: z.number().nullable().default(null),
        memoryPressureSource: z
          .enum([
            "linux_memavailable",
            "macos_memory_pressure_free",
            "windows_global_memory_status_ex",
          ])
          .nullable()
          .default(null),
        unmanagedActivityHold: z.boolean().nullable(),
        receivedAtMs: z.number().int().nonnegative().nullable(),
        probeStatus: z.enum(["complete", "partial", "failed"]).nullable(),
        sessionsComplete: z.boolean().nullable(),
        interactiveSessionCount: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    capacity: minimumResources,
    systemReserve: MachineResourcesSchema,
    humanUsePolicy: HumanUsePolicySchema.nullable(),
    policySource: z.enum([
      "configured",
      "manual_inventory_frozen_budget",
      "missing",
    ]),
    physicalUsage: MachineResourcesSchema,
    workloadUsage: MachineResourcesSchema,
    shutdownDisabledReasons: z.array(z.string()),
    /** Present when the application has read the trusted native executor state. */
    powerExecution: MachinePowerExecutionStatusSchema.optional(),
    holds: z.array(
      z.object({ id, kind: z.string(), reason: z.string() }).strict(),
    ),
    dependencyTree: z.array(
      z
        .object({
          key: z.string(),
          parentKey: z.string().nullable(),
          kind: z.enum(["machine", "pool", "node", "allocation"]),
          id,
          name: z.string(),
          purpose: z.string().nullable(),
          claimed: MachineResourcesSchema,
          runtime: topologyRuntime.optional(),
          status: ResourceNodeStatusSchema.optional(),
        })
        .strict(),
    ),
    canAdmitTenants: z.boolean(),
    disabledReasons: z.array(z.string()),
    nodes: z.array(
      z
        .object({
          id,
          name: z.string(),
          admission: admissionState,
          observedHealth: nodeHealth,
          poolId: id,
          parentAllocationId: id.nullable(),
          dependencies: z.array(z.string()),
          version: z.number().int().positive(),
          admissionMode: z.enum([
            "observed_host",
            "constant_online_manual_inventory",
          ]),
          canAdmit: z.boolean(),
          disabledReasons: z.array(z.string()),
          available: MachineResourcesSchema,
          admissionAssurance: z.enum([
            "manual_inventory_trial",
            "bounded_partial_host",
            "complete_host",
            "unavailable_host",
          ]),
          limitations: z.array(z.string()),
        })
        .strict(),
    ),
    version: z.number().int().positive(),
  })
  .strict();
export const MachinePolicyUpdateSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    policy: HumanUsePolicySchema,
  })
  .strict();
export const MachinePolicyReceiptSchema = z
  .object({
    machineId: id,
    version: z.number().int().positive(),
    policy: HumanUsePolicySchema,
  })
  .strict();
export const MachinePolicyDryRunSchema = z
  .object({
    machine: MachineDependencyViewSchema,
    canApply: z.boolean(),
    updateDisabledReasons: z.array(z.string()),
  })
  .strict();
/** Collaborator maintenance usage is a power hold, not a tenant-admission veto. */
export const MaintenanceHoldInputSchema = z
  .object({ reason: z.string().trim().min(1).max(1000) })
  .strict();
export const MaintenanceHoldReleaseSchema = z.object({}).strict();
export const MaintenanceHoldReceiptSchema = z
  .object({
    id,
    machineId: id,
    reason: z.string().min(1).max(1100),
    createdByConsumerId: id,
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.null(),
    releasedAtMs: z.number().int().nonnegative().nullable(),
    state: z.enum(["active", "released"]),
  })
  .strict();
export type MaintenanceHoldReceipt = z.infer<
  typeof MaintenanceHoldReceiptSchema
>;
export type HumanUsePolicy = z.infer<typeof HumanUsePolicySchema>;
export type MachineDependencyView = z.infer<typeof MachineDependencyViewSchema>;
export const NodeAdmissionModeSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    mode: z.enum(["observed_host", "constant_online_manual_inventory"]),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict();
export type NodeAdmissionModeUpdate = z.input<typeof NodeAdmissionModeSchema>;
export const NodeAdmissionModeReceiptSchema = z
  .object({
    nodeId: id,
    version: z.number().int().positive(),
    mode: z.enum(["observed_host", "constant_online_manual_inventory"]),
  })
  .strict();
export const NodeInputSchema = z
  .object({ name: z.string().min(1).max(120), machineId: id, connectionId: id })
  .strict();
const secretRef = z.string().regex(/^secret:[a-f0-9]{32}$/);
const runtimeDenyRule = z.union([
  z
    .object({
      cidr: z.string().min(3),
      protocol: z.literal("any"),
      ports: z.literal("any"),
    })
    .strict(),
  z
    .object({
      cidr: z.string().min(3),
      protocol: z.enum(["tcp", "udp"]),
      ports: z.union([
        z.literal("any"),
        z.array(z.number().int().min(1).max(65535)).min(1),
      ]),
    })
    .strict(),
]);
export const ManagementDenyUpdateSchema = z
  .object({
    expectedRevisionId: id,
    rules: z.array(runtimeDenyRule).min(1).max(200),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict();
export type ManagementDenyUpdate = z.infer<typeof ManagementDenyUpdateSchema>;
export const NodeRuntimeConfigSchema = z
  .object({
    accessHost: z.string().min(1).max(253),
    networkCidrBase: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/),
    userlandProxy: z.boolean(),
    toolPacksEnabled: z.boolean().optional(),
    toolSession: dockerToolSessionSchema.optional(),
    runtimeAgent: z
      .object({
        id,
        baseUrl: z.string().url(),
        tokenSecretRef: secretRef,
        caSecretRef: secretRef,
        clientCertSecretRef: secretRef,
        clientKeySecretRef: secretRef,
      })
      .strict(),
    managementDenyRevisionId: id,
    managementDenyRules: z.array(runtimeDenyRule),
  })
  .strict();
/** Tart has no Docker endpoint, network CIDR, or userland proxy configuration. */
export const TartNodeRuntimeConfigSchema = z
  .object({
    runtimeAgent: z
      .object({
        id,
        baseUrl: z.string().url(),
        tokenSecretRef: secretRef,
        caSecretRef: secretRef,
        clientCertSecretRef: secretRef,
        clientKeySecretRef: secretRef,
      })
      .strict(),
    managementDenyRevisionId: id,
    managementDenyRules: z.array(runtimeDenyRule),
  })
  .strict();
export const TartConnectionInputSchema = z
  .object({
    runtimeIdentityId: id,
    runtimeProfile: TartNodeRuntimeConfigSchema,
  })
  .strict();
/** Hyper-V reuses the same authenticated Runtime credential model; switch choice is operator-owned. */
export const HyperVNodeRuntimeConfigSchema = TartNodeRuntimeConfigSchema.extend(
  {
    switchName: z.string().min(1).max(200),
    /** A platform image's pinned guest identity, used only for a parent Docker VM. */
    infrastructureGuest: z
      .object({
        artifactRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
        username: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/),
        hostPublicKey: z
          .string()
          .max(4096)
          .regex(/^ssh-ed25519 [A-Za-z0-9+/]+(?: [^\r\n]*)?$/),
        privateKeySecretRef: secretRef,
      })
      .strict()
      .optional(),
    /** Operator-only jump host. Tenants still receive an ordinary SSH endpoint. */
    sshRelay: z
      .object({
        host: z.ipv4(),
        port: z.number().int().min(1).max(65535).default(22),
        username: z.string().min(1).max(200),
        hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
        privateKeySecretRef: secretRef.optional(),
        passwordSecretRef: secretRef.optional(),
      })
      .strict()
      .refine(
        (v) => Boolean(v.privateKeySecretRef) !== Boolean(v.passwordSecretRef),
        "Exactly one existing SSH authentication reference is required",
      )
      .optional(),
  },
).strict();
export const HyperVConnectionInputSchema = z
  .object({
    backendKind: z.literal("hyperv"),
    runtimeIdentityId: id,
    runtimeProfile: HyperVNodeRuntimeConfigSchema,
  })
  .strict();
export const ProviderConnectionInputSchema = z.union([
  TartConnectionInputSchema,
  HyperVConnectionInputSchema,
]);
export const VmDeviceTransportInputSchema = z
  .object({ machineId: id, adoptEnrollmentId: id.optional() })
  .strict();
export type VmDeviceTransportInput = z.input<
  typeof VmDeviceTransportInputSchema
>;
const VmDeviceChannelSchema = z.enum([
  "ready",
  "offline",
  "driver_unavailable",
]);
export const VmDeviceTransportReceiptSchema = z
  .object({ connectionRevisionId: id })
  .strict();
export const VmDeviceTransportsSchema = z.array(
  z
    .object({
      connectionId: id,
      name: z.string().min(1),
      backendKind: z.enum(["tart", "hyperv"]),
      transport: z.enum(["http", "device", "pending"]),
      channel: VmDeviceChannelSchema,
      cleanupOnly: z.literal(true).optional(),
      retired: z.literal(true).optional(),
      sshHandoff: z
        .enum(["waiting", "completed", "preserved", "manual_cleanup"])
        .optional(),
      adoptableDevices: z
        .array(
          z
            .object({
              enrollmentId: id,
              machineId: id,
              name: z.string().min(1),
              channel: VmDeviceChannelSchema,
            })
            .strict(),
        )
        .optional(),
    })
    .strict(),
);
const dockerQualificationScope = z
  .object({
    status: z.literal("passed"),
    summary: z.string().min(1).max(1000),
    evidenceRef: z.string().min(1).max(500),
  })
  .strict();
const capabilityReport = z
  .object({
    report: z
      .object({
        runId: id,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        storageScopes: z
          .object({
            readOnly: z.literal("passed"),
            independentWrite: z.literal("passed"),
            sourceBoundary: z.literal("passed"),
            persistentSurvival: z.literal("passed"),
          })
          .strict()
          .optional(),
        scopes: z
          .object({
            resourceLimits: dockerQualificationScope,
            firewallInput: dockerQualificationScope.optional(),
            firewallForward: dockerQualificationScope.optional(),
            ipv6: dockerQualificationScope.optional(),
            sshBootstrap: dockerQualificationScope.optional(),
            vncBootstrap: dockerQualificationScope.optional(),
            cleanupRecovery: dockerQualificationScope.optional(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
const attestationLifetime = z
  .number()
  .int()
  .min(3600)
  .max(30 * 24 * 3600)
  .default(3600);
export const DockerCapabilityAttestationSchema = z
  .object({
    expectedEngineId: z.string().min(1).max(200),
    expectedDockerVersion: z.string().min(1).max(100),
    architecture: z.enum(["amd64", "arm64"]),
    checkedAt: z.string().datetime({ offset: true }),
    validForSeconds: attestationLifetime,
    report: capabilityReport.shape.report,
    networkProfileRevisionIds: z.array(id).min(1),
    storageProfileRevisionIds: z.array(id).default([]),
  })
  .strict();
const tartQualificationScope = z
  .object({
    status: z.literal("passed"),
    summary: z.string().min(1).max(1000),
    evidenceRef: z.string().min(1).max(500),
  })
  .strict();
const tartBaseScopeNames = [
  "resourceLimits",
  "sshBootstrap",
  "cleanupRecovery",
] as const;
const tartIsolationScopeNames = [
  "firewallInput",
  "firewallForward",
  "ipv6",
] as const;

/** Evidence scopes required by each Tart network mode. */
export const tartQualificationScopeNames = Object.freeze({
  trusted_nat: Object.freeze(tartBaseScopeNames),
  isolated: Object.freeze([...tartBaseScopeNames, ...tartIsolationScopeNames]),
});

const tartQualificationScopes = z
  .object({
    resourceLimits: tartQualificationScope,
    sshBootstrap: tartQualificationScope,
    cleanupRecovery: tartQualificationScope,
    firewallInput: tartQualificationScope.optional(),
    firewallForward: tartQualificationScope.optional(),
    ipv6: tartQualificationScope.optional(),
  })
  .strict();
export const TartCapabilityAttestationSchema = z
  .object({
    backendKind: z.literal("tart"),
    networkMode: z.enum(["trusted_nat", "isolated"]).default("trusted_nat"),
    expectedNamespaceId: id,
    expectedTartVersion: z.string().min(1).max(100),
    templateRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    templateDigest: sha,
    guestOs: z.enum(["linux", "macos"]),
    architecture: z.literal("arm64"),
    checkedAt: z.string().datetime({ offset: true }),
    validForSeconds: attestationLifetime,
    report: z
      .object({
        runId: id,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        scopes: tartQualificationScopes,
      })
      .strict(),
    networkProfileRevisionIds: z.array(id).default([]),
    storageProfileRevisionIds: z.array(id).length(0).default([]),
  })
  .strict()
  .refine(
    (value) =>
      value.networkMode === "trusted_nat" ||
      (value.networkProfileRevisionIds.length > 0 &&
        tartIsolationScopeNames.every(
          (key) => value.report.scopes[key]?.status === "passed",
        )),
    "Isolated Tart requires its three network qualification scopes",
  );
export const HyperVCapabilityAttestationSchema = z
  .object({
    backendKind: z.literal("hyperv"),
    expectedNamespaceId: id,
    expectedHyperVVersion: z.string().min(1).max(100),
    templateRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    templateDigest: sha,
    guestOs: z.enum(["windows", "linux"]),
    architecture: z.literal("amd64"),
    checkedAt: z.string().datetime({ offset: true }),
    validForSeconds: attestationLifetime,
    report: z
      .object({
        runId: id,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        scopes: z
          .object({
            resourceLimits: tartQualificationScope,
            sshBootstrap: tartQualificationScope,
            cleanupRecovery: tartQualificationScope,
          })
          .strict(),
      })
      .strict(),
    networkProfileRevisionIds: z.array(id).default([]),
    storageProfileRevisionIds: z.array(id).length(0).default([]),
  })
  .strict();
export const NodeCapabilityAttestationSchema = z
  .union([
    DockerCapabilityAttestationSchema,
    TartCapabilityAttestationSchema,
    HyperVCapabilityAttestationSchema,
  ])
  .superRefine((value, ctx) => {
    if (
      !("backendKind" in value) &&
      value.storageProfileRevisionIds.length &&
      !("storageScopes" in value.report && value.report.storageScopes)
    )
      ctx.addIssue({
        code: "custom",
        path: ["report", "storageScopes"],
        message: "All four storage scopes require real manual evidence",
      });
  });
export const NodeRuntimeConfigReceiptSchema = z
  .object({
    nodeId: id,
    runtimeConfigured: z.literal(true),
    admission: z.literal("disabled"),
    version: z.number().int().positive(),
  })
  .strict();
export const NodeCapabilityAttestationReceiptSchema = z
  .object({
    nodeId: id,
    admission: z.literal("enabled"),
    observedHealth: z.literal("healthy"),
    /** Existing canonical capability-document SHA-256 is bare hex, not an OCI content digest. */
    capabilityFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    offline: z.literal(false),
    powerEnabled: z.literal(false),
    version: z.number().int().positive(),
  })
  .strict();
export const NetworkProfileInputSchema = z
  .object({
    name: z.string().min(1).max(120),
    policy: networkPolicy,
    authorizedConsumerIds: z.array(id).min(1),
  })
  .strict();
export const NetworkProfileRevisionSchema = z
  .object({ policy: networkPolicy })
  .strict();
export const StorageProfileInputSchema = z
  .object({
    name: z.string().min(1).max(120),
    protocol: z.enum(["local", "nfs", "smb"]),
    config: storageConfig,
    secretVersionRef: z
      .string()
      .regex(/^secret:[a-f0-9]{32}$/)
      .nullable(),
    authorizedConsumerIds: z.array(id).min(1),
  })
  .strict();
export const StorageProfileRevisionSchema = z
  .object({
    protocol: z.enum(["local", "nfs", "smb"]),
    config: storageConfig,
    secretVersionRef: z
      .string()
      .regex(/^secret:[a-f0-9]{32}$/)
      .nullable(),
  })
  .strict();
export const ImageDraftSchema = z
  .object({
    name: z.string().min(1).max(120),
    description: z.string().max(2000).optional(),
    version: z.string().min(1).max(120),
    backendKind: z.enum(["docker", "tart", "hyperv"]).default("docker"),
    kind: z.enum(["container", "vm"]).default("container"),
    architecture: z.enum(["amd64", "arm64"]),
    guestOs: z.enum(["linux", "macos", "windows"]).default("linux"),
    /** OCI digest ref for Docker; local native template name for VM backends. */
    artifactRef: z.string().min(1).max(240),
    digest: sha,
    minimumResources,
    bootstrap,
    access,
    containerGroup: containerGroupSchema.optional(),
    authorizedConsumerIds: z.array(id).min(1),
  })
  .strict()
  .superRefine(validateDraftPlatform);
export const DraftArtifactSchema = z
  .object({
    backendKind: z.enum(["docker", "tart", "hyperv"]).default("docker"),
    kind: z.enum(["container", "vm"]).default("container"),
    architecture: z.enum(["amd64", "arm64"]),
    guestOs: z.enum(["linux", "macos", "windows"]).default("linux"),
    /** OCI digest ref for Docker; local native template name for VM backends. */
    artifactRef: z.string().min(1).max(240),
    digest: sha,
    minimumResources,
    requirements,
    access,
  })
  .strict()
  .superRefine(validateDraftPlatform);
export const ImageVersionDraftSchema = z
  .object({
    version: z.string().min(1).max(120),
    backendKind: z.enum(["docker", "tart", "hyperv"]).default("docker"),
    kind: z.enum(["container", "vm"]).default("container"),
    architecture: z.enum(["amd64", "arm64"]),
    guestOs: z.enum(["linux", "macos", "windows"]).default("linux"),
    artifactRef: z.string().min(1).max(240),
    digest: sha,
    minimumResources,
    requirements,
    access,
  })
  .strict()
  .superRefine(validateDraftPlatform);
export const ImageValidationRequestSchema = z
  .object({
    imageArtifactId: id,
    nodeId: id,
    networkProfileId: id,
    storage: z.array(StorageRequestSchema),
    resources: ResourceContractSchema,
    deadlineSeconds: z.number().int().positive().max(1800).default(1800),
  })
  .strict();
export const ImagePublishRequestSchema = z
  .object({ expectedEntityVersion: z.number().int().positive() })
  .strict();
export const ImagePublishReceiptSchema = z
  .object({
    versionId: id,
    status: z.literal("published"),
    entityVersion: z.number().int().positive(),
  })
  .strict();
export const ImageAliasNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/);
export const ImageAliasRequestSchema = z
  .object({ versionId: id, expectedVersion: z.number().int().nonnegative() })
  .strict();
export const ImageAliasReceiptSchema = z
  .object({
    imageId: id,
    alias: z.string().min(1),
    versionId: id,
    version: z.number().int().positive(),
  })
  .strict();
export const ValidationIdSchema = z.object({ validationId: id }).strict();
export const CacheArtifactSchema = z.object({ artifactId: id }).strict();
export const MachineReceiptSchema = z
  .object({
    id,
    poolId: id,
    admission: z.literal("disabled"),
    observedPower: z.literal("unknown"),
    offline: z.literal(false),
    powerEnabled: z.literal(false),
    capacity: minimumResources,
  })
  .strict();
export const NodeReceiptSchema = z
  .object({
    id,
    machineId: id,
    connectionId: id,
    admission: z.literal("disabled"),
    observedHealth: z.literal("unknown"),
    capabilities: z.object({ verified: z.literal(false) }).strict(),
    offline: z.literal(false),
  })
  .strict();
export const ProfileWriteReceiptSchema = z
  .object({
    id,
    revisionId: id,
    revision: z.number().int().positive(),
    version: z.number().int().positive(),
  })
  .strict();
export const DraftCreationReceiptSchema = z
  .object({
    imageId: id,
    versionId: id,
    artifactId: id,
    status: z.literal("draft"),
    digest: sha,
    architecture: z.enum(["amd64", "arm64"]),
  })
  .strict();
export const ArtifactReceiptSchema = z
  .object({
    artifactId: id,
    versionId: id,
    digest: sha,
    architecture: z.enum(["amd64", "arm64"]),
  })
  .strict();
export const ValidationScheduleReceiptSchema = z
  .object({
    validationId: id,
    allocationId: id.nullable(),
    operationId: id.nullable(),
    state: z.literal("queued"),
    scheduler: z.enum(["queued", "blocked"]),
    blockReason: z.string().nullable(),
    testOutcome: z.literal("pending"),
    cleanupStatus: z.literal("pending"),
    deadlineMs: z.number().int().positive(),
  })
  .strict();
export const CachePlanReceiptSchema = z.union([
  z.object({ state: z.literal("ready"), operationId: z.null() }).strict(),
  z
    .object({
      state: z.literal("queued"),
      operationId: id,
      digest: sha.optional(),
    })
    .strict(),
]);
export const DraftVersionViewSchema = z
  .object({
    version: z
      .object({
        id,
        imageId: id,
        imageName: z.string(),
        description: z.string(),
        version: z.string(),
        status: z.enum(["draft", "validating"]),
        entityVersion: z.number().int().positive(),
        manifest: z.record(z.string(), z.unknown()),
        createdAtMs: z.number().int().nonnegative(),
        updatedAtMs: z.number().int().nonnegative(),
      })
      .strict(),
    artifacts: z.array(
      z
        .object({
          id,
          provider: z.enum(["docker", "tart", "hyperv"]),
          kind: z.enum(["container", "vm"]),
          architecture: z.enum(["amd64", "arm64"]),
          guestOs: z.enum(["linux", "macos", "windows"]),
          artifactRef: z.string(),
          digest: sha,
          minimumResources,
          requirements,
          access,
        })
        .strict(),
    ),
  })
  .strict();
export const AdminIdSchema = z.object({ id });
export const AdminJsonObjectSchema = z.record(z.string(), z.unknown());
/** Identity, platform and capacity observed at the native Docker API. */
export const DockerEngineEvidenceSchema = z
  .object({
    engineId: z.string().min(1),
    dockerVersion: z.string().min(1),
    distribution: dockerDistribution.optional(),
    apiVersion: z.string().min(1),
    minimumApiVersion: z.string().min(1),
    os: z.string().min(1),
    architecture: z.enum(["amd64", "arm64"]),
    cpuCount: z.number().int().positive(),
    memoryBytes: z.number().int().positive(),
    containerCount: z.number().int().nonnegative(),
    unmanagedContainerCount: z.number().int().nonnegative(),
  })
  .strict();
/** Native Docker evidence obtained through the SSH enrollment. */
export const DirectDockerEvidenceSchema = DockerEngineEvidenceSchema.extend({
  transport: z.enum(["ssh", "device"]),
});
/** Evidence for an SSH-managed Docker Engine. */
export type DirectDockerEvidence = z.infer<typeof DirectDockerEvidenceSchema>;
export const ProviderConnectionViewSchema = z
  .object({
    id,
    backendKind: z.enum(["docker", "tart", "hyperv"]),
    runtimeIdentityId: id,
    currentRevisionId: id.nullable(),
    enabled: z.boolean(),
    version: z.number().int().positive(),
    revision: z.number().int().positive().nullable(),
    endpointUrl: z.string().url().nullable(),
    environmentId: z.string().nullable(),
    verifiedAtMs: z.number().int().nonnegative().nullable(),
    evidence: z
      .union([
        DirectDockerEvidenceSchema,
        tartRuntimeFactsSchema,
        hyperVRuntimeFactsSchema,
      ])
      .nullable(),
  })
  .strict();
export const NodeViewSchema = z
  .object({
    id,
    machineId: id,
    name: z.string(),
    backendKind: z.enum(["docker", "hyperv", "tart"]),
    providerConnectionId: id,
    runtimeIdentityId: id,
    poolId: id,
    admission: admissionState,
    observedHealth: nodeHealth,
    observationFailure: DockerFailureSchema.extend({
      observedAtMs: z.number().int().nonnegative(),
    })
      .nullable()
      .optional(),
    capabilities: z
      .object({
        verified: z.boolean(),
        expiresAt: z.string().nullable(),
        architectures: z.array(z.enum(["amd64", "arm64"])),
        guestOs: z.array(z.enum(["linux", "windows", "macos"])),
        resourceKinds: z.array(z.enum(["container", "vm"])),
        supportedAccess: z.array(z.enum(["ssh", "rdp", "vnc"])),
      })
      .strict(),
    observedAtMs: z.number().int().nonnegative().nullable(),
    version: z.number().int().positive(),
  })
  .strict();
export const AdminInstallationViewSchema = z
  .object({
    installationId: id,
    controllerEpoch: z.number().int().positive(),
    platformNetworkDeny: z
      .object({
        revisionId: id,
        revision: z.number().int().positive(),
        managementDenyRules: z.array(runtimeDenyRule),
        reason: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const AdminProfileViewSchema = z
  .object({
    id,
    name: z.string(),
    kind: z.enum(["network", "storage"]),
    status: z.string(),
    currentRevisionId: id.nullable(),
    version: z.number().int().positive(),
    revision: z.number().int().positive().nullable(),
    protocol: z.string().nullable(),
    config: z.record(z.string(), z.unknown()).nullable(),
    secretVersionRef: z
      .string()
      .regex(/^secret:[a-f0-9]{32}$/)
      .nullable(),
    createdAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
/** Immutable revision history contains no storage roots or credentials. */
export const ProfileRevisionViewSchema = z
  .object({
    id,
    profileId: id,
    revision: z.number().int().positive(),
    isCurrent: z.boolean(),
    revokedAt: z.string().datetime().nullable(),
  })
  .strict();
/** Targets an immutable revision; preview does not lock references and execution re-enumerates atomically. */
export const ProfileGrantRevokeRequestSchema = z
  .object({
    profileKind: z.enum(["storage", "network"]),
    profileRevisionId: id,
    reason: z.string().trim().min(1).max(1000),
    /** Logical Profile CAS version, not the immutable revision number. */
    expectedProfileVersion: z.number().int().positive().safe(),
  })
  .strict();
export type ProfileGrantRevokeRequest = z.infer<
  typeof ProfileGrantRevokeRequestSchema
>;
export const RevocationImpactSchema = z
  .object({
    affectedTicketIds: z.array(id),
    affectedValidationIds: z.array(id),
    affectedInfrastructureAllocationIds: z.array(id),
    canRevoke: z.boolean(),
    disabledReasons: z.array(
      z.enum([
        "infrastructure_revocation_unsupported",
        "vm_revocation_unsupported",
      ]),
    ),
  })
  .strict();
export type RevocationImpact = z.infer<typeof RevocationImpactSchema>;
/** A persisted fence and termination intents; cleanup/Claim completion remains asynchronous. */
export const ProfileGrantRevocationSchema = RevocationImpactSchema.extend({
  id,
  profileKind: z.enum(["storage", "network"]),
  profileRevisionId: id,
  reason: z.string(),
  createdAt: z.string().datetime(),
  createdBy: id,
  operationId: id,
}).strict();
export type ProfileGrantRevocation = z.infer<
  typeof ProfileGrantRevocationSchema
>;
export const AdminValidationViewSchema = z
  .object({
    id,
    imageArtifactId: id,
    nodeId: id,
    requestedByConsumerId: id,
    reportId: id.nullable(),
    acceptedContract: z.record(z.string(), z.unknown()),
    state: z.enum([
      "queued",
      "running",
      "releasing",
      "succeeded",
      "failed",
      "cancelled",
    ]),
    testOutcome: z.enum(["pending", "passed", "failed"]),
    cleanupStatus: z.enum(["pending", "running", "blocked", "complete"]),
    scope: z.record(z.string(), z.unknown()),
    checks: z.record(z.string(), z.unknown()),
    deadlineMs: z.number().int().positive(),
    finishedAtMs: z.number().int().nonnegative().nullable(),
    evidenceExpiresAtMs: z.number().int().nonnegative().nullable(),
    version: z.number().int().positive(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();

export const AdminImageVersionSummarySchema = z
  .object({
    id,
    imageId: id,
    imageName: z.string(),
    description: z.string(),
    version: z.string(),
    status: z.enum([
      "draft",
      "validating",
      "published",
      "deprecated",
      "blocked",
    ]),
    entityVersion: z.number().int().positive(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    publishedAtMs: z.number().int().nonnegative().nullable(),
    artifacts: z.array(
      z
        .object({
          id,
          architecture: z.enum(["amd64", "arm64"]),
          digest: sha,
          minimumResources,
        })
        .strict(),
    ),
  })
  .strict();
export const AdminValidationHistoryItemSchema = z
  .object({
    id,
    imageArtifactId: id,
    nodeId: id,
    state: z.enum([
      "queued",
      "running",
      "releasing",
      "succeeded",
      "failed",
      "cancelled",
    ]),
    testOutcome: z.enum(["pending", "passed", "failed"]),
    cleanupStatus: z.enum(["pending", "running", "blocked", "complete"]),
    reportId: id.nullable(),
    deadlineMs: z.number().int().positive(),
    finishedAtMs: z.number().int().nonnegative().nullable(),
    version: z.number().int().positive(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export const AdminImageAliasViewSchema = z
  .object({
    imageId: id,
    alias: ImageAliasNameSchema,
    versionId: id,
    version: z.number().int().positive(),
  })
  .strict();
export const AdminCacheOperationReceiptSchema = z
  .object({
    operationId: id,
    nodeId: id,
    artifactId: id,
    kind: z.enum(["image-cache.pull", "image-cache.evict"]),
    state: z.enum([
      "planned",
      "running",
      "succeeded",
      "failed",
      "unknown",
      "cancelled",
    ]),
    attemptCount: z.number().int().nonnegative(),
    nextCheckAtMs: z.number().int().nonnegative(),
    cache: z
      .object({
        desiredState: z.enum(["present", "absent"]),
        observedState: z.enum([
          "missing",
          "pulling",
          "ready",
          "invalid",
          "evicting",
          "unknown",
        ]),
        localRef: z.string().nullable(),
        sizeMiB: z.number().int().nonnegative().nullable(),
        digestVerifiedAtMs: z.number().int().nonnegative().nullable(),
        pinnedUntilMs: z.number().int().nonnegative().nullable(),
      })
      .strict()
      .nullable(),
    diagnostic: z
      .enum([
        "runtime_identity_mismatch",
        "connection_revision_unavailable",
        "capacity_unverified",
        "artifact_verification_failed",
        "engine_unavailable",
        "image_in_use",
        "cache_referenced",
        "operation_superseded",
        "provider_error",
      ])
      .nullable(),
  })
  .strict();

export const AdminSchemas = {
  HyperVConnectionInputSchema,
  HyperVNodeRuntimeConfigSchema,
  HyperVCapabilityAttestationSchema,
  ProfileRevisionViewSchema,
  ProfileGrantRevokeRequestSchema,
  RevocationImpactSchema,
  ProfileGrantRevocationSchema,
  ImageAliasNameSchema,
  ImagePublishRequestSchema,
  ImagePublishReceiptSchema,
  ImageAliasRequestSchema,
  ImageAliasReceiptSchema,
  TartConnectionInputSchema,
  ProviderConnectionInputSchema,
  ProviderOperationReceiptSchema,
  VmDeviceTransportInputSchema,
  VmDeviceTransportReceiptSchema,
  VmDeviceTransportsSchema,
  ImageVersionDraftSchema,
  MachineInputSchema,
  MachineDisplayNameUpdateSchema,
  MachineDisplayNameReceiptSchema,
  HumanUsePolicySchema,
  MachineDependencyViewSchema,
  MachinePolicyDryRunSchema,
  MachinePolicyUpdateSchema,
  MachinePolicyReceiptSchema,
  MaintenanceHoldInputSchema,
  MaintenanceHoldReleaseSchema,
  MaintenanceHoldReceiptSchema,
  NodeInputSchema,
  NodeAdmissionModeSchema,
  NodeAdmissionModeReceiptSchema,
  NodeRuntimeConfigSchema,
  TartNodeRuntimeConfigSchema,
  NodeCapabilityAttestationSchema,
  NetworkProfileInputSchema,
  NetworkProfileRevisionSchema,
  StorageProfileInputSchema,
  StorageProfileRevisionSchema,
  ImageDraftSchema,
  DraftArtifactSchema,
  ImageValidationRequestSchema,
  ValidationIdSchema,
  CacheArtifactSchema,
  MachineReceiptSchema,
  NodeReceiptSchema,
  NodeRuntimeConfigReceiptSchema,
  NodeCapabilityAttestationReceiptSchema,
  ProfileWriteReceiptSchema,
  DraftVersionViewSchema,
  DraftCreationReceiptSchema,
  ArtifactReceiptSchema,
  ValidationScheduleReceiptSchema,
  CachePlanReceiptSchema,
  ProviderConnectionViewSchema,
  NodeViewSchema,
  AdminInstallationViewSchema,
  AdminProfileViewSchema,
  AdminValidationViewSchema,
  AdminImageVersionSummarySchema,
  AdminValidationHistoryItemSchema,
  AdminImageAliasViewSchema,
  AdminCacheOperationReceiptSchema,
};

export * from "./power.js";

export * from "./maintenance.js";
export * from "./management.js";
export type * from "./management-ports.js";

export type TartConnectionInput = z.input<typeof TartConnectionInputSchema>;
export type ProviderConnectionInput = z.input<
  typeof ProviderConnectionInputSchema
>;
export type MachineInput = z.input<typeof MachineInputSchema>;
export type NodeInput = z.input<typeof NodeInputSchema>;
export type NodeRuntimeConfigInput = z.input<typeof NodeRuntimeConfigSchema>;
export type TartNodeRuntimeConfigInput = z.input<
  typeof TartNodeRuntimeConfigSchema
>;
export type NodeCapabilityAttestationInput = z.input<
  typeof NodeCapabilityAttestationSchema
>;
export type NetworkProfileInput = z.input<typeof NetworkProfileInputSchema>;
export type NetworkProfileRevisionInput = z.input<
  typeof NetworkProfileRevisionSchema
>;
export type StorageProfileInput = z.input<typeof StorageProfileInputSchema>;
export type StorageProfileRevisionInput = z.input<
  typeof StorageProfileRevisionSchema
>;
export type ImageDraftInput = z.input<typeof ImageDraftSchema>;
export type ImageVersionDraftInput = z.input<typeof ImageVersionDraftSchema>;
export type DraftArtifactInput = z.input<typeof DraftArtifactSchema>;

/** Exact replay whitelist. One-time credentials, access, pairing, system recovery and arbitrary URLs are deliberately absent. */
export function managementRequestContract(
  method: string,
  path: string,
): { request: z.ZodType; response: z.ZodType; cas: boolean } | null {
  const uuid =
    "[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}";
  const route = (pattern: string) =>
    new RegExp(`^${pattern.replaceAll(":id", uuid)}$`).test(path);
  if (method === "POST") {
    if (route("/v1/machines/:id/maintenance-holds/:id/release"))
      return {
        request: MaintenanceHoldReleaseSchema,
        response: MaintenanceHoldReceiptSchema,
        cas: false,
      };
    if (route("/v1/machines/:id/power-executions"))
      return {
        request: PowerExecutionStartSchema,
        response: PowerExecutionSchema,
        cas: false,
      };
    if (route("/v1/machines/:id/power-executions/:id/command"))
      return {
        request: PowerExecutionCommandSchema,
        response: PowerExecutionSchema,
        cas: false,
      };
    if (path === "/v1/admin/profile-grants/revoke")
      return {
        request: ProfileGrantRevokeRequestSchema,
        response: ProfileGrantRevocationSchema,
        cas: false,
      };
    if (route("/v1/tickets/:id/revoke"))
      return {
        request: RevokeRequestSchema,
        response: TicketViewSchema,
        cas: false,
      };
    if (path === "/v1/admin/consumers")
      return {
        request: M.ConsumerInputSchema,
        response: M.ConsumerViewSchema,
        cas: false,
      };
    if (path === "/v1/admin/policies")
      return {
        request: M.LifecyclePolicyInputSchema,
        response: M.LifecyclePolicyViewSchema,
        cas: false,
      };
    if (route("/v1/admin/image-versions/:id/retire"))
      return {
        request: M.ImageRetireSchema,
        response: M.VersionReceiptSchema,
        cas: false,
      };
    if (route("/v1/admin/operations/:id/retry"))
      return {
        request: M.OperationRetrySchema,
        response: M.ManagementOperationSchema,
        cas: false,
      };
    if (path === "/v1/provider-connections")
      return {
        request: ProviderConnectionInputSchema,
        response: ProviderOperationReceiptSchema,
        cas: false,
      };
    if (route("/v1/provider-discovery/:id/retry"))
      return {
        request: z.object({}).strict(),
        response: ProviderOperationReceiptSchema,
        cas: false,
      };
    if (path === "/v1/machines")
      return {
        request: MachineInputSchema,
        response: MachineReceiptSchema,
        cas: false,
      };
    if (path === "/v1/nodes")
      return {
        request: NodeInputSchema,
        response: NodeReceiptSchema,
        cas: false,
      };
    if (route("/v1/nodes/:id/capability-attestations"))
      return {
        request: NodeCapabilityAttestationSchema,
        response: NodeCapabilityAttestationReceiptSchema,
        cas: true,
      };
    if (path === "/v1/network-profiles")
      return {
        request: NetworkProfileInputSchema,
        response: ProfileWriteReceiptSchema,
        cas: false,
      };
    if (path === "/v1/storage-profiles")
      return {
        request: StorageProfileInputSchema,
        response: ProfileWriteReceiptSchema,
        cas: false,
      };
    if (route("/v1/network-profiles/:id/revisions"))
      return {
        request: NetworkProfileRevisionSchema,
        response: ProfileWriteReceiptSchema,
        cas: true,
      };
    if (route("/v1/storage-profiles/:id/revisions"))
      return {
        request: StorageProfileRevisionSchema,
        response: ProfileWriteReceiptSchema,
        cas: true,
      };
    if (path === "/v1/images")
      return {
        request: ImageDraftSchema,
        response: DraftCreationReceiptSchema,
        cas: false,
      };
    if (route("/v1/images/:id/versions"))
      return {
        request: ImageVersionDraftSchema,
        response: DraftCreationReceiptSchema,
        cas: false,
      };
    if (route("/v1/image-versions/:id/artifacts"))
      return {
        request: DraftArtifactSchema,
        response: ArtifactReceiptSchema,
        cas: false,
      };
    if (route("/v1/image-versions/:id/validate"))
      return {
        request: ImageValidationRequestSchema,
        response: ValidationScheduleReceiptSchema,
        cas: false,
      };
    if (route("/v1/image-versions/:id/publish"))
      return {
        request: ImagePublishRequestSchema,
        response: ImagePublishReceiptSchema,
        cas: false,
      };
    if (route("/v1/image-validations/:id/cancel"))
      return {
        request: z.object({}).strict(),
        response: AdminValidationViewSchema,
        cas: false,
      };
    if (route("/v1/nodes/:id/image-cache/(?:prewarm|gc)"))
      return {
        request: CacheArtifactSchema,
        response: CachePlanReceiptSchema,
        cas: false,
      };
  }
  if (method === "PUT") {
    if (route("/v1/machines/:id/display-name"))
      return {
        request: MachineDisplayNameUpdateSchema,
        response: MachineDisplayNameReceiptSchema,
        cas: false,
      };
    if (route("/v1/machines/:id/maintenance-holds/:id"))
      return {
        request: MaintenanceHoldInputSchema,
        response: MaintenanceHoldReceiptSchema,
        cas: false,
      };
    if (route("/v1/machines/:id/human-use-policy"))
      return {
        request: MachinePolicyUpdateSchema,
        response: MachinePolicyReceiptSchema,
        cas: false,
      };
    if (route("/v1/nodes/:id/admission-mode"))
      return {
        request: NodeAdmissionModeSchema,
        response: NodeAdmissionModeReceiptSchema,
        cas: false,
      };
    if (path === "/v1/admin/network-deny")
      return {
        request: ManagementDenyUpdateSchema,
        response: AdminInstallationViewSchema,
        cas: false,
      };
    if (route("/v1/(?:nodes|machines)/:id/admission"))
      return {
        request: M.AdmissionUpdateSchema,
        response: M.VersionReceiptSchema,
        cas: false,
      };
    if (route("/v1/admin/consumers/:id"))
      return {
        request: M.ConsumerUpdateSchema,
        response: M.ConsumerViewSchema,
        cas: false,
      };
    if (route("/v1/admin/policies/:id"))
      return {
        request: M.LifecyclePolicyUpdateSchema,
        response: M.LifecyclePolicyViewSchema,
        cas: false,
      };
    if (route("/v1/nodes/:id/runtime-config"))
      return {
        request: NodeRuntimeConfigSchema,
        response: NodeRuntimeConfigReceiptSchema,
        cas: true,
      };
    if (route("/v1/nodes/:id/hyperv-runtime-config"))
      return {
        request: HyperVNodeRuntimeConfigSchema,
        response: NodeRuntimeConfigReceiptSchema,
        cas: true,
      };
    if (route("/v1/nodes/:id/tart-runtime-config"))
      return {
        request: TartNodeRuntimeConfigSchema,
        response: NodeRuntimeConfigReceiptSchema,
        cas: true,
      };
    if (route("/v1/images/:id/aliases/[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}"))
      return {
        request: ImageAliasRequestSchema,
        response: ImageAliasReceiptSchema,
        cas: false,
      };
  }
  return null;
}
export const PreparedManagementRequestSchema = z
  .object({
    kind: z.literal("management"),
    idempotencyKey: z.string().min(1).max(200),
    method: z.enum(["POST", "PUT"]),
    path: z.string().max(1000),
    body: z.unknown(),
    expectedVersion: z.number().int().positive().safe().optional(),
  })
  .strict()
  .superRefine((command, ctx) => {
    const contract = managementRequestContract(command.method, command.path);
    if (
      !contract ||
      !contract.request.safeParse(command.body).success ||
      (contract.cas && command.expectedVersion === undefined)
    )
      ctx.addIssue({
        code: "custom",
        message: "Unsupported or invalid prepared management request",
      });
  });
export type PreparedManagementRequest = z.infer<
  typeof PreparedManagementRequestSchema
>;
export * from "./power-execution.js";

export type HyperVConnectionInput = z.input<typeof HyperVConnectionInputSchema>;
export type HyperVNodeRuntimeConfigInput = z.input<
  typeof HyperVNodeRuntimeConfigSchema
>;
export * from "./infrastructure.js";

export * from "./host-enrollment.js";

export * from "./public-cloud.js";

export {
  EngineDeploymentReceiptSchema,
  EngineDeploymentViewSchema,
  type EngineDeploymentReceipt,
  type EngineDeploymentView,
  EngineDeploymentDeferred,
  engineDeploymentHostIdentity,
  type EngineDeploymentTarget,
  type SshEngineDeploymentTarget,
  type DeviceEngineDeploymentTarget,
  type IDockerEngineDeploymentProvider,
  type InstalledDockerEngine,
  UnsupportedEnginePlatform,
} from "./engine-deployment.js";
export * from "./engine-environment.js";
export * from "./engine-retirement.js";
export * from "./vm-engine-setup.js";
export * from "./legacy-ssh-handoff.js";
