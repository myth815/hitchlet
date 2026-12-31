import { win32 } from "node:path";
import { z } from "zod";
import {
  hyperVStoragePathSchema,
  type CapturedDiskReceipt,
  type CheckoutOperationFence,
  type NativeCheckpointRef,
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
const diskLayer = z
  .object({ path: diskPath, digest, dataWriteGuid: guid })
  .strict();
const layers = z
  .array(diskLayer)
  .min(1)
  .superRefine((chain, ctx) => {
    const paths = chain.map(({ path }) => win32.normalize(path).toLowerCase());
    if (new Set(paths).size !== paths.length)
      ctx.addIssue({
        code: "custom",
        message: "Repeated VHDX in parent chain",
      });
  });
const slot = z.object({ slotId: guid, layers }).strict();
export const hyperVCheckoutSchema = z
  .object({
    system: slot.extend({ source: z.enum(["template", "version"]) }),
    workspaces: z
      .array(
        slot.extend({
          name: z.string().trim().min(1).max(160),
          source: z.enum(["template", "version"]),
          diskId: guid,
          partitionId: guid,
        }),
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

export const hyperVRetentionSchema = z
  .object({
    operationId: guid,
    staging: EngineStorageBackingSchema,
    slotIds: z.array(guid).min(1).max(64),
    retainExecution: z.boolean(),
    captureHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    // An authenticated guest-side flush belonging to this exact return, not
    // a tenant assertion or a substitute for observing the native stop point.
    guestFlushOperationId: guid.optional(),
  })
  .strict()
  .superRefine(({ operationId, slotIds, guestFlushOperationId }, ctx) => {
    if (
      new Set(slotIds).size !== slotIds.length ||
      (guestFlushOperationId && guestFlushOperationId !== operationId)
    )
      ctx.addIssue({
        code: "custom",
        message: "Invalid checkout retention selection or flush",
      });
  })
  .transform((request) => ({
    ...request,
    slotIds: [...request.slotIds].sort(),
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

type CaptureTarget = Pick<
  CapturedDiskReceipt,
  "slot" | "parentVersionId" | "replicaId"
>;
export type HyperVStoppedCapture = Readonly<{
  fence: CheckoutOperationFence;
  targets: readonly CaptureTarget[];
  retainExecution: boolean;
  checkpoint?: Omit<
    NativeCheckpointRef,
    "stopPointId" | "nativeIdentityId" | "compatibilityId"
  >;
}>;

/** The local Storage receiver verifies the digest and closure before supplying
 * the receipt for its preallocated replica. Storage publication is separate. */
export type HyperVCheckoutReceiver = (
  input: Readonly<{
    fence: CheckoutOperationFence;
    stopPointId: string;
    target: CaptureTarget;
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

// Storage's durable acceptance is matched with the native operation and each
// layer. This value is internal to the trusted provider/storage composition.
export const hyperVStorageAcceptanceSchema = z
  .object({
    operationId: guid,
    stopPointId: guid,
    disks: z
      .array(diskReceipt.pick({ slotId: true, digest: true, sizeBytes: true }))
      .min(1)
      .max(64),
  })
  .strict();

export const hyperVRestorePolicySchema = z.enum(["off", "prefer", "require"]);
