import {
  CheckoutDiskSetSchema,
  CheckoutSelectionSchema,
  CheckoutViewSchema,
  ExecutionRestoreFailureSchema,
  ExecutionRestoreOutcomeSchema,
  RestoreExecutionModeSchema,
  RetentionIntentSchema,
  SavedCheckoutSelectionSchema,
  SaveReceiptSchema,
  StorageByteRangeSchema,
  StorageDirectoryReadSchema,
  StorageDiskSlotSchema,
  StorageExportOptionsSchema,
  StorageExportRepresentationSchema,
  StorageOperationViewSchema,
  StorageReadRequestSchema,
  StorageReferenceListQuerySchema,
  StorageReferenceViewSchema,
  StorageResourceRefSchema,
  StorageSaveReceiptSchema,
  StorageStreamMetadataSchema,
  StorageUsageSchema,
  StorageVersionListQuerySchema,
  StorageVersionViewSchema,
} from "./storage.js";
import {
  EnvironmentNetworkSelectionSchema,
  ProjectServicesSchema,
  ManagedNetworkSelectionSchema,
  ManagedNetworkReferenceSchema,
} from "./managed-network.js";
import { CapabilityQuerySchema } from "./capability-query.js";
import {
  ReadyInventoryQuerySchema,
  ReadyInventoryHttpQuerySchema,
  TicketReadyInventorySchema,
} from "./ready-inventory.js";
import { z } from "zod";
import { StartupToolsSchema } from "./tool-pack.js";
import { EnvironmentLifecycleSchema } from "./environment-lifecycle.js";
import {
  CleanupProofQuerySchema,
  CleanupProofHttpQuerySchema,
  TicketCleanupProofSchema,
  ReadyTicketCleanupProofSchema,
  PreReadyTicketCleanupProofSchema,
} from "./cleanup-proof.js";
import type {
  AcceleratorRequirement,
  ApiErrorResponse,
  PageQuery,
  RequestedResources,
  ResourceAmounts,
  ResourceContract,
  CursorPage,
} from "./common.js";
import type {
  AuthenticatedPrincipal,
  AcquireRequest,
  AccessRequest,
  EventQuery,
  ImageSelector,
  LeaseRequest,
  AcceptedLeaseRequest,
  ResourceEvent,
  StorageRequest,
  TicketListQuery,
  TicketSummary,
  AcceptedAcquireRequest,
  TicketView,
  LeaseView,
  TicketPlacementView,
  TicketHealthView,
  SchedulingView,
  PendingRenewalView,
  CleanupBlockerView,
  LeaseRenewalView,
  AccessGrant,
  RenewRequest,
  RevokeRequest,
  ImageSummary,
  ImageArtifactView,
  ImageVersionView,
  AcquireReceipt,
  RenewReceipt,
  RenewOutcome,
  ReadyTicketView,
  ReleasedTicketView,
} from "./consumer.js";
import type {
  ConsumerAcquireReceipt,
  ConsumerTicketEndRequest,
  ConsumerTicketSummary,
  ConsumerTicketView,
  PreparedConsumerAcquireCommand,
  PreparedConsumerEndCommand,
  PreparedTicketAccess,
} from "./consumer-ticket.js";
import type {
  AcquireClosedFacts,
  AcquireDecision,
  AcquireHistoryCleanupFacts,
} from "./ticket-acquisition.js";
import { AdmissionLimitSchema } from "./application-errors.js";

const id = z.string().uuid();
const siteKey = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const positiveInt = z.number().safe().int().positive();
const nonnegativeInt = z.number().safe().int().nonnegative();
const boundedPage = z.number().safe().int().min(1).max(200);
const eventCursor = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");

export const ResourceAmountsSchema: z.ZodType<ResourceAmounts> = z
  .object({
    cpuMillis: nonnegativeInt.max(1_000_000),
    memoryMiB: nonnegativeInt.max(1_048_576),
    scratchMiB: nonnegativeInt.max(1_048_576),
  })
  .strict();
export const AcceleratorRequirementSchema = z
  .object({
    api: z.enum(["cuda", "metal", "video_codec", "other"]),
    apiName: z.string().trim().min(1).max(128).optional(),
    minimumMemoryMiB: positiveInt.max(1_048_576).optional(),
    requiredFeatures: z.array(z.string().trim().min(1).max(128)),
  })
  .strict()
  .superRefine((x, ctx) => {
    if (x.api === "other" && !x.apiName)
      ctx.addIssue({
        code: "custom",
        path: ["apiName"],
        message: "Required when api is other",
      });
    if (x.api !== "other" && x.apiName !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["apiName"],
        message: "Only valid when api is other",
      });
  });
import { VmToolDiskSchema } from "./tool-pack.js";
export const RequestedResourcesSchema = z
  .object({
    toolDisk: VmToolDiskSchema.optional(),
    cpuMillis: positiveInt.max(1_000_000),
    memoryMiB: positiveInt.max(1_048_576),
    scratchMiB: nonnegativeInt.max(1_048_576),
    cpuLimitMillis: positiveInt.max(1_000_000).optional(),
    memoryLimitMiB: positiveInt.max(1_048_576).optional(),
    limits: ResourceAmountsSchema.optional(),
    scratchEnforcement: z.enum(["required", "best_effort"]).optional(),
    isolation: z.enum(["shared_kernel", "virtual_machine"]).optional(),
    accelerators: z.array(AcceleratorRequirementSchema).optional(),
  })
  .strict();
export const ImageSelectorSchema: z.ZodType<ImageSelector> = z.union([
  z.object({ versionId: id }).strict(),
  z.object({ imageId: id, alias: z.string().trim().min(1).max(128) }).strict(),
]);
export const StorageRequestSchema: z.ZodType<StorageRequest> = z
  .object({
    storageProfileId: id,
    authorizedSubpath: z
      .string()
      .min(1)
      .max(1024)
      .refine(
        (p) =>
          p === "." ||
          (!p.startsWith("/") &&
            !/^[A-Za-z]:/.test(p) &&
            !p.includes("\0") &&
            !p.includes("\\") &&
            !p.endsWith("/") &&
            p
              .split("/")
              .every(
                (part) => part !== ".." && part !== "." && part.length > 0,
              )),
        "Must be a safe relative path or explicitly authorized SMB root",
      ),
    mountPath: z
      .string()
      .regex(/^\/(?:[A-Za-z0-9._-]+\/?)*$/)
      .refine(
        (p) =>
          !p.endsWith("/") &&
          !p.split("/").includes("..") &&
          !p.split("/").includes("."),
        "Must be a normalized absolute path",
      ),
    mode: z.enum(["read_only", "read_write"]),
  })
  .strict();
export const LeaseRequestSchema = z
  .object({
    requestedSeconds: positiveInt.max(31_536_000).optional(),
    maximumLifetimeSeconds: positiveInt.max(31_536_000).optional(),
    queueTimeoutSeconds: positiveInt.max(86_400).optional(),
    provisioningTimeoutSeconds: positiveInt.max(86_400).optional(),
    expiryPolicyId: id.optional(),
  })
  .strict();
export const AccessRequestSchema = z
  .object({
    protocol: z.enum(["ssh", "rdp", "vnc", "none"]),
    clientPublicKey: z.string().trim().min(32).max(16_384).optional(),
  })
  .strict()
  .refine((v) => v.protocol !== "none" || v.clientPublicKey === undefined, {
    message: "No-access requests do not supply an interactive public key",
  })
  .refine((v) => v.protocol !== "vnc" || v.clientPublicKey === undefined, {
    message: "VNC requests use a lease password",
  });
const checkoutRequest = {
  checkout: CheckoutSelectionSchema.optional(),
  restoreExecution: RestoreExecutionModeSchema.optional(),
  retention: RetentionIntentSchema.optional(),
} as const;
const canRequireExecution = (request: {
  checkout?: z.output<typeof CheckoutSelectionSchema> | undefined;
  restoreExecution?: z.output<typeof RestoreExecutionModeSchema> | undefined;
}) =>
  request.restoreExecution !== "require" ||
  request.checkout?.mode === "checkout";
const requireExecutionIssue = {
  path: ["restoreExecution"],
  message: "Required execution restore needs an exact checkoutId",
};
export const ExactAcquireRequestSchema = z
  .object({
    delegable: z.boolean().optional(),
    image: ImageSelectorSchema,
    resources: RequestedResourcesSchema,
    networkProfileId: id,
    network: ManagedNetworkSelectionSchema.optional(),
    projectServices: ProjectServicesSchema.optional(),
    ...checkoutRequest,
    kind: z.enum(["container", "vm"]).optional(),
    guestOs: z.enum(["linux", "windows", "macos"]).optional(),
    allowedArchitectures: z
      .array(z.enum(["amd64", "arm64"]))
      .min(1)
      .optional(),
    allowedProviders: z
      .array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/))
      .min(1)
      .optional(),
    locality: z.literal("local_only").optional(),
    siteIds: z.array(siteKey).optional(),
    allowedMachineIds: z.array(id).min(1).optional(),
    allowedNodeIds: z.array(id).min(1).optional(),
    requiredLabels: z.record(z.string(), z.string().max(256)).optional(),
    requiredCapabilities: z
      .array(
        z.enum([
          "offlineLeaseEnforcement",
          "cpuHardLimit",
          "memoryHardLimit",
          "scratchHardLimit",
          "networkPolicyEnforcement",
        ]),
      )
      .optional(),
    capabilityQuery: CapabilityQuerySchema.optional(),
    storage: z.array(StorageRequestSchema).optional(),
    startupTools: StartupToolsSchema.optional(),
    access: AccessRequestSchema.optional(),
    lease: LeaseRequestSchema.optional(),
    labels: z.record(z.string(), z.string().max(1024)).optional(),
    clientRef: z.string().max(512).optional(),
  })
  .strict()
  .refine(
    (value) =>
      !(
        value.kind === "container" &&
        value.resources.isolation === "virtual_machine"
      ) &&
      !(value.kind === "vm" && value.resources.isolation === "shared_kernel"),
    { message: "Isolation is incompatible with the requested resource kind" },
  )
  .refine(canRequireExecution, requireExecutionIssue);
const ResourcePreferenceSchema = z
  .object({
    minimum: nonnegativeInt.optional(),
    exact: nonnegativeInt.optional(),
    maximum: nonnegativeInt.optional(),
  })
  .strict()
  .refine(
    ({ minimum, exact, maximum }) =>
      (minimum !== undefined || exact !== undefined || maximum !== undefined) &&
      (exact === undefined || minimum === undefined) &&
      (maximum === undefined || (exact ?? minimum ?? 0) <= maximum),
    "Resource preference is inconsistent",
  );

const environmentAcquire = z
  .object({
    delegable: z.boolean().optional(),
    environment: z.discriminatedUnion("mode", [
      z
        .object({
          mode: z.literal("requirements"),
          os: z.enum(["linux", "windows", "macos"]),
        })
        .strict(),
      z.object({ mode: z.literal("image"), versionId: id }).strict(),
    ]),
    ...checkoutRequest,
    placement: z.object({ engineId: id }).strict().optional(),
    capabilityQuery: CapabilityQuerySchema.optional(),
    resources: z
      .object({
        cpuMillis: ResourcePreferenceSchema.optional(),
        memoryMiB: ResourcePreferenceSchema.optional(),
        scratchMiB: ResourcePreferenceSchema.optional(),
        accelerators: z.array(AcceleratorRequirementSchema).optional(),
      })
      .strict()
      .superRefine((resources, ctx) => {
        for (const [key, maximum] of [
          ["cpuMillis", 1_000_000],
          ["memoryMiB", 1_048_576],
          ["scratchMiB", 1_048_576],
        ] as const) {
          for (const [field, value] of Object.entries(resources[key] ?? {})) {
            if (
              value !== undefined &&
              (value < (key === "scratchMiB" ? 0 : 1) || value > maximum)
            ) {
              ctx.addIssue({
                code: "custom",
                path: [key, field],
                message: "Resource value is outside the supported range",
              });
            }
          }
        }
      })
      .optional(),
    networkProfileId: id.optional(),
    network: EnvironmentNetworkSelectionSchema.optional(),
    projectServices: ProjectServicesSchema.optional(),
    toolDisk: VmToolDiskSchema.optional(),
    storage: z.array(StorageRequestSchema).optional(),
    startupTools: StartupToolsSchema.optional(),
    access: AccessRequestSchema.optional(),
    lease: LeaseRequestSchema.optional(),
    labels: z.record(z.string(), z.string().max(1024)).optional(),
    clientRef: z.string().max(512).optional(),
  })
  .strict();
const hasSingleNetworkProfile = ({
  networkProfileId,
  network,
}: {
  networkProfileId?: string | undefined;
  network?: z.output<typeof EnvironmentNetworkSelectionSchema> | undefined;
}) => !(networkProfileId && network && "profileId" in network);
const singleNetworkProfileIssue = {
  path: ["networkProfileId"],
  message: "Specify the network profile only once",
};

export const EnvironmentAcquireRequestSchema = environmentAcquire
  .refine(canRequireExecution, requireExecutionIssue)
  .refine(hasSingleNetworkProfile, singleNetworkProfileIssue);
/** An exact saved selection can supply the system version without another selector. */
export const SavedEnvironmentAcquireRequestSchema = environmentAcquire
  .omit({ environment: true })
  .extend({ checkout: SavedCheckoutSelectionSchema })
  .refine(canRequireExecution, requireExecutionIssue)
  .refine(hasSingleNetworkProfile, singleNetworkProfileIssue);

export const AcquireRequestSchema = z.union([
  EnvironmentAcquireRequestSchema,
  SavedEnvironmentAcquireRequestSchema,
  ExactAcquireRequestSchema,
]);

export const RenewRequestSchema = z
  .object({
    generation: positiveInt,
    expectedLeaseVersion: positiveInt,
    requestedTtlSec: positiveInt.max(31_536_000).optional(),
  })
  .strict();
export const AccessCommandRequestSchema = z
  .object({ generation: positiveInt })
  .strict();
export const RevokeRequestSchema = z
  .object({
    generation: positiveInt.nullable(),
    expectedTicketVersion: positiveInt,
    reason: z.string().trim().min(1).max(1024),
  })
  .strict();
export const AuthenticatedPrincipalSchema: z.ZodType<AuthenticatedPrincipal> = z
  .object({
    consumerId: id,
    role: z.enum(["viewer", "consumer", "operator", "admin"]),
    scopes: z.array(z.string()),
    source: z.enum(["bearer", "session"]),
  })
  .strict();
export const PageQuerySchema = z
  .object({
    cursor: z.string().min(1).max(2048).optional(),
    limit: boundedPage.optional(),
  })
  .strict();
export const TicketListQuerySchema = z
  .object({
    cursor: z.string().min(1).max(2048).optional(),
    limit: boundedPage.optional(),
    phase: z
      .enum([
        "queued",
        "reserved",
        "provisioning",
        "ready",
        "releasing",
        "released",
      ])
      .optional(),
  })
  .strict();
export const EventQuerySchema = z
  .object({
    after: eventCursor.optional(),
    limit: boundedPage.optional(),
    ticketId: id.optional(),
  })
  .strict();
const utc = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .datetime({ offset: false });
export const TicketSummarySchema = z
  .object({
    id,
    consumerId: id,
    phase: z.enum([
      "queued",
      "reserved",
      "provisioning",
      "ready",
      "releasing",
      "released",
    ]),
    version: positiveInt,
    pinnedImageVersionId: id,
    terminalReason: z
      .enum([
        "consumer_release",
        "consumer_cancel",
        "queue_timeout",
        "provision_timeout",
        "provision_failed",
        "unclaimed_timeout",
        "lease_expired",
        "max_lifetime",
        "resource_lost",
        "admin_revoke",
      ])
      .nullable(),
    cleanupStatus: z.enum([
      "not_needed",
      "pending",
      "running",
      "blocked",
      "complete",
    ]),
    createdAt: utc,
    updatedAt: utc,
    readyAt: utc.nullable(),
    releasedAt: utc.nullable(),
  })
  .strict();
export function CursorPageSchema<T extends z.ZodType>(item: T) {
  return z
    .object({ items: z.array(item), nextCursor: z.string().nullable() })
    .strict();
}
export const StorageVersionPageSchema = CursorPageSchema(
  StorageVersionViewSchema,
);
export const CheckoutPageSchema = CursorPageSchema(CheckoutViewSchema);
export const StorageReferencePageSchema = CursorPageSchema(
  StorageReferenceViewSchema,
);
export const TicketSummaryPageSchema = CursorPageSchema(TicketSummarySchema);
export const ConsumerTicketStatusSchema = z.enum([
  "pending",
  "ready",
  "closing",
  "closed",
  "failed",
]);
const consumerTicketProgressShape = {
  status: ConsumerTicketStatusSchema,
  progress: z.enum(["queued", "preparing"]).optional(),
  reason: z.string().min(1).max(256).optional(),
};
export const ConsumerTicketSummarySchema: z.ZodType<ConsumerTicketSummary> =
  TicketSummarySchema.extend(
    consumerTicketProgressShape,
  ) as z.ZodType<ConsumerTicketSummary>;
export const ConsumerTicketSummaryPageSchema = CursorPageSchema(
  ConsumerTicketSummarySchema,
);
export const ResourceEventSchema: z.ZodType<ResourceEvent> = z
  .object({
    id: eventCursor,
    aggregateType: z.string().min(1),
    aggregateId: id,
    aggregateVersion: positiveInt,
    eventType: z.string().min(1),
    occurredAt: utc,
    payload: z.json(),
  })
  .strict();
export const ResourceEventPageSchema = CursorPageSchema(ResourceEventSchema);
export const ApiErrorResponseSchema: z.ZodType<ApiErrorResponse> = z
  .object({
    error: z
      .object({
        code: z.string().min(1),
        message: z.string(),
        details: z.record(z.string(), z.json()),
        retryable: z.boolean(),
        requestId: id,
        operationOutcome: z.enum(["rejected", "closed"]).optional(),
      })
      .strict(),
  })
  .strict();

export const ResourceContractSchema = z
  .object({
    toolDisk: VmToolDiskSchema.optional(),
    request: ResourceAmountsSchema,
    limit: ResourceAmountsSchema,
    memoryCeilingMiB: positiveInt.max(1_048_576).optional(),
    scratchEnforcement: z.enum(["required", "best_effort"]),
    isolation: z.enum(["shared_kernel", "virtual_machine"]),
    accelerators: z.array(AcceleratorRequirementSchema),
  })
  .strict()
  .refine(
    (contract) =>
      contract.request.cpuMillis <= contract.limit.cpuMillis &&
      contract.request.memoryMiB <= contract.limit.memoryMiB &&
      contract.request.scratchMiB <= contract.limit.scratchMiB &&
      (contract.memoryCeilingMiB === undefined ||
        contract.limit.memoryMiB <= contract.memoryCeilingMiB),
    "Requested resources must not exceed execution limits",
  );
const resourceContractSchema = ResourceContractSchema;
const acceptedLeaseSchema: z.ZodType<AcceptedLeaseRequest> = z
  .object({
    requestedSeconds: positiveInt,
    maximumLifetimeSeconds: positiveInt,
    queueTimeoutSeconds: positiveInt.nullable(),
    provisioningTimeoutSeconds: positiveInt.nullable(),
    expiryPolicyId: id,
    maximumTtlSeconds: positiveInt,
  })
  .strict();
export const AcceptedAcquireRequestSchema = z
  .object({
    image: z.object({ versionId: id }).strict(),
    resources: resourceContractSchema,
    networkProfileId: id,
    kind: z.enum(["container", "vm"]),
    guestOs: z.enum(["linux", "windows", "macos"]).optional(),
    allowedArchitectures: z
      .tuple([z.enum(["amd64", "arm64"])])
      .rest(z.enum(["amd64", "arm64"])),
    allowedProviders: z
      .tuple([z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)])
      .rest(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)),
    locality: z.literal("local_only"),
    siteIds: z.array(siteKey),
    allowedMachineIds: z.tuple([id]).rest(id).optional(),
    allowedNodeIds: z.tuple([id]).rest(id).optional(),
    requiredLabels: z.record(z.string(), z.string()),
    requiredCapabilities: z.array(
      z.enum([
        "offlineLeaseEnforcement",
        "cpuHardLimit",
        "memoryHardLimit",
        "scratchHardLimit",
        "networkPolicyEnforcement",
      ]),
    ),
    capabilityQuery: CapabilityQuerySchema.optional(),
    managedNetwork: ManagedNetworkReferenceSchema.optional(),
    projectServices: ProjectServicesSchema.optional(),
    ...checkoutRequest,
    storage: z.array(StorageRequestSchema),
    startupTools: StartupToolsSchema.optional(),
    access: AccessRequestSchema,
    lease: acceptedLeaseSchema,
    labels: z.record(z.string(), z.string()),
    clientRef: z.string().optional(),
  })
  .strict()
  .refine(canRequireExecution, requireExecutionIssue);
export const LeaseViewSchema: z.ZodType<LeaseView> = z
  .object({
    id,
    generation: positiveInt,
    version: positiveInt,
    state: z.enum(["pending", "active", "revoking", "revoked"]),
    claimBy: utc.nullable(),
    claimedAt: utc.nullable(),
    expiresAt: utc.nullable(),
    renewUntil: utc.nullable(),
    revokedAt: utc.nullable(),
  })
  .strict();
export const TicketPlacementViewSchema: z.ZodType<TicketPlacementView> = z
  .object({
    machineId: id,
    nodeId: id,
    provider: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    architecture: z.enum(["amd64", "arm64"]),
    imageArtifactId: id,
    guestOs: z.enum(["linux", "windows", "macos"]).optional(),
  })
  .strict();
export const TicketHealthViewSchema: z.ZodType<TicketHealthView> = z
  .object({
    state: z.enum(["unknown", "preparing", "healthy", "degraded", "lost"]),
    observedAt: utc.nullable(),
    reasonCodes: z.array(z.string()),
  })
  .strict();
export const SchedulingViewSchema: z.ZodType<SchedulingView> = z
  .object({
    availability: z
      .enum(["unsupported", "temporarily_unavailable", "available"])
      .optional(),
    checkedAt: utc.nullable(),
    reasonCodes: z.array(z.string()),
    matchingNodeCount: nonnegativeInt,
    nextCheckAt: utc.nullable(),
  })
  .strict();
export const PendingRenewalViewSchema: z.ZodType<PendingRenewalView> = z
  .object({
    renewalId: id,
    proposedLeaseVersion: positiveInt,
    proposedExpiresAt: utc,
    lastConfirmedExpiresAt: utc,
    decisionDeadline: utc,
  })
  .strict();
export const CleanupBlockerViewSchema: z.ZodType<CleanupBlockerView> = z
  .object({
    managedResourceId: id,
    kind: z.string(),
    reasonCodes: z.array(z.string()),
    retainUntil: utc.nullable(),
    nextCheckAt: utc.nullable(),
  })
  .strict();
const ticketViewObjectSchema = TicketSummarySchema.extend({
  environmentId: id.nullable().optional(),
  networkMode: z
    .enum(["isolated_bridge", "isolated_vm", "trusted_nat"])
    .optional(),
  acceptedRequest: AcceptedAcquireRequestSchema,
  pinnedProfileRevisions: z
    .object({
      networkProfileRevisionId: id,
      storageProfileRevisionIds: z.array(id),
    })
    .strict(),
  queueDeadline: utc.nullable(),
  provisioningDeadline: utc.nullable(),
  lease: LeaseViewSchema.nullable(),
  placement: TicketPlacementViewSchema.nullable(),
  health: TicketHealthViewSchema,
  scheduling: SchedulingViewSchema,
  renewalPending: PendingRenewalViewSchema.nullable(),
  cleanupBlockedResources: z.array(CleanupBlockerViewSchema),
}).strict();
// The object schema performs full strict runtime validation; this annotation preserves exactOptionalPropertyTypes at the public DTO boundary.
export const TicketViewSchema: z.ZodType<TicketView> =
  ticketViewObjectSchema as z.ZodType<TicketView>;
/** Decodes the persisted Ticket DTO fields before health policy interprets the observation. */
export const TicketDetailFieldsSchema: z.ZodType<Omit<TicketView, "health">> =
  ticketViewObjectSchema.omit({ health: true }) as z.ZodType<
    Omit<TicketView, "health">
  >;
export const ConsumerTicketViewSchema: z.ZodType<ConsumerTicketView> =
  ticketViewObjectSchema
    .extend({
      ...consumerTicketProgressShape,
      expiresAt: utc.nullable(),
      checkoutDisks: CheckoutDiskSetSchema.optional(),
      executionRestore: ExecutionRestoreOutcomeSchema.optional(),
      saveOperationId: id.optional(),
      saveReceipt: SaveReceiptSchema.optional(),
    })
    .refine(
      (ticket) =>
        ticket.saveReceipt === undefined ||
        ticket.saveReceipt.operationId === ticket.saveOperationId,
      {
        path: ["saveReceipt"],
        message:
          "The save receipt must belong to this Ticket's Storage operation",
      },
    )
    .refine(
      (ticket) => {
        const result = ticket.executionRestore;
        const requested = ticket.acceptedRequest.restoreExecution ?? "off";
        if (result === undefined) return true;
        if (result.mode !== "cold") return requested !== "off";
        return requested === "off"
          ? result.fallbackReason === undefined
          : requested === "prefer" && result.fallbackReason !== undefined;
      },
      {
        path: ["executionRestore"],
        message: "The restore outcome must honor the original request",
      },
    ) as z.ZodType<ConsumerTicketView>;

/** A visible allocation and its durable links. Topology-only references are null for tenants. */
export const EnvironmentViewSchema = z
  .object({
    id,
    name: z.string().min(1),
    kind: z.enum(["tenant", "infrastructure"]),
    environmentType: z.enum(["container", "vm"]),
    ticketId: id.nullable(),
    ticketConsumerId: id.nullable(),
    ticketPhase: TicketSummarySchema.shape.phase.nullable(),
    parentEnvironmentId: id.nullable(),
    machineId: id,
    nodeId: id,
    poolId: id.nullable(),
    runtimeId: id.nullable(),
    provider: z.enum(["docker", "hyperv", "tart"]),
    architecture: z.enum(["amd64", "arm64"]),
    guestOs: z.enum(["linux", "windows", "macos"]),
    generation: positiveInt,
    desiredState: z.enum(["present", "stopped", "absent"]),
    observedState: z.enum([
      "unknown",
      "absent",
      "creating",
      "running",
      "stopped",
      "error",
    ]),
    cleanupStatus: z.enum(["pending", "running", "blocked", "complete"]),
    lifecycle: EnvironmentLifecycleSchema.optional(),
    drainRequested: z.boolean(),
    createdAt: utc,
    updatedAt: utc,
    lease: LeaseViewSchema.nullable(),
    resources: ResourceContractSchema.nullable(),
    networkMode: z
      .enum(["isolated_bridge", "isolated_vm", "trusted_nat"])
      .nullable(),
    latestOperation: z
      .object({
        id,
        kind: z.string().min(1),
        state: z.enum([
          "planned",
          "running",
          "succeeded",
          "failed",
          "unknown",
          "cancelled",
        ]),
        updatedAt: utc,
      })
      .strict()
      .nullable(),
    storage: z.array(
      z
        .object({
          mountPath: z.string().min(1),
          mode: z.enum(["read_only", "read_write"]),
        })
        .strict(),
    ),
  })
  .strict();
export const EnvironmentPageSchema = CursorPageSchema(EnvironmentViewSchema);
export type EnvironmentView = z.output<typeof EnvironmentViewSchema>;
/** The current consumer's environments by default, or the authorized managed inventory. */
export const EnvironmentListQuerySchema = PageQuerySchema.extend({
  scope: z.enum(["own", "managed"]).optional(),
  filter: z.enum(["active", "vm", "container"]).optional(),
}).strict();
export type EnvironmentListQuery = z.input<typeof EnvironmentListQuerySchema>;
const activeLeaseShape = {
  id,
  generation: positiveInt,
  version: positiveInt,
  state: z.literal("active"),
  claimBy: utc,
  claimedAt: utc.nullable(),
  expiresAt: utc,
  renewUntil: utc,
  revokedAt: utc.nullable(),
};
export const ReadyTicketViewSchema: z.ZodType<ReadyTicketView> =
  ticketViewObjectSchema.extend({
    phase: z.literal("ready"),
    lease: z.object(activeLeaseShape).strict(),
    placement: TicketPlacementViewSchema,
  }) as z.ZodType<ReadyTicketView>;
export const ReleasedTicketViewSchema: z.ZodType<ReleasedTicketView> =
  ticketViewObjectSchema.extend({
    phase: z.literal("released"),
    terminalReason: z.enum([
      "consumer_release",
      "consumer_cancel",
      "queue_timeout",
      "provision_timeout",
      "provision_failed",
      "unclaimed_timeout",
      "lease_expired",
      "max_lifetime",
      "resource_lost",
      "admin_revoke",
    ]),
    cleanupStatus: z.enum(["not_needed", "complete"]),
    releasedAt: utc,
  }) as z.ZodType<ReleasedTicketView>;
export const AcquireReceiptSchema: z.ZodType<AcquireReceipt> = z
  .object({
    ticket: TicketViewSchema,
    idempotencyKey: z.string().min(1).max(200),
  })
  .strict() as z.ZodType<AcquireReceipt>;
export const ConsumerAcquireReceiptSchema: z.ZodType<ConsumerAcquireReceipt> = z
  .object({
    ticket: ConsumerTicketViewSchema,
    idempotencyKey: z.string().min(1).max(200),
  })
  .strict();
export const ConsumerTicketEndRequestSchema: z.ZodType<ConsumerTicketEndRequest> =
  z
    .object({
      desiredState: z.literal("closed"),
      retention: RetentionIntentSchema.optional(),
      retainExecution: z.boolean().optional(),
    })
    .strict()
    .refine(
      ({ retention, retainExecution }) =>
        !retainExecution ||
        retention === undefined ||
        retention.mode === "checkout",
      {
        path: ["retainExecution"],
        message: "Retaining execution requires a complete Checkout",
      },
    );
/** Canonical lowercase SHA-256 fingerprint of one normalized acquisition request. */
export const AcquireRequestHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
/** Read-only lookup criteria for the original consumer acquisition receipt. */
export const AcquireReceiptQuerySchema = z
  .object({ requestHash: AcquireRequestHashSchema })
  .strict();
/** Verified cleanup facts kept with a history-pruned acquisition key. */
export const AcquireHistoryCleanupFactsSchema: z.ZodType<AcquireHistoryCleanupFacts> =
  z
    .object({
      releasedAt: utc,
      cleanupStatus: z.enum(["complete", "not_needed"]),
      terminalReason: z.string().nullable(),
      allocationIds: z.array(id),
      operationIds: z.array(id),
    })
    .strict();
const acquireClosedFactsSchema = z
  .object({
    ticketId: id.nullable(),
    reason: z.enum(["withdrawn", "history_retention"]),
    closedAt: utc,
    cleanup: AcquireHistoryCleanupFactsSchema.optional(),
  })
  .strict();
/** Terminal facts shared by a closed decision and a closed-key acquire error. */
export const AcquireClosedFactsSchema: z.ZodType<AcquireClosedFacts> =
  acquireClosedFactsSchema as unknown as z.ZodType<AcquireClosedFacts>;
/** Durable outcome of one consumer acquisition key, discriminated by outcome. */
export const AcquireDecisionSchema: z.ZodType<AcquireDecision> =
  z.discriminatedUnion("outcome", [
    z
      .object({
        outcome: z.literal("accepted"),
        requestHash: AcquireRequestHashSchema,
        ticketId: id,
      })
      .strict(),
    z
      .object({
        outcome: z.literal("rejected"),
        requestHash: AcquireRequestHashSchema,
        code: z.enum([
          "invalid_request",
          "environment_unsupported",
          "not_found",
          "queue_limit_exceeded",
          "execution_restore_unavailable",
        ]),
        admissionLimit: AdmissionLimitSchema.optional(),
        executionReason: ExecutionRestoreFailureSchema.optional(),
      })
      .strict()
      .refine(
        ({ code, executionReason }) =>
          (code === "execution_restore_unavailable") ===
          (executionReason !== undefined),
        {
          message: "An unavailable execution restore requires a reason",
        },
      ),
    acquireClosedFactsSchema
      .extend({
        outcome: z.literal("closed"),
        requestHash: AcquireRequestHashSchema,
      })
      .strict(),
    z
      .object({
        outcome: z.literal("unknown"),
        requestHash: AcquireRequestHashSchema,
      })
      .strict(),
  ]) as unknown as z.ZodType<AcquireDecision>;
const preparedConsumerTicketWriteShape = {
  contract: z.literal("consumer"),
  schemaVersion: z.literal(1),
  idempotencyKey: z.string().min(1).max(200),
};
export const PreparedConsumerAcquireCommandSchema: z.ZodType<PreparedConsumerAcquireCommand> =
  z
    .object({
      ...preparedConsumerTicketWriteShape,
      kind: z.literal("acquire"),
      request: AcquireRequestSchema,
    })
    .strict() as unknown as z.ZodType<PreparedConsumerAcquireCommand>;
export const PreparedConsumerEndCommandSchema: z.ZodType<PreparedConsumerEndCommand> =
  z
    .object({
      ...preparedConsumerTicketWriteShape,
      kind: z.literal("end"),
      ticketId: id,
      request: ConsumerTicketEndRequestSchema,
    })
    .strict();
const renewalBaseShape = {
  id,
  leaseId: id,
  proposedVersion: positiveInt,
  proposedExpiresAt: utc,
  isInitialClaim: z.boolean(),
  decisionDeadline: utc,
  createdAt: utc,
  updatedAt: utc,
};
const renewalDecisionSchema = z.discriminatedUnion("state", [
  z
    .object({
      ...renewalBaseShape,
      state: z.literal("pending"),
      reasonCode: z.null(),
      confirmedReceipt: z.null(),
    })
    .strict(),
  z
    .object({
      ...renewalBaseShape,
      state: z.literal("confirmed"),
      reasonCode: z.null(),
      confirmedReceipt: z
        .object({
          renewalId: id,
          ticketId: id,
          generation: positiveInt,
          leaseId: id,
          leaseVersion: positiveInt,
          claimedAt: utc,
          expiresAt: utc,
          renewUntil: utc,
          offlineEnforcement: z.enum(["confirmed", "not_guaranteed"]),
          guardAcknowledgementId: id.nullable(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...renewalBaseShape,
      state: z.enum(["rejected", "cancelled"]),
      reasonCode: z.string().min(1),
      confirmedReceipt: z.null(),
    })
    .strict(),
]);
export const LeaseRenewalViewSchema: z.ZodType<LeaseRenewalView> =
  renewalDecisionSchema;
export const RenewReceiptSchema: z.ZodType<RenewReceipt> = z
  .object({
    renewalId: id,
    ticketId: id,
    generation: positiveInt,
    leaseId: id,
    leaseVersion: positiveInt,
    claimedAt: utc,
    expiresAt: utc,
    renewUntil: utc,
    offlineEnforcement: z.enum(["confirmed", "not_guaranteed"]),
    guardAcknowledgementId: id.nullable(),
  })
  .strict();
export const RenewOutcomeSchema: z.ZodType<RenewOutcome> = z.discriminatedUnion(
  "outcome",
  [
    z
      .object({
        outcome: z.literal("confirmed"),
        renewalId: id,
        receipt: RenewReceiptSchema,
      })
      .strict(),
    z
      .object({
        outcome: z.literal("pending"),
        renewal: z
          .object({
            ...renewalBaseShape,
            state: z.literal("pending"),
            reasonCode: z.null(),
            confirmedReceipt: z.null(),
          })
          .strict(),
        location: z.string().min(1),
        lastConfirmedExpiresAt: utc,
      })
      .strict(),
    z
      .object({
        outcome: z.literal("rejected"),
        renewal: z
          .object({
            ...renewalBaseShape,
            state: z.enum(["rejected", "cancelled"]),
            reasonCode: z.string().min(1),
            confirmedReceipt: z.null(),
          })
          .strict(),
        reasonCode: z.string().min(1),
      })
      .strict(),
  ],
) as z.ZodType<RenewOutcome>;
export const AccessGrantSchema: z.ZodType<AccessGrant> = z
  .object({
    ticketId: id,
    leaseId: id,
    leaseVersion: positiveInt,
    generation: positiveInt,
    access: z
      .object({
        protocol: z.enum(["ssh", "rdp", "vnc"]),
        host: z.string().min(1),
        port: positiveInt.max(65535),
        username: z.string().min(1),
        hostKeyFingerprint: z.string().nullable(),
        expiresAt: utc,
      })
      .strict(),
    authentication: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("client_public_key"),
          publicKeyFingerprint: z.string().min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal("ssh_certificate"),
          certificate: z.string().min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal("ephemeral_private_key"),
          privateKey: z.string().min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal("ephemeral_password"),
          password: z.string().min(1),
        })
        .strict(),
    ]),
  })
  .strict();

export const ImageSummarySchema: z.ZodType<ImageSummary> = z
  .object({
    id,
    name: z.string().min(1),
    description: z.string(),
  })
  .strict();
export const ImageArtifactViewSchema: z.ZodType<ImageArtifactView> = z
  .object({
    id,
    provider: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    kind: z.enum(["container", "vm"]),
    architecture: z.enum(["amd64", "arm64"]),
    guestOs: z.enum(["linux", "windows", "macos"]),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    accessProtocols: z.array(z.enum(["ssh", "rdp", "vnc"])),
  })
  .strict();
export const ImageVersionViewSchema: z.ZodType<ImageVersionView> = z
  .object({
    id,
    imageId: id,
    version: z.string().min(1),
    status: z.enum([
      "draft",
      "validating",
      "published",
      "blocked",
      "deprecated",
    ]),
    minimumResources: ResourceAmountsSchema,
    artifacts: z.array(ImageArtifactViewSchema),
  })
  .strict();
export const ImageSummaryPageSchema = CursorPageSchema(ImageSummarySchema);
const preparedCommon = {
  schemaVersion: z.literal(1),
  idempotencyKey: z.string().min(1).max(200),
  ticketId: id,
};
/** Persisted environment access intent with its original key and generation. */
export const PreparedTicketAccessSchema = z
  .object({
    ...preparedCommon,
    kind: z.literal("access"),
    leaseId: id.optional(),
    request: AccessCommandRequestSchema,
  })
  .strict();

// Zod 4 exposes native JSON Schema conversion for the registered public schemas.
export const PublicSchemas = {
  ReadyInventoryQuery: ReadyInventoryQuerySchema,
  ReadyInventoryHttpQuery: ReadyInventoryHttpQuerySchema,
  TicketReadyInventory: TicketReadyInventorySchema,
  CleanupProofQuery: CleanupProofQuerySchema,
  CleanupProofHttpQuery: CleanupProofHttpQuerySchema,
  TicketCleanupProof: TicketCleanupProofSchema,
  ReadyTicketCleanupProof: ReadyTicketCleanupProofSchema,
  PreReadyTicketCleanupProof: PreReadyTicketCleanupProofSchema,
  AuthenticatedPrincipal: AuthenticatedPrincipalSchema,
  AcquireRequest: AcquireRequestSchema,
  ResourceAmounts: ResourceAmountsSchema,
  RequestedResources: RequestedResourcesSchema,
  ImageSelector: ImageSelectorSchema,
  StorageRequest: StorageRequestSchema,
  CheckoutSelection: CheckoutSelectionSchema,
  CheckoutDiskSet: CheckoutDiskSetSchema,
  CheckoutView: CheckoutViewSchema,
  CheckoutPage: CheckoutPageSchema,
  RetentionIntent: RetentionIntentSchema,
  ExecutionRestoreOutcome: ExecutionRestoreOutcomeSchema,
  SaveReceipt: SaveReceiptSchema,
  StorageSaveReceipt: StorageSaveReceiptSchema,
  StorageDiskSlot: StorageDiskSlotSchema,
  StorageResourceRef: StorageResourceRefSchema,
  StorageReadRequest: StorageReadRequestSchema,
  StorageDirectoryRead: StorageDirectoryReadSchema,
  StorageByteRange: StorageByteRangeSchema,
  StorageExportOptions: StorageExportOptionsSchema,
  StorageExportRepresentation: StorageExportRepresentationSchema,
  StorageStreamMetadata: StorageStreamMetadataSchema,
  StorageReferenceListQuery: StorageReferenceListQuerySchema,
  StorageReferenceView: StorageReferenceViewSchema,
  StorageReferencePage: StorageReferencePageSchema,
  StorageVersionListQuery: StorageVersionListQuerySchema,
  StorageVersionView: StorageVersionViewSchema,
  StorageVersionPage: StorageVersionPageSchema,
  StorageOperationView: StorageOperationViewSchema,
  StorageUsage: StorageUsageSchema,
  LeaseRequest: LeaseRequestSchema,
  RenewRequest: RenewRequestSchema,
  AccessCommandRequest: AccessCommandRequestSchema,
  RevokeRequest: RevokeRequestSchema,
  PageQuery: PageQuerySchema,
  TicketListQuery: TicketListQuerySchema,
  EventQuery: EventQuerySchema,
  ResourceEvent: ResourceEventSchema,
  ResourceEventPage: ResourceEventPageSchema,
  TicketSummary: TicketSummarySchema,
  TicketSummaryPage: TicketSummaryPageSchema,
  ConsumerTicketSummary: ConsumerTicketSummarySchema,
  ConsumerTicketSummaryPage: ConsumerTicketSummaryPageSchema,
  ConsumerTicketView: ConsumerTicketViewSchema,
  ConsumerAcquireReceipt: ConsumerAcquireReceiptSchema,
  AcquireDecision: AcquireDecisionSchema,
  ConsumerTicketEndRequest: ConsumerTicketEndRequestSchema,
  AcceptedAcquireRequest: AcceptedAcquireRequestSchema,
  TicketView: TicketViewSchema,
  EnvironmentView: EnvironmentViewSchema,
  EnvironmentPage: EnvironmentPageSchema,
  EnvironmentListQuery: EnvironmentListQuerySchema,
  ReadyTicketView: ReadyTicketViewSchema,
  ReleasedTicketView: ReleasedTicketViewSchema,
  AcquireReceipt: AcquireReceiptSchema,
  LeaseView: LeaseViewSchema,
  TicketPlacementView: TicketPlacementViewSchema,
  TicketHealthView: TicketHealthViewSchema,
  SchedulingView: SchedulingViewSchema,
  PendingRenewalView: PendingRenewalViewSchema,
  CleanupBlockerView: CleanupBlockerViewSchema,
  LeaseRenewalView: LeaseRenewalViewSchema,
  RenewReceipt: RenewReceiptSchema,
  RenewOutcome: RenewOutcomeSchema,
  AccessGrant: AccessGrantSchema,
  ImageSummary: ImageSummarySchema,
  ImageArtifactView: ImageArtifactViewSchema,
  ImageVersionView: ImageVersionViewSchema,
  ImageSummaryPage: ImageSummaryPageSchema,
  PreparedTicketAccess: PreparedTicketAccessSchema,
  ApiErrorResponse: ApiErrorResponseSchema,
} as const;
export function toPublicJsonSchema() {
  return z.toJSONSchema(z.object(PublicSchemas).strict(), {
    target: "draft-2020-12",
  });
}

type Assert<T extends true> = T;
type Normalize<T> = T extends unknown
  ? T extends readonly (infer U)[]
    ? readonly Normalize<U>[]
    : T extends object
      ? {
          readonly [K in keyof T as {} extends Pick<T, K>
            ? never
            : K]: Normalize<T[K]>;
        } & {
          readonly [K in keyof T as {} extends Pick<T, K>
            ? K
            : never]?: Normalize<Exclude<T[K], undefined>>;
        }
      : T
  : never;
type Fits<Contract, Schema> = [Normalize<Contract>] extends [
  Normalize<z.output<Schema>>,
]
  ? [Normalize<z.output<Schema>>] extends [Normalize<Contract>]
    ? true
    : false
  : false;
export type SchemaContractChecks = [
  Assert<Fits<AuthenticatedPrincipal, typeof AuthenticatedPrincipalSchema>>,
  Assert<Fits<ResourceAmounts, typeof ResourceAmountsSchema>>,
  Assert<Fits<AcceleratorRequirement, typeof AcceleratorRequirementSchema>>,
  Assert<Fits<RequestedResources, typeof RequestedResourcesSchema>>,
  Assert<Fits<ImageSelector, typeof ImageSelectorSchema>>,
  Assert<Fits<StorageRequest, typeof StorageRequestSchema>>,
  Assert<Fits<AcquireRequest, typeof AcquireRequestSchema>>,
  Assert<Fits<LeaseRequest, typeof LeaseRequestSchema>>,
  Assert<Fits<AccessRequest, typeof AccessRequestSchema>>,
  Assert<Fits<RenewRequest, typeof RenewRequestSchema>>,
  Assert<Fits<RevokeRequest, typeof RevokeRequestSchema>>,
  Assert<Fits<PageQuery, typeof PageQuerySchema>>,
  Assert<Fits<TicketListQuery, typeof TicketListQuerySchema>>,
  Assert<Fits<EventQuery, typeof EventQuerySchema>>,
  Assert<Fits<ResourceEvent, typeof ResourceEventSchema>>,
  Assert<Fits<TicketSummary, typeof TicketSummarySchema>>,
  Assert<Fits<CursorPage<TicketSummary>, typeof TicketSummaryPageSchema>>,
  Assert<Fits<ResourceContract, typeof resourceContractSchema>>,
  Assert<Fits<AcceptedLeaseRequest, typeof acceptedLeaseSchema>>,
  Assert<Fits<AcceptedAcquireRequest, typeof AcceptedAcquireRequestSchema>>,
  Assert<Fits<TicketView, typeof TicketViewSchema>>,
  Assert<Fits<LeaseView, typeof LeaseViewSchema>>,
  Assert<Fits<TicketPlacementView, typeof TicketPlacementViewSchema>>,
  Assert<Fits<TicketHealthView, typeof TicketHealthViewSchema>>,
  Assert<Fits<SchedulingView, typeof SchedulingViewSchema>>,
  Assert<Fits<PendingRenewalView, typeof PendingRenewalViewSchema>>,
  Assert<Fits<CleanupBlockerView, typeof CleanupBlockerViewSchema>>,
  Assert<Fits<LeaseRenewalView, typeof LeaseRenewalViewSchema>>,
  Assert<Fits<AccessGrant, typeof AccessGrantSchema>>,
  Assert<Fits<ApiErrorResponse, typeof ApiErrorResponseSchema>>,
  Assert<Fits<ImageSummary, typeof ImageSummarySchema>>,
  Assert<Fits<ImageArtifactView, typeof ImageArtifactViewSchema>>,
  Assert<Fits<ImageVersionView, typeof ImageVersionViewSchema>>,
  Assert<Fits<AcquireReceipt, typeof AcquireReceiptSchema>>,
  Assert<Fits<RenewReceipt, typeof RenewReceiptSchema>>,
  Assert<Fits<RenewOutcome, typeof RenewOutcomeSchema>>,
  Assert<Fits<ReadyTicketView, typeof ReadyTicketViewSchema>>,
  Assert<Fits<ReleasedTicketView, typeof ReleasedTicketViewSchema>>,
  Assert<Fits<PreparedTicketAccess, typeof PreparedTicketAccessSchema>>,
  Assert<Fits<AcquireDecision, typeof AcquireDecisionSchema>>,
];
export const schemaContractChecks: SchemaContractChecks = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];
