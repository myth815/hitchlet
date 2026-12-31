import {
  hyperVProjectDiskSchema,
  projectDispositionSchema,
  boundEngineStorageSchema,
} from "./runtime-engine-workspace.js";
import { InstancePowerActionSchema } from "./energy.js";
import { VmToolDiskSchema } from "./tool-pack.js";
import { z } from "zod";
import {
  EngineStorageBackingSchema,
  EngineStorageRevisionSchema,
} from "./engine-storage.js";
import {
  vmAllocationIdentitySchema,
  vmResourceSpecSchema,
  type VmAllocationIdentity,
} from "./vm-runtime-identity.js";
import {
  CapturePlanSchema,
  CheckoutOperationFenceSchema,
  NativeCheckpointRefSchema,
  StoppedCheckoutProofSchema,
  type CheckoutOperationFence,
} from "./checkout-runtime.js";

export const hyperVAbsolutePathSchema = z
  .string()
  .min(3)
  .refine(
    (v) =>
      /^[A-Za-z]:\\/.test(v) &&
      !v.includes("\0") &&
      !v.split(/[\\/]/).includes(".."),
    "local absolute Windows path required",
  );
/** Windows VM destinations can also be approved SMB share subdirectories. */
export const hyperVStoragePathSchema = z.union([
  hyperVAbsolutePathSchema,
  z
    .string()
    .regex(
      /^\\\\[^\\/?*:<>|".]+(?:\.[^\\/?*:<>|"]+)*\\[^\\/?*:<>|"]+\\[^\\/]+/u,
    )
    .refine(
      (path) =>
        !path.includes("\0") &&
        !path
          .split(/[\\/]/u)
          .some((segment) => segment === "." || segment === ".."),
    ),
]);
const checkoutDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const checkoutGuid = z.uuid().transform((value) => value.toLowerCase());
const checkoutDiskPath = hyperVStoragePathSchema.refine((path) =>
  /\.(?:a?vhdx)$/i.test(path),
);
export const hyperVVhdxLayerSchema = z
  .object({
    path: checkoutDiskPath,
    digest: checkoutDigest,
    dataWriteGuid: checkoutGuid,
  })
  .strict();
export type HyperVVhdxLayer = z.infer<typeof hyperVVhdxLayerSchema>;

const sshPublicKey = z
  .string()
  .max(4096)
  .regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [^\r\n]*)?$/);
const sshFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
/** Only public lease material crosses the controller/runtime boundary before first boot. */
const guestIdentity = z
  .object({
    nonce: z
      .string()
      .min(16)
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/),
    account: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$/),
    clientPublicKey: sshPublicKey,
    clientPublicKeyFingerprint: sshFingerprint,
  })
  .strict();
export const hyperVRequestSchema = z
  .object({
    identity: vmAllocationIdentitySchema,
    /** A first-boot NoCloud seed for an ordinary Linux SSH lease. */
    linuxBootstrap: guestIdentity.optional(),
    /** Non-secret owner of an explicitly requested project on a Linux NoCloud guest. */
    linuxProjectOwner: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    engineStorage: EngineStorageRevisionSchema.extend({
      requiredMiB: z.number().int().nonnegative().safe(),
    }).optional(),
    toolDisk: VmToolDiskSchema.optional(),
    project: z
      .object({
        disk: hyperVProjectDiskSchema,
        storage: boundEngineStorageSchema,
      })
      .strict()
      .optional(),
    template: z
      .object({
        configPath: hyperVAbsolutePathSchema,
        parentDisks: z.array(hyperVAbsolutePathSchema).min(1).optional(),
        configSha256: z.string().regex(/^[a-f0-9]{64}$/),
        guestOs: z.enum(["windows", "linux"]),
        architecture: z.literal("amd64"),
        generation: z.union([z.literal(1), z.literal(2)]),
      })
      .strict(),
    resources: vmResourceSpecSchema,
    switchName: z.string().min(1).max(200),
  })
  .strict();
export type HyperVRequest = z.infer<typeof hyperVRequestSchema>;
export const hyperVNativeVmSchema = z
  .object({
    id: z.string().uuid(),
    owner: z.string(),
    directory: hyperVStoragePathSchema,
    configurationPath: hyperVStoragePathSchema,
    diskPaths: z.array(hyperVStoragePathSchema),
    cpus: z.number().int().positive(),
    memoryMiB: z.number().int().positive(),
    templateParentsVerified: z.boolean().optional(),
    dynamicMemory: z.boolean(),
    toolDisk: VmToolDiskSchema.optional(),
    projectVolumeId: z.uuid().optional(),
    generation: z.union([z.literal(1), z.literal(2)]),
    state: z.enum(["running", "stopped", "other"]),
    switchNames: z.array(z.string()),
    dynamicMac: z.boolean(),
    biosUuid: z.string().uuid().optional(),
    /** Host identity installed by this allocation's NoCloud media, before SSH proof. */
    linuxHostPublicKey: sshPublicKey.optional(),
    ethernetMac: z
      .string()
      .regex(/^[a-f0-9]{12}$/)
      .optional(),
    ipv4: z.array(z.ipv4()),
  })
  .strict();
export type HyperVNativeVm = z.infer<typeof hyperVNativeVmSchema>;

/** Public bootstrap material only; a native VM GUID binds it to the owned clone. */
export const hyperVGuestBootstrapRequestSchema = guestIdentity
  .extend({
    identity: vmAllocationIdentitySchema,
    vmId: z.string().uuid(),
    toolDisk: VmToolDiskSchema.optional(),
    projectVolumeId: z.uuid().optional(),
    guestOs: z.enum(["windows", "linux"]),
    architecture: z.literal("amd64"),
  })
  .strict();
export type HyperVGuestBootstrapRequest = z.infer<
  typeof hyperVGuestBootstrapRequestSchema
>;
export const hyperVGuestBootstrapReceiptSchema =
  hyperVGuestBootstrapRequestSchema
    .omit({ clientPublicKey: true })
    .extend({
      status: z.literal("applied"),
      managedConsole: z.literal(true).optional(),
      hostPublicKey: sshPublicKey,
      hostKeyFingerprint: sshFingerprint,
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict();
export type HyperVGuestBootstrapReceipt = z.infer<
  typeof hyperVGuestBootstrapReceiptSchema
>;
export const hyperVGuestBootstrapObservationSchema = z.discriminatedUnion(
  "status",
  [
    hyperVGuestBootstrapReceiptSchema,
    z.object({ status: z.literal("not_applied") }).strict(),
    z
      .object({
        status: z.literal("unknown"),
        reason: z.string().min(1).max(200),
      })
      .strict(),
  ],
);

export const hyperVInspectionSchema = z
  .object({
    identity: vmAllocationIdentitySchema,
    presence: z.enum(["present", "absent", "unknown"]),
    inventoryComplete: z.boolean(),
    absentVmId: z.uuid().optional(),
    reason: z.string().optional(),
    vm: hyperVNativeVmSchema.optional(),
    requestedEnvironment: z
      .object({
        guestOs: z.enum(["windows", "linux"]),
        architecture: z.literal("amd64"),
      })
      .strict()
      .optional(),
    bootstrapStatus: z.enum([
      "not_implemented",
      "pending",
      "unknown",
      "applied",
    ]),
    bootstrapReceipt: hyperVGuestBootstrapReceiptSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.bootstrapStatus === "applied") !==
      (value.bootstrapReceipt !== undefined)
    )
      ctx.addIssue({
        code: "custom",
        message: "Applied bootstrap requires its receipt",
      });
    if (
      value.bootstrapReceipt &&
      (value.presence !== "present" ||
        value.bootstrapReceipt.vmId !== value.vm?.id)
    )
      ctx.addIssue({
        code: "custom",
        message: "Bootstrap receipt must belong to the present native VM",
      });
    if (value.presence === "present" && !value.vm)
      ctx.addIssue({
        code: "custom",
        message: "Present Hyper-V observation requires native VM identity",
      });
    if (value.presence !== "present" && value.vm)
      ctx.addIssue({
        code: "custom",
        message: "Non-present Hyper-V observation cannot carry a VM",
      });
    if (value.absentVmId && value.presence !== "absent")
      ctx.addIssue({
        code: "custom",
        message: "VM absence evidence requires an absent VM",
      });
    if (value.presence === "absent" && !value.inventoryComplete)
      ctx.addIssue({
        code: "custom",
        message: "Hyper-V absence requires complete inventory",
      });
  });
export type HyperVInspection = z.infer<typeof hyperVInspectionSchema>;

export const hyperVNativeFactsSchema = z
  .object({
    available: z.boolean(),
    readOnlyToolShare: z.boolean().optional(),
    reason: z.string().optional(),
    hostArchitecture: z.string(),
    implementedOperations: z.array(z.string()),
    hostOS: z.literal("windows").optional(),
    hostCpuCount: z.number().int().positive().safe().optional(),
    hostMemoryBytes: z.number().int().positive().safe().optional(),
    hyperVVersion: z.string().min(1).optional(),
    switchNames: z.array(z.string().min(1)).optional(),
  })
  .strict();
export const hyperVTemplateProofSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    template: hyperVRequestSchema.shape.template,
    artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    proofKind: z.literal("sealed_export_bundle_v1"),
    sealedAt: z.string().datetime({ offset: true }),
    checkoutSystem: hyperVVhdxLayerSchema.optional(),
    checkoutSystemSizeBytes: z.number().int().positive().safe().optional(),
  })
  .strict();
export type HyperVTemplateProof = z.infer<typeof hyperVTemplateProofSchema>;
export const hyperVRuntimeFactsSchema = hyperVNativeFactsSchema
  .omit({ readOnlyToolShare: true })
  .extend({
    storageRoot: z.string().min(1).optional(),
    storageLocation: EngineStorageBackingSchema.optional(),
    storageAvailableMiB: z.number().int().nonnegative().safe().optional(),
    toolDiskCache: z
      .object({
        digests: z.array(VmToolDiskSchema.shape.digest),
        readOnlyShare: z.boolean(),
      })
      .strict()
      .optional(),
    nativeRuntimeNamespaceId: z.string().uuid(),
    hostOS: z.literal("windows").optional(),
    hostCpuCount: z.number().int().positive().safe().optional(),
    hostMemoryBytes: z.number().int().positive().safe().optional(),
    hyperVVersion: z.string().min(1).optional(),
    templates: z.array(hyperVTemplateProofSchema).default([]),
  });
export type HyperVRuntimeFacts = z.infer<typeof hyperVRuntimeFactsSchema>;

import {
  hyperVConsoleRequestSchema,
  hyperVConsoleResultSchema,
} from "./hyperv-console.js";
import {
  hyperVInteractiveRequestSchema,
  hyperVInteractiveReceiptSchema,
} from "./hyperv-interactive.js";

// Provider-private ordered VHDX layers run from the immutable base to the selected head.
export const hyperVVhdxChainSchema = z
  .array(hyperVVhdxLayerSchema)
  .min(1)
  .superRefine((chain, ctx) => {
    const paths = chain.map(({ path }) =>
      path
        .toLowerCase()
        .split(/[\\/]+/u)
        .filter((part) => part !== ".")
        .join("\\"),
    );
    if (new Set(paths).size !== paths.length)
      ctx.addIssue({
        code: "custom",
        message: "Repeated VHDX in parent chain",
      });
  });
const slot = z
  .object({ slotId: checkoutGuid, layers: hyperVVhdxChainSchema })
  .strict();
export const hyperVWorkspaceIdentitySchema = z
  .object({
    diskId: checkoutGuid,
    partitionId: checkoutGuid,
  })
  .strict();
export const hyperVCheckoutSchema = z
  .object({
    system: slot.extend({ source: z.enum(["template", "version"]) }),
    workspaces: z
      .array(
        slot
          .extend({
            name: z.string().trim().min(1).max(160),
            source: z.enum(["template", "version"]),
            diskId: checkoutGuid,
            partitionId: checkoutGuid,
            initializeFilesystem: z.literal("ext4").optional(),
          })
          .refine(
            (workspace) =>
              workspace.initializeFilesystem === undefined ||
              workspace.source === "template",
          ),
      )
      .max(63),
  })
  .strict()
  .superRefine(({ system, workspaces }, ctx) => {
    const ids = [system.slotId, ...workspaces.map((item) => item.slotId)];
    const diskIds = workspaces.map((item) => item.diskId);
    const partIds = workspaces.map((item) => item.partitionId);
    const names = workspaces.map((item) => item.name);
    if (
      [ids, diskIds, partIds, names].some(
        (list) => new Set(list).size !== list.length,
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "Checkout slot names and identities must be distinct",
      });
  })
  .transform(({ system, workspaces }) => ({
    system,
    workspaces: [...workspaces].sort((a, b) =>
      a.slotId.localeCompare(b.slotId),
    ),
  }));
export type HyperVCheckout = z.infer<typeof hyperVCheckoutSchema>;

const workspaceLogicalBytes = z
  .number()
  .int()
  .safe()
  .min(64 * 2 ** 20)
  .max(8 * 2 ** 40)
  .refine((bytes) => bytes % 2 ** 20 === 0, "Whole MiB required");
export const hyperVWorkspaceSeedRequestSchema = z
  .object({
    storage: EngineStorageBackingSchema,
    guestOs: z.enum(["linux", "windows"]),
    logicalBytes: workspaceLogicalBytes,
  })
  .strict();
export type HyperVWorkspaceSeedRequest = z.infer<
  typeof hyperVWorkspaceSeedRequestSchema
>;

export const hyperVWorkspaceSeedSchema = z
  .object({
    guestOs: z.enum(["linux", "windows"]),
    logicalBytes: workspaceLogicalBytes,
    layer: hyperVVhdxLayerSchema,
    baseIdentity: hyperVWorkspaceIdentitySchema,
    initializeFilesystem: z.literal("ext4").optional(),
  })
  .strict()
  .refine(({ guestOs, initializeFilesystem }) =>
    guestOs === "linux"
      ? initializeFilesystem === "ext4"
      : initializeFilesystem === undefined,
  );
export type HyperVWorkspaceSeed = z.infer<typeof hyperVWorkspaceSeedSchema>;

export const hyperVCheckoutProvisionSchema = z
  .object({
    volumes: hyperVCheckoutSchema,
    retainedSystemAccess: z
      .object({
        systemDigest: checkoutDigest,
        previousAccessRevoked: z.literal(true),
        writesFenced: z.literal(true),
        evidenceId: z.string().min(1).max(256),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    ({ volumes, retainedSystemAccess }) =>
      volumes.system.source === "version"
        ? retainedSystemAccess?.systemDigest ===
          volumes.system.layers.at(-1)?.digest
        : retainedSystemAccess === undefined,
    "Hyper-V retained system requires access evidence for the selected head",
  );
export type HyperVCheckoutProvision = z.infer<
  typeof hyperVCheckoutProvisionSchema
>;

const physicalCheckoutDisk = z
  .object({
    slotId: checkoutGuid,
    digest: checkoutDigest,
    sizeBytes: z.number().int().positive().safe(),
  })
  .strict();
export const hyperVStorageAcceptanceSchema = z
  .object({
    operationId: checkoutGuid,
    stopPointId: checkoutGuid,
    disks: z.array(physicalCheckoutDisk).min(1).max(64),
  })
  .strict()
  .refine(
    ({ disks }) =>
      new Set(disks.map(({ slotId }) => slotId)).size === disks.length,
    "Hyper-V acceptance must identify each disk exactly once",
  );
export type HyperVStorageAcceptance = z.infer<
  typeof hyperVStorageAcceptanceSchema
>;

export const hyperVCheckoutReplicaReleaseSchema = z
  .object({
    releaseOperationId: checkoutGuid,
    saveFence: CheckoutOperationFenceSchema,
    vmId: checkoutGuid,
    replicaId: checkoutGuid,
    digest: checkoutDigest,
    sizeBytes: z.number().int().positive().safe(),
  })
  .strict();
export type HyperVCheckoutReplicaRelease = z.infer<
  typeof hyperVCheckoutReplicaReleaseSchema
>;

export const hyperVCheckoutReplicaReleaseProofSchema =
  hyperVCheckoutReplicaReleaseSchema
    .extend({
      evidenceId: checkoutGuid,
      verifiedAtMs: z.number().int().nonnegative().safe(),
      presence: z.literal("absent"),
    })
    .strict();
export type HyperVCheckoutReplicaReleaseProof = z.infer<
  typeof hyperVCheckoutReplicaReleaseProofSchema
>;
export const hyperVCheckoutReplicaReleaseResultSchema = z
  .object({
    identity: vmAllocationIdentitySchema,
    proof: hyperVCheckoutReplicaReleaseProofSchema,
  })
  .strict();
export type HyperVCheckoutReplicaReleaseResult = z.infer<
  typeof hyperVCheckoutReplicaReleaseResultSchema
>;
const hyperVCheckoutReplicaReleaseActionSchema = z
  .object({
    kind: z.literal("checkout.release"),
    identity: vmAllocationIdentitySchema,
    grant: hyperVCheckoutReplicaReleaseSchema,
  })
  .strict();

/** A recovered cleanup can renew authority over the original frozen save. */
export function hyperVReturnFenceMatches(
  fence: CheckoutOperationFence,
  identity: VmAllocationIdentity,
) {
  return (
    fence.allocationId === identity.allocationId &&
    fence.generation === identity.generation &&
    fence.controlVersion <= identity.controlVersion
  );
}

const hyperVWorkspaceSeedActionSchema = z
  .object({
    kind: z.literal("checkout.seed"),
    identity: vmAllocationIdentitySchema,
    seed: hyperVWorkspaceSeedRequestSchema,
  })
  .strict();
export const hyperVWorkspaceSeedResultSchema = z
  .object({
    identity: vmAllocationIdentitySchema,
    seed: hyperVWorkspaceSeedSchema,
  })
  .strict();
export type HyperVWorkspaceSeedResult = z.infer<
  typeof hyperVWorkspaceSeedResultSchema
>;

const hyperVCheckoutReconcileActionSchema = z
  .object({
    kind: z.literal("checkout.reconcile"),
    request: hyperVRequestSchema,
    provision: hyperVCheckoutProvisionSchema,
    provisionAttemptId: z.uuid().optional(),
  })
  .strict();
const hyperVCheckoutAcceptActionSchema = z
  .object({
    kind: z.literal("checkout.accept"),
    identity: vmAllocationIdentitySchema,
    vmId: z.uuid(),
    fence: CheckoutOperationFenceSchema,
    receipt: hyperVStorageAcceptanceSchema,
  })
  .strict();

const hyperVCheckoutCaptureActionSchema = z
  .object({
    kind: z.literal("checkout.capture"),
    identity: vmAllocationIdentitySchema,
    vmId: z.uuid(),
    plan: CapturePlanSchema,
    staging: EngineStorageBackingSchema,
    execution: z
      .object({
        checkpoint: NativeCheckpointRefSchema.pick({
          checkpointId: true,
          registrationId: true,
          capabilityId: true,
          identityAuthorityId: true,
          scope: true,
        }),
        guestFlushOperationId: z.uuid().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type HyperVCheckoutCaptureAction = z.infer<
  typeof hyperVCheckoutCaptureActionSchema
>;

const hyperVLocalCheckoutReplicaSchema = physicalCheckoutDisk
  .extend({
    replicaId: z.uuid(),
    locationRef: z.string().min(1).max(2048),
    chargedBytes: z.number().int().positive().safe(),
    dataWriteGuid: checkoutGuid,
    parentDigest: checkoutDigest,
    parentDataWriteGuid: checkoutGuid,
    layers: hyperVVhdxChainSchema,
    workspace: hyperVWorkspaceIdentitySchema.optional(),
  })
  .strict();
export type HyperVLocalCheckoutReplica = z.infer<
  typeof hyperVLocalCheckoutReplicaSchema
>;
export const hyperVCheckoutCaptureResultSchema = z
  .object({
    identity: vmAllocationIdentitySchema,
    vmId: z.uuid(),
    proof: StoppedCheckoutProofSchema,
    replicas: z.array(hyperVLocalCheckoutReplicaSchema).min(1).max(64),
  })
  .strict()
  .refine(({ proof, replicas }) => {
    const byId = new Map(
      replicas.map((replica) => [replica.replicaId, replica]),
    );
    const slotIds = new Set(replicas.map(({ slotId }) => slotId));
    return (
      byId.size === replicas.length &&
      slotIds.size === replicas.length &&
      proof.disks.length === replicas.length &&
      proof.disks.every((disk) => {
        const replica = byId.get(disk.replicaId);
        return (
          replica !== undefined &&
          replica.chargedBytes === replica.sizeBytes &&
          (disk.slot.kind === "system"
            ? replica.workspace === undefined
            : disk.slot.slotId === replica.slotId &&
              replica.workspace !== undefined) &&
          replica.layers.length >= 2 &&
          replica.layers.at(-1)?.path === replica.locationRef &&
          replica.layers.at(-1)?.digest === replica.digest &&
          replica.layers.at(-1)?.dataWriteGuid === replica.dataWriteGuid &&
          replica.layers.at(-2)?.digest === replica.parentDigest &&
          replica.layers.at(-2)?.dataWriteGuid ===
            replica.parentDataWriteGuid &&
          byId.delete(disk.replicaId)
        );
      })
    );
  }, "Hyper-V proof must reference each local replica exactly once");
export type HyperVCheckoutCaptureResult = z.infer<
  typeof hyperVCheckoutCaptureResultSchema
>;

export const hyperVRuntimeActionSchema = z.discriminatedUnion("kind", [
  hyperVCheckoutCaptureActionSchema,
  hyperVCheckoutReconcileActionSchema,
  hyperVWorkspaceSeedActionSchema,
  hyperVCheckoutAcceptActionSchema,
  hyperVCheckoutReplicaReleaseActionSchema,
  z
    .object({
      kind: z.literal("power"),
      identity: vmAllocationIdentitySchema,
      target: z.string().min(1).max(256),
      action: InstancePowerActionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("console.credentials"),
      request: hyperVInteractiveRequestSchema,
    })
    .strict(),
  z
    .object({ kind: z.literal("console"), request: hyperVConsoleRequestSchema })
    .strict(),
  z
    .object({
      kind: z.literal("bootstrap.apply"),
      request: hyperVGuestBootstrapRequestSchema,
      provisionAttemptId: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reconcile"),
      request: hyperVRequestSchema,
      provisionAttemptId: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("inspect"),
      identity: vmAllocationIdentitySchema,
      expectedVmId: z.uuid().optional(),
      provisionAttemptId: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("stop"),
      identity: vmAllocationIdentitySchema,
      projectDisposition: projectDispositionSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("destroy"),
      identity: vmAllocationIdentitySchema,
      orphanedVmId: z.uuid().optional(),
      projectDisposition: projectDispositionSchema.optional(),
    })
    .strict(),
]);
export type HyperVRuntimeAction = z.infer<typeof hyperVRuntimeActionSchema>;
const binding = {
  installationId: z.string().min(1).max(200),
  runtimeIdentityId: z.string().min(1).max(200),
};
export const hyperVRuntimeFactsRequestSchema = z
  .object({
    requestNonce: z.string().uuid(),
    ...binding,
    storagePath: hyperVStoragePathSchema.optional(),
  })
  .strict();
export const hyperVRuntimeActionRequestSchema = z
  .object({
    requestNonce: z.string().uuid(),
    ...binding,
    expectedNativeRuntimeNamespaceId: z.uuid().optional(),
    controllerEpoch: z.number().int().positive(),
    deadline: z.string().datetime({ offset: true }),
    action: hyperVRuntimeActionSchema,
  })
  .strict()
  .refine((request) => {
    const identity = hyperVActionIdentity(request.action);
    return (
      identity.installationId === request.installationId &&
      identity.runtimeIdentityId === request.runtimeIdentityId
    );
  }, "Hyper-V action identity does not match runtime binding")
  .refine((request) => {
    const { action } = request;
    if (action.kind === "checkout.reconcile" || action.kind === "checkout.seed")
      return request.expectedNativeRuntimeNamespaceId !== undefined;
    if (action.kind === "checkout.release")
      return (
        request.expectedNativeRuntimeNamespaceId !== undefined &&
        hyperVReturnFenceMatches(action.grant.saveFence, action.identity)
      );
    if (action.kind !== "checkout.capture" && action.kind !== "checkout.accept")
      return true;
    const fence =
      action.kind === "checkout.capture" ? action.plan.fence : action.fence;
    return (
      request.expectedNativeRuntimeNamespaceId !== undefined &&
      hyperVReturnFenceMatches(fence, action.identity) &&
      (action.kind === "checkout.accept"
        ? action.receipt.operationId === fence.operationId
        : !action.execution ||
          (action.plan.retainExecution &&
            action.execution.checkpoint.scope.kind === "same_host" &&
            (action.execution.guestFlushOperationId === undefined ||
              action.execution.guestFlushOperationId === fence.operationId)))
    );
  }, "Hyper-V checkout action must bind the native namespace and allocation fence");
export const hyperVRuntimeActionResponseSchema = z
  .object({
    requestNonce: z.string().uuid(),
    ...binding,
    result: hyperVInspectionSchema,
  })
  .strict();
export const hyperVRuntimeWorkspaceSeedResponseSchema = z
  .object({
    requestNonce: z.uuid(),
    ...binding,
    result: hyperVWorkspaceSeedResultSchema,
  })
  .strict();

export const hyperVRuntimeCheckoutCaptureResponseSchema = z
  .object({
    requestNonce: z.uuid(),
    ...binding,
    result: hyperVCheckoutCaptureResultSchema,
  })
  .strict();
export const hyperVRuntimeCheckoutReplicaReleaseResponseSchema = z
  .object({
    requestNonce: z.uuid(),
    ...binding,
    result: hyperVCheckoutReplicaReleaseResultSchema,
  })
  .strict();
/** Console has its own response; existing lifecycle consumers retain inspection-only types. */
export const hyperVRuntimeConsoleResponseSchema = z
  .object({
    requestNonce: z.string().uuid(),
    ...binding,
    result: hyperVConsoleResultSchema,
  })
  .strict();
export const hyperVRuntimeCredentialResponseSchema = z
  .object({
    requestNonce: z.string().uuid(),
    ...binding,
    result: hyperVInteractiveReceiptSchema,
  })
  .strict();
export const hyperVRuntimeFactsResponseSchema = z
  .object({
    requestNonce: z.string().uuid(),
    ...binding,
    facts: hyperVRuntimeFactsSchema,
  })
  .strict();
export type HyperVRuntimeActionRequest = z.infer<
  typeof hyperVRuntimeActionRequestSchema
>;
export function hyperVActionIdentity(action: HyperVRuntimeAction) {
  return action.kind === "reconcile" ||
    action.kind === "checkout.reconcile" ||
    action.kind === "bootstrap.apply" ||
    action.kind === "console" ||
    action.kind === "console.credentials"
    ? action.request.identity
    : action.identity;
}
