import { z } from "zod";
import { OciDigestSchema } from "./artifact-sources.js";
import {
  ManagedNetworkReferenceSchema,
  ProjectServicesSchema,
} from "./managed-network.js";
import { AcceleratorRequirementSchema } from "./schemas.js";

const id = z.uuid();
const version = z.number().int().positive();
const count = z.number().int().nonnegative();
const resourceId = z.string().min(1).max(512);

const networkCapability = {
  isolation: z.enum(["trusted", "isolated"]),
  enforcePolicy: z.boolean(),
};

/** Business network authorization at acceptance. The adapter derives native attachment. */
export const FrozenNetworkIntentSchema = z
  .object({
    ...networkCapability,
    networkProfileId: id,
    networkProfileRevisionId: id,
    managedNetwork: ManagedNetworkReferenceSchema.optional(),
    projectServices: ProjectServicesSchema.optional(),
  })
  .strict()
  .refine(
    (intent) =>
      intent.projectServices === undefined ||
      intent.managedNetwork !== undefined,
    {
      message: "Project services require managed network membership",
    },
  );
export type FrozenNetworkIntent = z.output<typeof FrozenNetworkIntentSchema>;

const checkpointSupport = z.enum(["none", "same_instance", "same_host"]);

/** Evidence for one combination on a specific registered runtime and revision. */
export const VerifiedProviderCapabilitySchema = z
  .object({
    capabilityId: id,
    evidenceId: id,
    verifiedAtMs: version,
    kind: z.enum(["container", "vm"]),
    architecture: z.enum(["amd64", "arm64"]),
    guestOs: z.enum(["linux", "windows", "macos"]),
    accelerators: z.array(AcceleratorRequirementSchema),
    network: z
      .object({ ...networkCapability, managedProject: z.boolean() })
      .strict(),
    storage: z
      .object({ workspaceSlotCount: count, saveAtStopPoint: z.boolean() })
      .strict(),
    executionCheckpoint: checkpointSupport,
  })
  .strict()
  .refine(
    (capability) =>
      capability.executionCheckpoint === "none" ||
      capability.storage.saveAtStopPoint,
    {
      message: "Execution checkpoints require same-stop-point disk capture",
    },
  );
export type VerifiedProviderCapability = z.output<
  typeof VerifiedProviderCapabilitySchema
>;

/** Register only adapters bound to observable identities. An empty capability list admits no work. */
export const ProviderRegistrationSchema = z
  .object({
    registrationId: id,
    engineId: id,
    runtimeIdentityId: resourceId,
    connectionRevisionId: resourceId,
    identityAuthorityId: id,
    capabilities: z
      .array(VerifiedProviderCapabilitySchema)
      .refine(
        (rows) =>
          new Set(rows.map((row) => row.capabilityId)).size === rows.length,
        { message: "Register each verified combination once" },
      ),
  })
  .strict();
export type ProviderRegistration = z.output<typeof ProviderRegistrationSchema>;

/** Durable owner and exact control generation used for each return or restore effect. */
export const CheckoutOperationFenceSchema = z
  .object({
    operationId: id,
    ticketId: id,
    leaseId: id,
    allocationId: id,
    generation: version,
    controlVersion: version,
  })
  .strict();
export type CheckoutOperationFence = z.output<
  typeof CheckoutOperationFenceSchema
>;

/** Adapter-only execution reference couples the original identity and immutable disk group. */
export const NativeCheckpointRefSchema = z
  .object({
    checkpointId: id,
    checkoutId: id,
    stopPointId: id,
    registrationId: id,
    capabilityId: id,
    identityAuthorityId: id,
    nativeIdentityId: resourceId,
    compatibilityId: id,
    scope: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("same_instance") }).strict(),
      z.object({ kind: z.literal("same_host"), hostId: id }).strict(),
    ]),
  })
  .strict();
export type NativeCheckpointRef = z.output<typeof NativeCheckpointRefSchema>;

/** A new writable branch can open only after the original authority is fenced. */
export const ExecutionRestoreFenceProofSchema = z
  .object({
    checkpoint: NativeCheckpointRefSchema,
    previous: CheckoutOperationFenceSchema,
    next: CheckoutOperationFenceSchema,
    previousAccessRevoked: z.literal(true),
    writesFenced: z.literal(true),
    writableBranchId: id,
    evidenceId: id,
  })
  .strict()
  .refine(
    ({ previous, next }) =>
      previous.ticketId !== next.ticketId && previous.leaseId !== next.leaseId,
    {
      message: "A restored execution must have a new Ticket and Lease",
    },
  );
export type ExecutionRestoreFenceProof = z.output<
  typeof ExecutionRestoreFenceProofSchema
>;

/** A disk receipt describes an observed protected generation at a single stop point. */
export const CapturedDiskReceiptSchema = z
  .object({
    slot: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("system") }).strict(),
      z.object({ kind: z.literal("workspace"), slotId: id }).strict(),
    ]),
    parentVersionId: id,
    stopPointId: id,
    replicaId: id,
    logicalBytes: count,
    evidenceId: id,
  })
  .strict();
export type CapturedDiskReceipt = z.output<typeof CapturedDiskReceiptSchema>;

/** Runtime proof for Storage to compare with the requested exact slot set before publishing. */
export const StoppedCheckoutProofSchema = z
  .object({
    fence: CheckoutOperationFenceSchema,
    stopPointId: id,
    disks: z.array(CapturedDiskReceiptSchema).min(1),
    nativeCheckpoint: NativeCheckpointRefSchema.optional(),
  })
  .strict()
  .refine(
    (proof) => {
      const slots = new Set(
        proof.disks.map(({ slot }) =>
          slot.kind === "system" ? "system" : slot.slotId.toLowerCase(),
        ),
      );
      return (
        slots.size === proof.disks.length &&
        proof.disks.every((disk) => disk.stopPointId === proof.stopPointId) &&
        (proof.nativeCheckpoint === undefined ||
          (slots.has("system") &&
            proof.nativeCheckpoint.stopPointId === proof.stopPointId))
      );
    },
    { message: "Capture each selected slot once at the same stop point" },
  );
export type StoppedCheckoutProof = z.output<typeof StoppedCheckoutProofSchema>;

export const RegistrySourceRoleSchema = z.enum([
  "artifact",
  "delta",
  "snapshot",
]);
export type RegistrySourceRole = z.output<typeof RegistrySourceRoleSchema>;

export const RegistryObjectRefSchema = z
  .object({
    source: RegistrySourceRoleSchema,
    digest: OciDigestSchema,
    sizeBytes: count,
  })
  .strict();
export type RegistryObjectRef = z.output<typeof RegistryObjectRefSchema>;

/** Complete roots, ancestors and blobs verified by the receiving location before replica registration. */
export const RegistryClosureProofSchema = z
  .object({
    operationId: id,
    replicaId: id,
    root: RegistryObjectRefSchema,
    objects: z.array(RegistryObjectRefSchema).min(1),
    verifiedAtMs: version,
  })
  .strict()
  .refine(
    ({ root, objects }) => {
      const keys = new Set(
        objects.map(({ source, digest }) => `${source}:${digest}`),
      );
      return (
        keys.size === objects.length &&
        objects.some(
          (entry) =>
            entry.source === root.source &&
            entry.digest === root.digest &&
            entry.sizeBytes === root.sizeBytes,
        )
      );
    },
    {
      message:
        "Closure objects must include the exact root and occur once per source",
    },
  );
export type RegistryClosureProof = z.output<typeof RegistryClosureProofSchema>;
