import { z } from "zod";
import {
  tartProjectDiskSchema,
  boundEngineStorageSchema,
} from "./runtime-engine-workspace.js";
import { EngineStorageRevisionSchema } from "./engine-storage.js";
import { tartNetworkPlanSchema } from "./tart-network.js";
import {
  vmAllocationIdentitySchema,
  vmResourceSpecSchema,
} from "./vm-runtime-identity.js";
export { vmAllocationOwnerTuple as tartAllocationOwnerTuple } from "./vm-runtime-identity.js";

const id = z.string().min(1).max(200);
const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{20,44}={0,2}$/);
const publicKey = z
  .string()
  .min(32)
  .max(16_384)
  .regex(
    /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/]+={0,2}(?: .*)?$/,
  );
const nonce = z
  .string()
  .min(16)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);

/** Allocation ownership identity; operation/control version are fences, not owner keys. */
export const tartAllocationIdentitySchema = vmAllocationIdentitySchema;

/** Only the operation payload may contain an ephemeral enrollment credential. */
export const tartProjectTargetSchema = z
  .object({
    origin: z.url().refine((value) => {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && value === url.origin;
    }),
    hostname: z.string().regex(/^h-[a-f0-9]{32}$/),
  })
  .strict();
export const tartProjectRequestSchema = tartProjectTargetSchema
  .extend({
    setupKey: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
  })
  .strict();
export const tartProjectProofSchema = z
  .object({
    address: z.ipv4(),
    publicKey: z.string().min(8).max(128),
    fqdn: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9.-]+$/),
  })
  .strict();
export const tartProjectReceiptSchema = tartProjectTargetSchema
  .extend({ proof: tartProjectProofSchema })
  .strict();
export type TartProjectRequest = z.infer<typeof tartProjectRequestSchema>;
export type TartProjectProof = z.infer<typeof tartProjectProofSchema>;
export type TartProjectReceipt = z.infer<typeof tartProjectReceiptSchema>;

/** A preinstalled local Tart template. configSha256 covers config.json only, not VM disks. */
export const tartLocalTemplateRefSchema = z
  .object({
    source: z.literal("local"),
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    guestOS: z.enum(["darwin", "linux"]),
    guestArch: z.literal("arm64"),
    configSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const tartResourceSpecSchema = vmResourceSpecSchema;

/** Guest account names accepted by Tart bootstrap requests and receipts. */
export const tartGuestAccountSchema = z
  .string()
  .regex(/^[a-z_][a-z0-9_-]{0,31}$/);

/** Contains client public material only. No private key, password, or passphrase is accepted. */
export const tartGuestBootstrapRequestSchema = z
  .object({
    identity: tartAllocationIdentitySchema,
    nonce,
    account: tartGuestAccountSchema,
    clientPublicKey: publicKey,
    clientPublicKeyFingerprint: fingerprint,
    projectVolumeId: z.uuid().optional(),
    networkEvidence: z
      .object({
        reference: id,
        revisionId: id,
        expiresAt: z.string().datetime({ offset: true }),
      })
      .strict(),
  })
  .strict();

export const tartGuestBootstrapReceiptSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("applied"),
      identity: tartAllocationIdentitySchema,
      nonce,
      account: tartGuestAccountSchema,
      clientPublicKeyFingerprint: fingerprint,
      hostPublicKey: publicKey,
      hostKeyFingerprint: fingerprint,
      projectVolumeId: z.uuid().optional(),
      networkEvidenceReference: id,
      networkEvidenceExpiresAt: z.string().datetime({ offset: true }),
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      status: z.literal("unknown"),
      identity: tartAllocationIdentitySchema,
      nonce,
      reason: z.string().min(1).max(200),
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
]);

export const tartProjectBindingSchema = z
  .object({ disk: tartProjectDiskSchema, storage: boundEngineStorageSchema })
  .strict();
export type TartProjectBinding = z.infer<typeof tartProjectBindingSchema>;

export const tartReconcileRequestSchema = z
  .object({
    identity: tartAllocationIdentitySchema,
    engineStorage: EngineStorageRevisionSchema.extend({
      requiredMiB: z.number().int().nonnegative().safe(),
    }).optional(),
    project: tartProjectBindingSchema.optional(),
    template: tartLocalTemplateRefSchema,
    resources: tartResourceSpecSchema,
    // The current guest agent cannot carry a separate isolated endpoint.
    // Reject an executable request even when its native policy compiles.
    network: tartNetworkPlanSchema.refine(
      (network) =>
        network.mode !== "isolated_vm" || network.tartProject === undefined,
      "Tart isolated project transport is unavailable",
    ),
    bootstrap: tartGuestBootstrapRequestSchema.optional(),
  })
  .strict()
  .refine(
    (request) =>
      !request.bootstrap ||
      sameImmutableTartAllocation(request.identity, request.bootstrap.identity),
    "bootstrap identity must match reconcile allocation",
  );

const tartInspectionIdentity = tartAllocationIdentitySchema;
const tartNetworkVMIdentity = z
  .object({
    vmName: z.string().min(1).max(200),
    device: z.string().min(1).max(64),
    inode: z.string().min(1).max(64),
    macAddress: z.string().regex(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i),
  })
  .strict();
const tartNetworkPolicyReadback = z
  .object({
    allow: z.array(z.string().max(4096)).max(4096),
    block: z.array(z.string().max(4096)).max(4096),
    ruleCount: z.number().int().min(0).max(8192),
  })
  .strict();
const tartNetworkProcessIdentity = z
  .object({
    pid: z.number().int().positive().safe(),
    startedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export const tartNetworkObservationSchema = z.discriminatedUnion("status", [
  z
    .object({
      backend: z.literal("nat"),
      status: z.literal("not_enforced"),
      identity: tartAllocationIdentitySchema,
      revisionId: id,
      contractHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      vm: tartNetworkVMIdentity,
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      backend: z.literal("softnet"),
      status: z.literal("policy_match"),
      identity: tartAllocationIdentitySchema,
      revisionId: id,
      contractHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      policyHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      vm: tartNetworkVMIdentity,
      process: tartNetworkProcessIdentity,
      control: z
        .object({
          transport: z.literal("unix_stream_fd"),
          connected: z.literal(true),
        })
        .strict(),
      readback: tartNetworkPolicyReadback,
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      backend: z.literal("softnet"),
      status: z.literal("unknown"),
      identity: tartAllocationIdentitySchema,
      revisionId: id.optional(),
      contractHash: z
        .string()
        .regex(/^sha256:[a-f0-9]{64}$/)
        .optional(),
      reason: z.string().min(1).max(200),
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
]);
export const tartNetworkCleanupReceiptSchema = z.discriminatedUnion("status", [
  z
    .object({
      backend: z.literal("softnet"),
      status: z.literal("removed"),
      identity: tartAllocationIdentitySchema,
      revisionId: id,
      contractHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      policyHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      vm: tartNetworkVMIdentity,
      process: tartNetworkProcessIdentity,
      processExitObserved: z.literal(true),
      readback: tartNetworkPolicyReadback,
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      backend: z.literal("softnet"),
      status: z.literal("process_exited"),
      identity: tartAllocationIdentitySchema,
      revisionId: id,
      contractHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      vm: tartNetworkVMIdentity,
      process: tartNetworkProcessIdentity,
      processExitObserved: z.literal(true),
      vmStopped: z.literal(true),
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      backend: z.literal("softnet"),
      status: z.literal("not_started"),
      identity: tartAllocationIdentitySchema,
      revisionId: id,
      contractHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      vmName: z.string().min(1).max(200),
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      backend: z.literal("softnet"),
      status: z.literal("unknown"),
      identity: tartAllocationIdentitySchema,
      revisionId: id.optional(),
      contractHash: z
        .string()
        .regex(/^sha256:[a-f0-9]{64}$/)
        .optional(),
      vmName: z.string().min(1).max(200).optional(),
      reason: z.string().min(1).max(200),
      observedAt: z.string().datetime({ offset: true }),
    })
    .strict(),
]);

export const tartInspectionSchema = z.discriminatedUnion("presence", [
  z
    .object({
      presence: z.literal("present"),
      identity: tartInspectionIdentity,
      vmName: z.string().min(1),
      state: z.enum(["running", "stopped", "suspended"]),
      resources: tartResourceSpecSchema,
      projectEndpoint: tartProjectReceiptSchema.optional(),
      bootstrapStatus: z.enum([
        "not_requested",
        "pending",
        "applied",
        "unknown",
      ]),
      network: tartNetworkObservationSchema,
      networkCleanupReceipt: tartNetworkCleanupReceiptSchema.optional(),
      ipAddress: z
        .string()
        .regex(/^(?:\d{1,3}\.){3}\d{1,3}$/)
        .optional(),
      bootstrapReceipt: tartGuestBootstrapReceiptSchema.optional(),
      bootstrapEvidenceExpiresAt: z
        .string()
        .datetime({ offset: true })
        .optional(),
    })
    .strict(),
  z
    .object({
      presence: z.literal("absent"),
      identity: tartInspectionIdentity,
      inventoryCompleteness: z.literal("complete"),
      networkCleanupReceipt: tartNetworkCleanupReceiptSchema.optional(),
    })
    .strict(),
  z
    .object({
      presence: z.literal("unknown"),
      identity: tartInspectionIdentity,
      reason: z.string().min(1).max(200),
      networkCleanupReceipt: tartNetworkCleanupReceiptSchema.optional(),
    })
    .strict(),
]);

export type TartAllocationIdentity = z.infer<
  typeof tartAllocationIdentitySchema
>;
export type TartLocalTemplateRef = z.infer<typeof tartLocalTemplateRefSchema>;
export type TartResourceSpec = z.infer<typeof tartResourceSpecSchema>;
export type TartGuestBootstrapRequest = z.infer<
  typeof tartGuestBootstrapRequestSchema
>;
export type TartGuestBootstrapReceipt = z.infer<
  typeof tartGuestBootstrapReceiptSchema
>;
export type TartReconcileRequest = z.infer<typeof tartReconcileRequestSchema>;
export type TartNetworkObservation = z.infer<
  typeof tartNetworkObservationSchema
>;
export type TartNetworkCleanupReceipt = z.infer<
  typeof tartNetworkCleanupReceiptSchema
>;
export type TartInspection = z.infer<typeof tartInspectionSchema>;

function sameImmutableTartAllocation(
  left: TartAllocationIdentity,
  right: TartAllocationIdentity,
): boolean {
  return (
    left.installationId === right.installationId &&
    left.runtimeIdentityId === right.runtimeIdentityId &&
    left.connectionRevisionId === right.connectionRevisionId &&
    left.allocationId === right.allocationId &&
    left.generation === right.generation &&
    left.purpose === right.purpose
  );
}
