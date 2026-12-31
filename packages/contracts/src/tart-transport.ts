import { projectDispositionSchema } from "./runtime-engine-workspace.js";
import { EngineStorageBackingSchema } from "./engine-storage.js";
import { z } from "zod";
import {
  tartAllocationIdentitySchema,
  tartGuestBootstrapRequestSchema,
  tartProjectRequestSchema,
  tartInspectionSchema,
  tartLocalTemplateRefSchema,
  tartReconcileRequestSchema,
} from "./tart-runtime.js";
import { tartNetworkPlanSchema } from "./tart-network.js";
import {
  CapturePlanSchema,
  CheckoutOperationFenceSchema,
  ExecutionRestoreFenceProofSchema,
  NativeCheckpointRefSchema,
  StoppedCheckoutProofSchema,
} from "./checkout-runtime.js";

const nonce = z.string().uuid();
const artifactDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const tartRuntimeTemplateProofSchema = z
  .object({
    templateRef: tartLocalTemplateRefSchema,
    artifactDigest,
    proofKind: z.literal("sealed_local_bundle_v1"),
    sealedAt: z.string().datetime({ offset: true }),
  })
  .strict();
const installedIdentity = {
  installationId: z.string().min(1).max(200),
  runtimeIdentityId: z.string().min(1).max(200),
};

const checkoutId = z.string().min(1).max(200);
const workspaceSlotId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const tartBlankWorkspaceBytesSchema = z
  .number()
  .int()
  .positive()
  .safe()
  .multipleOf(4096);
export const tartCheckoutImageSchema = z.strictObject({
  path: z.string().startsWith("/").max(4096),
  digest: artifactDigest,
  bytes: z.number().int().positive().safe(),
});
export const tartCheckoutSystemSchema = z.strictObject({
  "config.json": tartCheckoutImageSchema,
  "disk.img": tartCheckoutImageSchema,
  "nvram.bin": tartCheckoutImageSchema,
});

const tartLocalReplicaAddressSchema = z.strictObject({
  replicaId: checkoutId,
  locationRef: z
    .string()
    .regex(/^tart-local:[0-9a-f-]{36}:[0-9a-f]{64}:[0-9]+$/),
});
const replicaSourceSchema = z.strictObject({
  kind: z.literal("replica"),
  replicaId: checkoutId,
  // Archive stage addresses are native checkout inputs, never original save receipts.
  locationRef: z
    .string()
    .regex(
      /^(?:tart-local:[0-9a-f-]{36}:[0-9a-f]{64}:[0-9]+|tart-archive:[0-9a-f-]{36}:[0-9a-f-]{36})$/u,
    ),
});

/** Runtime-only sources of the exact Storage versions. Omitted system source uses the sealed catalog template. */
export const tartRuntimeCheckoutSchema = z.strictObject({
  systemVersionId: checkoutId,
  system: z
    .discriminatedUnion("kind", [
      replicaSourceSchema,
      z.strictObject({
        kind: z.literal("sealed"),
        files: tartCheckoutSystemSchema,
      }),
    ])
    .optional(),
  workspaces: z
    .array(
      z.strictObject({
        slotId: workspaceSlotId,
        versionId: checkoutId,
        source: z.discriminatedUnion("kind", [
          replicaSourceSchema,
          z.strictObject({
            kind: z.literal("blank"),
            bytes: tartBlankWorkspaceBytesSchema,
          }),
          z.strictObject({
            kind: z.literal("sealed"),
            volumeId: z.uuid(),
            image: tartCheckoutImageSchema,
          }),
        ]),
      }),
    )
    .refine(
      (slots) =>
        new Set(slots.map(({ slotId }) => slotId.toLowerCase())).size ===
        slots.length,
    ),
  execution: z
    .strictObject({
      mode: z.enum(["off", "prefer", "require"]),
      checkpoint: NativeCheckpointRefSchema.optional(),
    })
    .optional(),
});

export const tartCheckpointRegistrationSchema = NativeCheckpointRefSchema.pick({
  registrationId: true,
  capabilityId: true,
  identityAuthorityId: true,
});
export const tartLocalReplicaReceiptSchema = z.strictObject({
  ...tartLocalReplicaAddressSchema.shape,
  chargedBytes: z.number().int().nonnegative().safe(),
});
export const tartCheckoutCaptureResultSchema = z.strictObject({
  kind: z.literal("checkout.captured"),
  identity: tartAllocationIdentitySchema,
  capturedIdentity: tartAllocationIdentitySchema,
  proof: StoppedCheckoutProofSchema,
  replicas: z.array(tartLocalReplicaReceiptSchema),
  checkpointStorage: tartLocalReplicaReceiptSchema.optional(),
  executionUnavailable: z.literal("checkpoint_unverified").optional(),
});
export const tartCheckoutRestoreResultSchema = z.strictObject({
  kind: z.literal("checkout.restored"),
  identity: tartAllocationIdentitySchema,
  proof: ExecutionRestoreFenceProofSchema,
});
export const tartCheckoutReleaseResultSchema = z.strictObject({
  kind: z.literal("checkout.released"),
  identity: tartAllocationIdentitySchema,
  operationId: checkoutId,
  saveFence: CheckoutOperationFenceSchema,
  replica: tartLocalReplicaReceiptSchema,
  presence: z.literal("absent"),
  evidenceId: z.uuid(),
});
export const tartCheckoutProbeWorkspaceMiB = 256;
const tartCheckoutProbeSlots = z.union([z.literal(0), z.literal(2)]);
export const tartCheckoutVerificationResultSchema = z.strictObject({
  kind: z.literal("checkout.verified"),
  identity: tartAllocationIdentitySchema,
  challengeId: checkoutId,
  result: z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("verified"),
      evidenceId: z.uuid(),
      verifiedAtMs: z.number().int().positive().safe(),
      workspaceSlotCount: tartCheckoutProbeSlots,
      networkMode: z.enum(["trusted_nat", "isolated_vm"]),
      storage: EngineStorageBackingSchema,
      networkEvidenceId: z.uuid(),
      capturePlan: CapturePlanSchema,
      stopped: StoppedCheckoutProofSchema,
      restoredDisks: z.array(
        z.strictObject({ replicaId: checkoutId, evidenceId: z.uuid() }),
      ),
      cleanupEvidenceId: z.uuid(),
    }),
    z.strictObject({
      status: z.literal("unknown"),
      reason: z.enum([
        "tart_checkout_verification_unavailable",
        "tart_checkout_observation_unverified",
        "tart_checkout_cleanup_unverified",
      ]),
    }),
  ]),
});

export const tartRuntimeActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("power"),
      identity: tartAllocationIdentitySchema,
      target: z.string().min(1).max(256),
      action: z.enum(["wake", "forceShutdown", "forceRestart"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("inspect"),
      identity: tartAllocationIdentitySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("reconcile"),
      request: tartReconcileRequestSchema,
      checkout: tartRuntimeCheckoutSchema.optional(),
    })
    .strict(),
  z.strictObject({
    kind: z.literal("checkout.capture"),
    identity: tartAllocationIdentitySchema,
    plan: CapturePlanSchema,
    checkpointRegistration: tartCheckpointRegistrationSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("checkout.restore"),
    request: tartReconcileRequestSchema,
    checkout: tartRuntimeCheckoutSchema,
    checkpoint: NativeCheckpointRefSchema,
    previous: CheckoutOperationFenceSchema,
    next: CheckoutOperationFenceSchema,
  }),
  z.strictObject({
    kind: z.literal("checkout.release"),
    identity: tartAllocationIdentitySchema.refine(
      ({ purpose }) => purpose === "tenant",
    ),
    operationId: checkoutId,
    saveFence: CheckoutOperationFenceSchema,
    replica: tartLocalReplicaAddressSchema,
  }),
  z.strictObject({
    kind: z.literal("checkout.verify"),
    challengeId: checkoutId,
    artifactDigest,
    workspaceSlotCount: tartCheckoutProbeSlots,
    request: tartReconcileRequestSchema.refine(
      (request) =>
        request.identity.purpose === "validation" &&
        request.engineStorage?.backingId !== undefined &&
        !request.project &&
        !request.bootstrap,
    ),
  }),
  z
    .object({
      kind: z.literal("bootstrap.apply"),
      identity: tartAllocationIdentitySchema,
      request: tartGuestBootstrapRequestSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("network.project"),
      identity: tartAllocationIdentitySchema,
      request: tartProjectRequestSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("network.revoke"),
      identity: tartAllocationIdentitySchema,
      network: tartNetworkPlanSchema,
      projectDisposition: projectDispositionSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("destroy"),
      identity: tartAllocationIdentitySchema,
      projectDisposition: projectDispositionSchema.optional(),
    })
    .strict(),
]);

export function tartRuntimeActionIdentity(action: TartRuntimeAction) {
  return action.kind === "reconcile" ||
    action.kind === "checkout.restore" ||
    action.kind === "checkout.verify"
    ? action.request.identity
    : action.identity;
}

export function isTartCheckoutAction(action: TartRuntimeAction): boolean {
  return (
    action.kind === "checkout.capture" ||
    action.kind === "checkout.restore" ||
    action.kind === "checkout.release" ||
    action.kind === "checkout.verify" ||
    (action.kind === "reconcile" && action.checkout !== undefined)
  );
}

export const tartRuntimeActionRequestSchema = z
  .object({
    requestNonce: nonce,
    deadline: z.string().datetime({ offset: true }),
    controllerEpoch: z.number().int().positive(),
    expectedNativeRuntimeNamespaceId: z.uuid().optional(),
    ...installedIdentity,
    action: tartRuntimeActionSchema,
  })
  .strict()
  .refine((request) => {
    const { action } = request;
    const identity = tartRuntimeActionIdentity(action);
    if (
      isTartCheckoutAction(action) &&
      !request.expectedNativeRuntimeNamespaceId
    )
      return false;
    const fence =
      action.kind === "checkout.capture"
        ? action.plan.fence
        : action.kind === "checkout.restore"
          ? action.next
          : action.kind === "checkout.release"
            ? action.saveFence
            : undefined;
    if (
      fence &&
      (identity.purpose !== "tenant" ||
        fence.allocationId !== identity.allocationId ||
        fence.generation !== identity.generation ||
        (action.kind === "checkout.capture"
          ? fence.controlVersion > identity.controlVersion
          : fence.controlVersion !== identity.controlVersion))
    )
      return false;
    return (
      identity.installationId === request.installationId &&
      identity.runtimeIdentityId === request.runtimeIdentityId &&
      (request.action.kind !== "bootstrap.apply" ||
        sameActionIdentity(identity, request.action.request.identity))
    );
  }, "Tart action identity does not match the configured runtime");

export const tartRuntimeFactsRequestSchema = z
  .object({
    requestNonce: nonce,
    ...installedIdentity,
    storagePath: z.string().startsWith("/").max(1024).optional(),
  })
  .strict();

export const tartRuntimeFactsSchema = z
  .object({
    nativeRuntimeNamespaceId: z.string().uuid(),
    tartVersion: z.string().min(1).max(100),
    hostOS: z.literal("macos"),
    hostArch: z.literal("arm64"),
    hostCpuCount: z.number().int().positive().safe(),
    hostMemoryBytes: z.number().int().positive().safe(),
    storageRoot: z.string().min(1).optional(),
    storageLocation: EngineStorageBackingSchema.optional(),
    templates: z.array(tartRuntimeTemplateProofSchema),
  })
  .strict();

export const tartRuntimeActionResponseSchema = z
  .object({
    requestNonce: nonce,
    ...installedIdentity,
    result: z.union([
      tartInspectionSchema,
      tartCheckoutCaptureResultSchema,
      tartCheckoutRestoreResultSchema,
      tartCheckoutReleaseResultSchema,
      tartCheckoutVerificationResultSchema,
    ]),
  })
  .strict();

export const tartRuntimeFactsResponseSchema = z
  .object({
    requestNonce: nonce,
    ...installedIdentity,
    facts: tartRuntimeFactsSchema,
  })
  .strict();

export type TartRuntimeAction = z.infer<typeof tartRuntimeActionSchema>;
export type TartRuntimeCheckout = z.infer<typeof tartRuntimeCheckoutSchema>;
export type TartCheckpointRegistration = z.infer<
  typeof tartCheckpointRegistrationSchema
>;
export type TartCheckoutCaptureResult = z.infer<
  typeof tartCheckoutCaptureResultSchema
>;
export type TartCheckoutRestoreResult = z.infer<
  typeof tartCheckoutRestoreResultSchema
>;
export type TartCheckoutReleaseResult = z.infer<
  typeof tartCheckoutReleaseResultSchema
>;
export type TartCheckoutVerificationResult = z.infer<
  typeof tartCheckoutVerificationResultSchema
>;
export type TartRuntimeActionRequest = z.infer<
  typeof tartRuntimeActionRequestSchema
>;
export type TartRuntimeActionResponse = z.infer<
  typeof tartRuntimeActionResponseSchema
>;
export type TartRuntimeFacts = z.infer<typeof tartRuntimeFactsSchema>;
export type TartRuntimeTemplateProof = z.infer<
  typeof tartRuntimeTemplateProofSchema
>;
export type TartRuntimeFactsRequest = z.infer<
  typeof tartRuntimeFactsRequestSchema
>;
export type TartRuntimeFactsResponse = z.infer<
  typeof tartRuntimeFactsResponseSchema
>;

function sameActionIdentity(
  left: z.infer<typeof tartAllocationIdentitySchema>,
  right: z.infer<typeof tartAllocationIdentitySchema>,
): boolean {
  return (
    left.installationId === right.installationId &&
    left.runtimeIdentityId === right.runtimeIdentityId &&
    left.connectionRevisionId === right.connectionRevisionId &&
    left.allocationId === right.allocationId &&
    left.generation === right.generation &&
    left.operationId === right.operationId &&
    left.controlVersion === right.controlVersion &&
    left.purpose === right.purpose
  );
}
