import { z } from "zod";
import { OciDigestSchema } from "./artifact-sources.js";
import type { CursorPage, Id, PageQuery } from "./common.js";

const id = z.uuid();
const bytes = z.number().int().nonnegative();
const utc = z.iso.datetime({ precision: 3 });
const pageQuery = {
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.number().int().min(1).max(200).optional(),
};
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

/** A Checkout's logical disk address, independent of the runtime mount location. */
export const StorageDiskSlotSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("system") }).strict(),
  z.object({ kind: z.literal("workspace"), slotId: id }).strict(),
]);
export type StorageDiskSlot = z.output<typeof StorageDiskSlotSchema>;

export const StorageResourceRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("version"), versionId: id }).strict(),
  z.object({ kind: z.literal("checkout"), checkoutId: id }).strict(),
]);
export type StorageResourceRef = z.output<typeof StorageResourceRefSchema>;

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

const archiveStatus = z
  .object({
    available: z.boolean(),
    operation: z
      .object({
        id,
        state: z.enum([
          "pending",
          "running",
          "completed",
          "partial",
          "failed",
          "unknown",
        ]),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type StorageArchiveStatus = z.output<typeof archiveStatus>;

const storageVersionFields = {
  archive: archiveStatus.optional(),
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
  archive: archiveStatus.optional(),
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
/** The original save operation can exist before its receipt is committed. */
export const StorageSaveReceiptSchema = SaveReceiptSchema.nullable();

const operation = z.object({
  id,
  updatedAt: utc,
  resource: StorageResourceRefSchema.optional(),
  archiveAvailable: z.boolean().optional(),
});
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
    ...pageQuery,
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

/** Each reference independently retains its immutable resource for the owner. */
export const StorageReferenceViewSchema = z
  .object({
    referenceId: id,
    resource: StorageResourceRefSchema,
    createdAt: utc,
  })
  .strict();
export type StorageReferenceView = z.output<typeof StorageReferenceViewSchema>;

export const StorageReferenceListQuerySchema = z
  .object({ ...pageQuery, resource: StorageResourceRefSchema.optional() })
  .strict();
export type StorageReferenceListQuery = z.output<
  typeof StorageReferenceListQuerySchema
>;

const logicalName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\u0000-\u001f\u007f]+$/u)
  .refine((name) => name !== "." && name !== ".." && !/^[a-z]:/iu.test(name));
const logicalPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      path.split("/").every((name) => logicalName.safeParse(name).success),
    "Expected a relative path inside the saved disk",
  );

/** A single standard byte range, resolved against the selected immutable representation. */
export const StorageByteRangeSchema = z.union([
  z
    .object({ start: bytes, endInclusive: bytes.optional() })
    .strict()
    .refine(
      ({ start, endInclusive }) =>
        endInclusive === undefined || endInclusive >= start,
      { message: "The byte range end must follow its start" },
    ),
  z.object({ suffixLength: z.number().int().positive() }).strict(),
]);
export type StorageByteRange = z.output<typeof StorageByteRangeSchema>;

const readTarget = {
  resource: StorageResourceRefSchema,
  slot: StorageDiskSlotSchema.optional(),
};
export const StorageReadRequestSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        ...readTarget,
        kind: z.literal("directory"),
        path: logicalPath.optional(),
        ...pageQuery,
      })
      .strict(),
    z
      .object({
        ...readTarget,
        kind: z.literal("file"),
        path: logicalPath,
        range: StorageByteRangeSchema.optional(),
      })
      .strict(),
  ])
  .refine(
    ({ resource, slot }) =>
      (resource.kind === "checkout") === (slot !== undefined),
    {
      path: ["slot"],
      message: "Select one logical disk when reading a Checkout",
    },
  );
export type StorageReadRequest = z.output<typeof StorageReadRequestSchema>;

export const StorageDirectoryReadSchema = z
  .object({
    kind: z.literal("directory"),
    items: z.array(
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("directory"), name: logicalName }).strict(),
        z
          .object({
            kind: z.literal("file"),
            name: logicalName,
            sizeBytes: bytes,
          })
          .strict(),
      ]),
    ),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type StorageDirectoryRead = z.output<typeof StorageDirectoryReadSchema>;

const contentRange = z
  .object({
    start: bytes,
    endInclusive: bytes,
    totalBytes: z.number().int().positive(),
  })
  .strict()
  .refine(
    ({ start, endInclusive, totalBytes }) =>
      start <= endInclusive && endInclusive < totalBytes,
  );

/** Meaning of a portable TAR export, independent of its storage/provider implementation. */
export const StorageExportRepresentationSchema = z.enum([
  "filesystem",
  "native-closure",
  "raw-disks",
]);
export type StorageExportRepresentation = z.output<
  typeof StorageExportRepresentationSchema
>;

/** SDK metadata parsed from the streaming response headers. */
export const StorageStreamMetadataSchema = z
  .object({
    fileName: logicalName,
    contentType: z.enum(["application/octet-stream", "application/x-tar"]),
    representation: StorageExportRepresentationSchema.optional(),
    acceptRanges: z.boolean(),
    contentLength: bytes.optional(),
    contentRange: contentRange.optional(),
  })
  .strict()
  .refine(
    ({ contentType, representation }) =>
      (contentType === "application/x-tar") === (representation !== undefined),
    {
      message:
        "Every archive response must identify its portable representation",
    },
  )
  .refine(
    ({ acceptRanges, contentLength, contentRange }) => {
      if (contentRange === undefined)
        return !acceptRanges || contentLength !== undefined;
      return (
        acceptRanges &&
        contentLength === contentRange.endInclusive - contentRange.start + 1
      );
    },
    { message: "The stream headers must describe the returned bytes" },
  );
export type StorageStreamMetadata = z.output<
  typeof StorageStreamMetadataSchema
>;

export interface StorageContentStream {
  readonly metadata: StorageStreamMetadata;
  readonly body: ReadableStream<Uint8Array>;
}
export type StorageReadResult =
  | StorageDirectoryRead
  | (StorageContentStream & { readonly kind: "file" });

export const StorageExportOptionsSchema = z
  .object({ range: StorageByteRangeSchema.optional() })
  .strict();
export type StorageExportOptions = z.output<typeof StorageExportOptionsSchema>;

export interface StorageWriteOptions {
  /** Reuse the original key and target for a transport replay. */
  readonly idempotencyKey?: string;
}

/** Owner-scoped operations on the same immutable Storage resources. */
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
    saveReceipt(operationId: Id): Promise<SaveReceipt | null>;
    retry(
      operationId: Id,
      options?: StorageWriteOptions,
    ): Promise<StorageOperationView>;
  };
  readonly references: {
    list(
      query?: StorageReferenceListQuery,
    ): Promise<CursorPage<StorageReferenceView>>;
    release(
      referenceId: Id,
      options?: StorageWriteOptions,
    ): Promise<StorageOperationView & { kind: "release" }>;
  };
  read(request: StorageReadRequest): Promise<StorageReadResult>;
  export(
    resource: StorageResourceRef,
    options?: StorageExportOptions,
  ): Promise<StorageContentStream>;
  derive(
    resource: StorageResourceRef,
    options?: StorageWriteOptions,
  ): Promise<StorageReferenceView>;
  archive(
    resource: StorageResourceRef,
    options?: StorageWriteOptions,
  ): Promise<StorageOperationView & { kind: "archive" }>;
  usage(): Promise<StorageUsage>;
}
