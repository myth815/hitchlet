import { z } from "zod";
import { OciDigestSchema } from "./artifact-sources.js";
import type { CursorPage, Id, PageQuery } from "./common.js";

const id = z.uuid();
const bytes = z.number().int().nonnegative();
const utc = z.iso.datetime({ precision: 3 });
const slotName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^/\\\u0000-\u001f\u007f]+$/u);

export const WorkspaceTemplateSchema = z
  .object({
    templateVersionId: OciDigestSchema,
    name: z.string(),
    platforms: z.array(z.enum(["linux", "windows", "macos"])).optional(),
  })
  .strict();

const workspaceVersionRef = z.object({ slotId: id, versionId: id }).strict();
const workspaceSlotVersion = workspaceVersionRef.extend({ name: slotName });
const distinctIds = (ids: readonly string[]) =>
  new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
const distinctSlots = <Slot extends { slotId: string }>(slots: Slot[]) =>
  distinctIds(slots.map((slot) => slot.slotId));
const workspaceSlotVersions = z
  .array(workspaceSlotVersion)
  .refine(distinctSlots, {
    message: "Select each workspace slot once",
  });

/** One system disk and the exact logical Workspace attachments. */
export const CheckoutDiskSetSchema = z
  .object({ systemVersionId: id, workspaces: workspaceSlotVersions })
  .strict();
export type CheckoutDiskSet = z.output<typeof CheckoutDiskSetSchema>;

export const SavedCheckoutSelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("checkout"), checkoutId: id }).strict(),
  z
    .object({
      mode: z.literal("compose"),
      systemVersionId: id,
      workspaces: z.array(workspaceVersionRef).refine(distinctSlots, {
        message: "Select each workspace slot once",
      }),
    })
    .strict(),
]);

/** Reused by the existing preview and acquire entry points. */
export const CheckoutSelectionSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("new"),
      workspaces: z
        .array(
          z
            .object({
              name: slotName,
              templateVersionId: OciDigestSchema.optional(),
            })
            .strict(),
        )
        .refine(
          (slots) =>
            new Set(slots.map((slot) => slot.name.toLowerCase())).size ===
            slots.length,
          { message: "Name each workspace slot distinctly" },
        )
        .optional(),
    })
    .strict(),
  ...SavedCheckoutSelectionSchema.options,
]);
export type CheckoutSelection = z.output<typeof CheckoutSelectionSchema>;

/** Storage retention policy. Omission defaults to discard when no policy was set at acquire. */
export const RetentionIntentSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("discard") }).strict(),
  z
    .object({
      mode: z.literal("versions"),
      system: z.boolean(),
      workspaceSlotIds: z.array(id).refine(distinctIds, {
        message: "Select each workspace slot once",
      }),
    })
    .strict()
    .refine((intent) => intent.system || intent.workspaceSlotIds.length > 0, {
      message: "Select at least one version to retain",
    }),
  z.object({ mode: z.literal("checkout") }).strict(),
]);
export type RetentionIntent = z.output<typeof RetentionIntentSchema>;

export const RestoreExecutionModeSchema = z.enum(["off", "prefer", "require"]);
export type RestoreExecutionMode = z.output<typeof RestoreExecutionModeSchema>;

export const ExecutionRestoreFailureSchema = z.enum([
  "checkpoint_missing",
  "checkpoint_incompatible",
  "checkpoint_in_use",
  "checkpoint_unverified",
  "lease_fence_unverified",
]);
export type ExecutionRestoreFailure = z.output<
  typeof ExecutionRestoreFailureSchema
>;

const executionUnavailable = z
  .object({
    mode: z.literal("unavailable"),
    reason: ExecutionRestoreFailureSchema,
  })
  .strict();
const executionCold = z
  .object({
    mode: z.literal("cold"),
    fallbackReason: ExecutionRestoreFailureSchema.optional(),
  })
  .strict();

/** Read-only candidate decision used by preview. */
export const ExecutionRestorePlanSchema = z.discriminatedUnion("mode", [
  executionCold,
  z.object({ mode: z.literal("native") }).strict(),
  executionUnavailable,
]);
export type ExecutionRestorePlan = z.output<typeof ExecutionRestorePlanSchema>;

/** Actual outcome; only a verified restore may disclose a checkpoint ID. */
export const ExecutionRestoreOutcomeSchema = z.discriminatedUnion("mode", [
  executionCold,
  z.object({ mode: z.literal("native"), checkpointId: id }).strict(),
  executionUnavailable,
]);
export type ExecutionRestoreOutcome = z.output<
  typeof ExecutionRestoreOutcomeSchema
>;

export const ExecutionSaveOutcomeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("not_requested") }).strict(),
  z.object({ state: z.literal("retained"), checkpointId: id }).strict(),
  z
    .object({
      state: z.literal("unavailable"),
      reason: ExecutionRestoreFailureSchema,
    })
    .strict(),
]);
export type ExecutionSaveOutcome = z.output<typeof ExecutionSaveOutcomeSchema>;

const storageVersionFields = {
  versionId: id,
  parentVersionIds: z.array(id).refine(distinctIds),
  logicalBytes: bytes,
  createdAt: utc,
};

export const StorageVersionViewSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        ...storageVersionFields,
        kind: z.literal("system"),
        imageVersionId: id,
      })
      .strict(),
    z
      .object({
        ...storageVersionFields,
        kind: z.literal("workspace"),
        slotId: id,
        name: slotName,
      })
      .strict(),
  ])
  .refine(
    ({ parentVersionIds, versionId }) =>
      parentVersionIds.every(
        (parent) => parent.toLowerCase() !== versionId.toLowerCase(),
      ),
    { message: "A version cannot be its own parent" },
  );
export type StorageVersionView = z.output<typeof StorageVersionViewSchema>;

export const CheckoutViewSchema = CheckoutDiskSetSchema.extend({
  checkoutId: id,
  stopPointId: id,
  savedAt: utc,
});
export type CheckoutView = z.output<typeof CheckoutViewSchema>;

const saveReceiptFields = { operationId: id, stopPointId: id, savedAt: utc };
const savedDisk = z.object({ versionId: id, receiptId: id }).strict();
const savedWorkspace = workspaceSlotVersion.extend({ receiptId: id });
const savedWorkspaces = z.array(savedWorkspace).refine(distinctSlots, {
  message: "Provide one save receipt per workspace slot",
});

/** Committed per-slot results. Only a complete Checkout has a checkoutId. */
export const SaveReceiptSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        ...saveReceiptFields,
        kind: z.literal("versions"),
        system: savedDisk.nullable(),
        workspaces: savedWorkspaces,
      })
      .strict()
      .refine(
        (receipt) => receipt.system !== null || receipt.workspaces.length > 0,
        {
          message: "A save receipt must certify at least one disk",
        },
      ),
    z
      .object({
        ...saveReceiptFields,
        kind: z.literal("checkout"),
        checkoutId: id,
        system: savedDisk,
        workspaces: savedWorkspaces,
        execution: ExecutionSaveOutcomeSchema,
      })
      .strict(),
  ])
  .refine(
    ({ system, workspaces }) => {
      const disks = system === null ? workspaces : [system, ...workspaces];
      return (
        distinctIds(disks.map((disk) => disk.receiptId)) &&
        distinctIds(disks.map((disk) => disk.versionId))
      );
    },
    { message: "Each disk needs its own version and save receipt" },
  );
export type SaveReceipt = z.output<typeof SaveReceiptSchema>;

const operation = z.object({ id, updatedAt: utc });
const completedStorageOperation = operation
  .extend({
    kind: z.enum(["archive", "release"]),
    state: z.literal("completed"),
  })
  .strict();

export const StorageOperationViewSchema = z.union([
  operation
    .extend({
      kind: z.enum(["save", "archive", "release"]),
      state: z.enum(["pending", "running"]),
    })
    .strict(),
  operation
    .extend({
      kind: z.enum(["save", "archive", "release"]),
      state: z.enum(["partial", "unknown", "failed"]),
      reason: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u),
    })
    .strict(),
  completedStorageOperation,
  operation
    .extend({
      kind: z.literal("save"),
      state: z.literal("completed"),
      saveReceipt: SaveReceiptSchema,
    })
    .strict()
    .refine((result) => result.saveReceipt.operationId === result.id, {
      message: "A save receipt must come from the original operation",
    }),
]);
export type StorageOperationView = z.output<typeof StorageOperationViewSchema>;

/** Saving capacity belongs to Storage and outlives the compute claim. */
export const StorageUsageSchema = z
  .object({
    retainedBytes: bytes,
    reservedBytes: bytes,
    limitBytes: bytes.nullable(),
  })
  .strict();
export type StorageUsage = z.output<typeof StorageUsageSchema>;

export const StorageVersionListQuerySchema = z
  .object({
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    kind: z.enum(["system", "workspace"]).optional(),
    slotId: id.optional(),
  })
  .strict()
  .refine(({ kind, slotId }) => kind !== "system" || slotId === undefined, {
    message: "A workspace slot does not filter system versions",
  });
export type StorageVersionListQuery = z.output<
  typeof StorageVersionListQuerySchema
>;

/** Owner-scoped reads of immutable storage resources and operation decisions. */
export interface StorageClient {
  readonly versions: {
    list(
      query?: StorageVersionListQuery,
    ): Promise<CursorPage<StorageVersionView>>;
    get(versionId: Id): Promise<StorageVersionView>;
  };
  readonly checkouts: {
    list(query?: PageQuery): Promise<CursorPage<CheckoutView>>;
    get(checkoutId: Id): Promise<CheckoutView>;
  };
  readonly operations: {
    get(operationId: Id): Promise<StorageOperationView>;
  };
  usage(): Promise<StorageUsage>;
}
