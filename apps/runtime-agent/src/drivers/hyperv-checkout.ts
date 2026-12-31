import { z } from "zod";
import {
  hyperVStoragePathSchema,
  hyperVVhdxChainSchema,
  hyperVWorkspaceIdentitySchema,
  CheckoutOperationFenceSchema,
  type CapturedDiskReceipt,
  type CapturePlan,
  type CheckoutOperationFence,
  type VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import { EngineStorageBackingSchema } from "@hitchlet/contracts/admin";

// Runtime-local materialization facts. Storage owns versions, checkout IDs,
// references and publication. An ordered chain here describes base to head.
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const guid = z.uuid().transform((value) => value.toLowerCase());
const diskPath = hyperVStoragePathSchema.refine((path) =>
  /\.(?:a?vhdx)$/i.test(path),
);
export {
  hyperVCheckoutSchema,
  hyperVStorageAcceptanceSchema,
  type HyperVCheckout,
} from "@hitchlet/contracts/internal";

export const hyperVRetentionSchema = z
  .object({
    operationId: guid,
    staging: EngineStorageBackingSchema,
    slotIds: z.array(guid).min(1).max(64),
    retainExecution: z.boolean(),
    captureFence: CheckoutOperationFenceSchema.optional(),
    captureReplicas: z
      .array(z.object({ slotId: guid, replicaId: guid }).strict())
      .min(1)
      .max(64)
      .optional(),
    captureHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    // An authenticated guest-side flush belonging to this exact return, not
    // a tenant assertion or a substitute for observing the native stop point.
    guestFlushOperationId: guid.optional(),
  })
  .strict()
  .superRefine(
    (
      {
        operationId,
        slotIds,
        guestFlushOperationId,
        captureFence,
        captureReplicas,
      },
      ctx,
    ) => {
      if (
        new Set(slotIds).size !== slotIds.length ||
        (captureFence && captureFence.operationId !== operationId) ||
        (captureReplicas &&
          (new Set(captureReplicas.map(({ replicaId }) => replicaId)).size !==
            slotIds.length ||
            new Set(captureReplicas.map(({ slotId }) => slotId)).size !==
              slotIds.length ||
            captureReplicas.length !== slotIds.length ||
            captureReplicas.some(({ slotId }) => !slotIds.includes(slotId)))) ||
        (guestFlushOperationId && guestFlushOperationId !== operationId)
      )
        ctx.addIssue({
          code: "custom",
          message: "Invalid checkout retention selection or flush",
        });
    },
  )
  .transform((request) => ({
    ...request,
    slotIds: [...request.slotIds].sort(),
    ...(request.captureReplicas && {
      captureReplicas: [...request.captureReplicas].sort((a, b) =>
        a.slotId.localeCompare(b.slotId),
      ),
    }),
  }));
export type HyperVRetention = z.infer<typeof hyperVRetentionSchema>;

const diskReceipt = z
  .object({
    slotId: guid,
    path: diskPath,
    digest,
    sizeBytes: z.number().int().positive().safe(),
    logicalBytes: z.number().int().positive().safe(),
    dataWriteGuid: guid,
    parentDigest: digest,
    parentDataWriteGuid: guid,
    parentLayers: hyperVVhdxChainSchema,
    workspace: hyperVWorkspaceIdentitySchema.optional(),
  })
  .strict();
const nativeFile = z
  .object({
    path: hyperVStoragePathSchema,
    digest,
    sizeBytes: z.number().int().nonnegative().safe(),
  })
  .strict();
export const hyperVStagedCheckoutSchema = z
  .object({
    operationId: guid,
    stopPointId: guid,
    vmId: guid,
    disks: z.array(diskReceipt).min(1).max(64),
    execution: z.discriminatedUnion("state", [
      z
        .object({ state: z.literal("off"), reason: z.string().optional() })
        .strict(),
      z
        .object({
          state: z.literal("saved"),
          compatibility: digest,
          dependencies: z.array(nativeFile).min(2),
        })
        .strict(),
    ]),
  })
  .strict();
export type HyperVStagedCheckout = z.infer<typeof hyperVStagedCheckoutSchema>;

/** The local Storage receiver verifies the digest and closure before supplying
 * the receipt for its preallocated replica. Storage publication is separate. */
export type HyperVCheckoutReceiver = (
  input: Readonly<{
    fence: CheckoutOperationFence;
    stopPointId: string;
    target: CapturePlan["targets"][number];
    file: HyperVStagedCheckout["disks"][number];
  }>,
) => Promise<CapturedDiskReceipt>;

export function checkoutFenceMatches(
  fence: CheckoutOperationFence,
  identity: VmAllocationIdentity,
) {
  return (
    fence.allocationId === identity.allocationId &&
    fence.generation === identity.generation &&
    fence.controlVersion === identity.controlVersion
  );
}

export const hyperVRestorePolicySchema = z.enum(["off", "prefer", "require"]);
