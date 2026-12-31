import { randomUUID } from "node:crypto";
import {
  CheckoutDiskSetSchema,
  CheckoutSelectionSchema,
  CheckoutViewSchema,
  StorageVersionViewSchema,
  StorageReferenceViewSchema,
  StorageResourceRefSchema,
  StorageOperationViewSchema,
  SaveReceiptSchema,
  StorageReadRequestSchema,
  type CheckoutDiskSet,
  type CheckoutSelection,
  type CheckoutView,
  type CursorPage,
  type PageQuery,
  type RetentionIntent,
  type SaveReceipt,
  type StorageVersionView,
  type StorageVersionListQuery,
  type StorageReferenceView,
  type StorageReferenceListQuery,
  type StorageResourceRef,
  type StorageOperationView,
  type StorageUsage,
  type StorageReadRequest,
  type StorageReadResult,
  type StorageContentStream,
  type StorageExportOptions,
  type RestoreExecutionMode,
} from "@hitchlet/contracts";
import {
  CapturePlanSchema,
  RegistryClosureProofSchema,
  type CapturePlan,
  type CheckoutOperationFence,
  type StoppedCheckoutProof,
  type RegistryClosureProof,
  type RegistryObjectRef,
  matchesCapturePlan,
  StoppedCheckoutProofSchema,
  RegistryObjectRefSchema,
} from "@hitchlet/contracts/internal";
import {
  CheckoutStorageError,
  planStorageCapture,
  publishStorageCapture,
  type StoredDiskVersion,
  type LocalCapturedReplica,
  type NativeCaptureLocation,
  type SystemPlatform,
  type StorageReleaseAuthority,
  type StorageReclaimGrant,
  type StorageReclaimOutcome,
} from "@hitchlet/resources/checkout-storage";
import {
  readEnvironmentDisks,
  type EnvironmentDisks,
} from "@hitchlet/scheduling";
import type { Storage } from "./index.js";
import {
  readPreparedDockerSystemLineage,
  readVerifiedDockerSystemLineage,
} from "./checkout-system-lineage.js";
import { vmArchiveLineageMatches } from "./checkout-storage-vm-archive-lineage.js";
import {
  reconcileRegistryReclaim,
  confirmedRegistryReclaim,
  type RegistryReclaimPort,
} from "./checkout-storage-registry-reclaim.js";
export type {
  RegistryReclaimPort,
  RegistryReclaimGrant,
  RegistryReclaimProof,
} from "./checkout-storage-registry-reclaim.js";
import {
  reconcileLocalEviction,
  type StorageLocalEvictionPort,
} from "./checkout-storage-local-eviction.js";
export type {
  StorageLocalEvictionPort,
  LocalEvictionAlternate,
  LocalEvictionQualification,
} from "./checkout-storage-local-eviction.js";
import type { Statement, SqlValue } from "./protocol.js";

const now = () => new Date().toISOString();
const json = (v: unknown): string =>
  JSON.stringify(v, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
const parse = (v: string): unknown => JSON.parse(v);
function stmt(
  sql: string,
  params: readonly SqlValue[],
  expectChanges = 1,
): Statement {
  return { kind: "run", sql, params, expectChanges };
}
const live = `WITH RECURSIVE live(id) AS (
  SELECT resource_id FROM checkout_storage_references WHERE owner_id=? AND released_at IS NULL AND kind='version'
  UNION SELECT d.version_id FROM checkout_storage_checkout_disks d JOIN checkout_storage_references r
      ON r.owner_id=d.owner_id AND r.kind='checkout' AND r.resource_id=d.checkout_id AND r.released_at IS NULL WHERE d.owner_id=?
  UNION SELECT version_id FROM checkout_storage_pins WHERE owner_id=?
  UNION SELECT d.version_id FROM checkout_storage_checkout_disks d JOIN checkout_storage_checkpoints n
    ON n.owner_id=d.owner_id AND n.checkout_id=d.checkout_id WHERE d.owner_id=? AND NOT EXISTS(
      SELECT 1 FROM checkout_storage_retired_checkpoints r WHERE r.owner_id=n.owner_id AND r.checkpoint_id=n.id)
  UNION SELECT d.version_id FROM checkout_storage_checkout_disks d JOIN checkout_storage_checkpoint_claims c
    ON c.owner_id=d.owner_id AND c.checkout_id=d.checkout_id WHERE d.owner_id=?
  UNION SELECT p.parent_id FROM checkout_storage_parents p JOIN live l ON l.id=p.child_id WHERE p.owner_id=?
)`;
const liveArgs = (owner: string) => [owner, owner, owner, owner, owner, owner];
const noContentReadPin = ` NOT EXISTS(WITH RECURSIVE children(id) AS (SELECT v.id UNION SELECT p.child_id FROM checkout_storage_parents p JOIN children c ON c.id=p.parent_id WHERE p.owner_id=v.owner_id)
 SELECT 1 FROM checkout_storage_local_content_pins pin JOIN children c ON c.id=pin.version_id JOIN installations i ON i.singleton=1 AND i.controller_epoch=pin.controller_epoch WHERE pin.owner_id=v.owner_id)`;
const retainedSql = `COALESCE((SELECT SUM(charged_bytes) FROM checkout_storage_versions WHERE owner_id=?),0)
  +COALESCE((SELECT SUM(n.charged_bytes) FROM checkout_storage_checkpoints n WHERE n.owner_id=? AND NOT EXISTS(
    SELECT 1 FROM checkout_storage_retired_checkpoints r WHERE r.owner_id=n.owner_id AND r.checkpoint_id=n.id)),0)`;
const usageSql = `${retainedSql}
  +COALESCE((SELECT SUM(reserved_bytes) FROM checkout_storage_operations WHERE owner_id=? AND state<>'completed'),0)`;
const limitSql = `COALESCE((SELECT limit_bytes FROM checkout_storage_limits WHERE owner_id=?),9007199254740991)`;
interface VersionRow {
  view_json: string;
  platform_json: string | null;
  digests_json: string;
  charged_bytes: number;
}
interface OperationRow {
  id: string;
  kind: "save" | "archive" | "release";
  idempotency_key: string;
  request_json: string;
  state: string;
  updated_at: string;
  reason: string | null;
  reserved_bytes: number;
  plan_json: string | null;
  receipt_json: string | null;
}
interface ReplicaRow {
  id: string;
  version_id: string;
  kind: "local" | "registry";
  location_ref: string;
  evidence_json: string;
}
interface ReferenceRow {
  id: string;
  kind: "version" | "checkout";
  resource_id: string;
  created_at: string;
  released_at: string | null;
}
function resourceFrom(r: ReferenceRow): StorageResourceRef {
  return r.kind === "version"
    ? { kind: "version", versionId: r.resource_id }
    : { kind: "checkout", checkoutId: r.resource_id };
}
function opView(row: OperationRow): StorageOperationView {
  const source =
    row.kind === "archive"
      ? StorageResourceRefSchema.safeParse(
          (parse(row.request_json) as ArchiveRequest).resource,
        )
      : undefined;
  return StorageOperationViewSchema.parse({
    id: row.id,
    kind: row.kind,
    state: row.state,
    updatedAt: row.updated_at,
    ...(source?.success && { resource: source.data }),
    ...(row.reason && { reason: row.reason }),
    ...(row.receipt_json && { saveReceipt: parse(row.receipt_json) }),
  });
}
function readVersion(row: VersionRow): StoredDiskVersion {
  return {
    view: StorageVersionViewSchema.parse(parse(row.view_json)),
    chargedBytes: Number(row.charged_bytes),
    digests: parse(row.digests_json) as readonly string[],
    ...(row.platform_json && {
      platform: parse(row.platform_json) as NonNullable<
        StoredDiskVersion["platform"]
      >,
    }),
  };
}
function referenceView(row: ReferenceRow): StorageReferenceView {
  return StorageReferenceViewSchema.parse({
    referenceId: row.id,
    resource: resourceFrom(row),
    createdAt: row.created_at,
  });
}
function resourceId(r: StorageResourceRef): string {
  return r.kind === "version" ? r.versionId : r.checkoutId;
}
function checkBytes(v: number) {
  if (!Number.isSafeInteger(v) || v < 0)
    throw new CheckoutStorageError("conflict", "invalid_storage_bytes");
}
function insertion(owner: string, item: StoredDiskVersion): Statement[] {
  const v = StorageVersionViewSchema.parse(item.view);
  checkBytes(item.chargedBytes);
  return [
    stmt(
      "INSERT INTO checkout_storage_versions(owner_id,id,kind,slot_id,view_json,platform_json,digests_json,charged_bytes) VALUES(?,?,?,?,?,?,?,?)",
      [
        owner,
        v.versionId,
        v.kind,
        v.kind === "workspace" ? v.slotId : null,
        json(v),
        item.platform ? json(item.platform) : null,
        json(item.digests),
        item.chargedBytes,
      ],
    ),
    ...v.parentVersionIds.map((p) =>
      stmt(
        "INSERT INTO checkout_storage_parents(owner_id,child_id,parent_id) VALUES(?,?,?)",
        [owner, v.versionId, p],
      ),
    ),
  ];
}
function referenceInsert(
  owner: string,
  id: string,
  resource: StorageResourceRef,
  at: string,
): Statement {
  return stmt(
    "INSERT INTO checkout_storage_references(owner_id,id,kind,resource_id,created_at) VALUES(?,?,?,?,?)",
    [owner, id, resource.kind, resourceId(resource), at],
  );
}
function operationInsert(
  owner: string,
  id: string,
  kind: OperationRow["kind"],
  key: string,
  request: unknown,
  at: string,
  state = "pending",
  reserved = 0,
  plan?: CapturePlan,
): Statement {
  const values: readonly SqlValue[] = [
    owner,
    id,
    kind,
    key,
    json(request),
    state,
    at,
    reserved,
    plan ? json(plan) : null,
  ];
  return kind === "save"
    ? stmt(
        "INSERT INTO checkout_storage_operations(owner_id,id,kind,idempotency_key,request_json,state,updated_at,reserved_bytes,plan_json) SELECT ?,?,?,?,?,?,?,?,? WHERE " +
          usageSql +
          "+? <= " +
          limitSql,
        [...values, owner, owner, owner, reserved, owner],
      )
    : stmt(
        "INSERT INTO checkout_storage_operations(owner_id,id,kind,idempotency_key,request_json,state,updated_at,reserved_bytes,plan_json) VALUES(?,?,?,?,?,?,?,?,?)",
        values,
      );
}
/** Protected local/Registry records are internal to the selected content reader. */
export interface StorageContentSource {
  readonly version: StoredDiskVersion;
  readonly replicas: readonly ReplicaRow[];
}
export interface CheckoutContentPort {
  read(
    owner: string,
    versionId: string,
    input: StorageReadRequest,
    sources: readonly StorageContentSource[],
  ): Promise<StorageReadResult>;
  export(
    owner: string,
    resource: StorageResourceRef,
    slots: readonly {
      slot: string;
      versionId: string;
      sources: readonly StorageContentSource[];
    }[],
    options?: StorageExportOptions,
  ): Promise<StorageContentStream>;
}
export interface SavePreparation {
  readonly plan: CapturePlan;
  readonly statements: readonly Statement[];
}
export interface NewStorageSeed {
  readonly imageVersionId: string;
  readonly platform: SystemPlatform;
  readonly digests: readonly string[];
  readonly workspaceSeeds: readonly {
    name: string;
    digests: readonly string[];
  }[];
}
export interface NewStoragePreparation {
  readonly disks: CheckoutDiskSet;
  readonly statements: readonly Statement[];
}

export interface ArchiveTarget {
  readonly versionId: string;
  readonly replicaId: string;
  readonly locationRef: string;
  readonly proof: RegistryClosureProof;
}
interface ArchiveRequest {
  resource: StorageResourceRef;
  versionIds: readonly string[];
}
export interface ArchivePlanTarget {
  readonly versionId: string;
  readonly replicaId: string;
  readonly locationRef: string;
  readonly root: RegistryObjectRef;
}
/** Internal authorized source and complete destination descriptor plan for one version. */
export interface ArchiveQueueTarget extends ArchivePlanTarget {
  readonly sourceRef: string;
  readonly objects: readonly RegistryObjectRef[];
}
export interface ArchivePlanningGroup {
  readonly ownerId: string;
  readonly operationId: string;
  readonly versions: readonly {
    readonly versionId: string;
    readonly sources: readonly StorageContentSource[];
  }[];
}
export interface ArchiveQueueClaim extends ArchiveQueueTarget {
  readonly ownerId: string;
  readonly operationId: string;
  readonly claimId: string;
  readonly authorizationDomainId: string;
  readonly targetRef: string;
}
interface ArchiveQueueRow {
  owner_id: string;
  operation_id: string;
  target_json: string;
  claim_id: string | null;
  proof_json: string | null;
}

export interface ReclaimReplica {
  readonly replicaId: string;
  readonly locationRef: string;
  readonly kind: "local" | "registry";
}
export interface ReclaimPlan {
  readonly id: string;
  readonly versionId: string;
  readonly replicas: readonly ReclaimReplica[];
}
export type ReclaimProof = ReclaimReplica & { readonly evidenceId: string } & (
    | { readonly verifiedAbsent: true; readonly disposition?: never }
    | { readonly disposition: "detached"; readonly verifiedAbsent?: never }
  );
export interface CheckpointReclaimProof {
  readonly checkpointId: string;
  readonly identityAuthorityId: string;
  readonly nativeIdentityId: string;
  readonly locationRef: string;
  readonly evidenceId: string;
  readonly verifiedAbsent: true;
}
export type {
  StorageReclaimGrant,
  StorageReclaimOutcome,
} from "@hitchlet/resources/checkout-storage";
export interface StorageReclaimPort {
  /** The lifecycle owner confirms exact original generation is terminal/revoked, not a live lease. */
  verifyReleased(
    ownerId: string,
    origin: StorageReleaseAuthority,
  ): Promise<boolean>;
  /** Runs only the narrow authenticated Storage release operation. */
  reconcile(grant: StorageReclaimGrant): Promise<StorageReclaimOutcome>;
}
interface NativeGrantRow {
  grant_json: string;
  proof_json: string | null;
}
interface ReclaimRow {
  id: string;
  plan_json: string;
  receipt_json: string | null;
}

export class SQLiteCheckoutStorage {
  private readonly reclaimInFlight = new Map<string, Promise<boolean>>();
  constructor(
    private readonly db: Storage,
    private readonly content?: CheckoutContentPort,
    private readonly makeId: () => string = randomUUID,
    private readonly clock: () => string = now,
  ) {}

  /** Published base metadata is reserved with the new ticket, without a consumer retention charge. */
  baseStatements(
    owner: string,
    items: readonly StoredDiskVersion[],
  ): readonly Statement[] {
    for (const i of items)
      if (i.chargedBytes !== 0 || i.view.parentVersionIds.length)
        throw new CheckoutStorageError("conflict", "invalid_base_version");
    return items.flatMap((i) => insertion(owner, i));
  }
  /** New version identities are allocated only to join the real admission transaction, never preview. */
  prepareNew(
    owner: string,
    pinId: string,
    input: NewStorageSeed,
  ): NewStoragePreparation {
    const at = this.clock(),
      systemVersionId = this.makeId();
    if (
      !input.digests.length ||
      input.workspaceSeeds.some((w) => !w.digests.length)
    )
      throw new CheckoutStorageError(
        "storage_unavailable",
        "base_content_missing",
      );
    const workspaces = input.workspaceSeeds.map((w) => ({
      slotId: this.makeId(),
      versionId: this.makeId(),
      name: w.name,
    }));
    const items: StoredDiskVersion[] = [
      {
        view: {
          kind: "system",
          versionId: systemVersionId,
          imageVersionId: input.imageVersionId,
          parentVersionIds: [],
          logicalBytes: 0,
          createdAt: at,
        },
        platform: input.platform,
        digests: input.digests,
        chargedBytes: 0,
      },
    ];
    for (const [index, w] of workspaces.entries())
      items.push({
        view: {
          kind: "workspace",
          ...w,
          parentVersionIds: [],
          logicalBytes: 0,
          createdAt: at,
        },
        digests: input.workspaceSeeds[index]!.digests,
        chargedBytes: 0,
      });
    const disks = CheckoutDiskSetSchema.parse({ systemVersionId, workspaces });
    return {
      disks,
      statements: [
        ...this.baseStatements(owner, items),
        ...this.pinSelectionStatements(owner, pinId, disks, false),
      ],
    };
  }
  async setLimit(owner: string, limitBytes: number | null): Promise<void> {
    if (limitBytes !== null) checkBytes(limitBytes);
    await this.db.run(
      "INSERT INTO checkout_storage_limits(owner_id,limit_bytes) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET limit_bytes=excluded.limit_bytes",
      [owner, limitBytes],
    );
  }
  async usage(owner: string): Promise<StorageUsage> {
    const row = await this.db.get<{
      retainedBytes: number;
      reservedBytes: number;
      limitBytes: number | null;
    }>(
      "SELECT " +
        retainedSql +
        " AS retainedBytes, COALESCE((SELECT SUM(reserved_bytes) FROM checkout_storage_operations WHERE owner_id=? AND state<>'completed'),0) AS reservedBytes,(SELECT limit_bytes FROM checkout_storage_limits WHERE owner_id=?) AS limitBytes",
      [owner, owner, owner, owner],
    );
    return {
      retainedBytes: Number(row?.retainedBytes ?? 0),
      reservedBytes: Number(row?.reservedBytes ?? 0),
      limitBytes: row?.limitBytes ?? null,
    };
  }
  private async version(
    owner: string,
    id: string,
    visible = false,
  ): Promise<StoredDiskVersion> {
    const row = await this.db.get<VersionRow>(
      (visible ? live : "") +
        " SELECT v.* FROM checkout_storage_versions v WHERE v.owner_id=? AND v.id=?" +
        (visible ? " AND v.id IN (SELECT id FROM live)" : ""),
      visible ? [...liveArgs(owner), owner, id] : [owner, id],
    );
    if (!row) throw new CheckoutStorageError("not_found");
    return readVersion(row);
  }
  async getVersion(owner: string, id: string): Promise<StorageVersionView> {
    return (await this.version(owner, id, true)).view;
  }
  async getCheckout(owner: string, id: string): Promise<CheckoutView> {
    const row = await this.db.get<{ view_json: string }>(
      "SELECT c.view_json FROM checkout_storage_checkouts c WHERE c.owner_id=? AND c.id=? AND EXISTS(SELECT 1 FROM checkout_storage_references r WHERE r.owner_id=c.owner_id AND r.kind='checkout' AND r.resource_id=c.id AND r.released_at IS NULL)",
      [owner, id],
    );
    if (!row) throw new CheckoutStorageError("not_found");
    return CheckoutViewSchema.parse(parse(row.view_json));
  }
  async resolveEnvironmentDisks(
    owner: string,
    request: {
      checkout?: CheckoutSelection | undefined;
      restoreExecution?: RestoreExecutionMode | undefined;
    },
  ): Promise<EnvironmentDisks | undefined> {
    const selection =
      request.checkout && CheckoutSelectionSchema.parse(request.checkout);
    if (!selection || selection.mode === "new") return undefined;
    const checked =
      selection.mode === "checkout"
        ? await this.getCheckout(owner, selection.checkoutId)
        : selection;
    const system = await this.version(owner, checked.systemVersionId, true);
    if (system.view.kind !== "system" || !system.platform)
      throw new CheckoutStorageError("conflict");
    const workspaces = await Promise.all(
      checked.workspaces.map(async (item) => {
        const row = await this.version(owner, item.versionId, true);
        if (row.view.kind !== "workspace" || row.view.slotId !== item.slotId)
          throw new CheckoutStorageError("conflict", "workspace_slot_mismatch");
        return {
          versionId: row.view.versionId,
          slotId: row.view.slotId,
          name: row.view.name,
          digests: await this.placementContent(owner, row.view.versionId),
        };
      }),
    );
    const restoreExecution = request.restoreExecution ?? "off";
    const checkpoint =
      selection.mode === "checkout" && restoreExecution !== "off"
        ? await this.db.get<{ value_json: string }>(
            "SELECT value_json FROM checkout_storage_checkpoints WHERE owner_id=? AND checkout_id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_retired_checkpoints r WHERE r.owner_id=checkout_storage_checkpoints.owner_id AND r.checkpoint_id=checkout_storage_checkpoints.id)",
            [owner, selection.checkoutId],
          )
        : undefined;
    const native = checkpoint
      ? (parse(checkpoint.value_json) as {
          checkpointId: string;
          nativeIdentityId: string;
          runtimeIdentityId: string;
        })
      : undefined;
    return readEnvironmentDisks({
      system: {
        versionId: system.view.versionId,
        imageVersionId: system.view.imageVersionId,
        ...system.platform,
        digests: await this.placementContent(owner, system.view.versionId),
      },
      workspaces,
      restoreExecution,
      ...(selection.mode === "checkout" && {
        checkoutId: selection.checkoutId,
      }),
      ...(native && {
        execution: {
          checkpointId: native.checkpointId,
          nativeId: native.nativeIdentityId,
          runtimeIdentityId: native.runtimeIdentityId,
        },
      }),
    });
  }
  /** Exact verified versions and replicas; local: tokens never represent Registry digests. */
  async placementSources(
    owner: string,
    disks: CheckoutDiskSet,
  ): Promise<readonly StorageContentSource[]> {
    const checked = CheckoutDiskSetSchema.parse({
      systemVersionId: disks.systemVersionId,
      workspaces: disks.workspaces,
    });
    const result = new Map<string, StorageContentSource>();
    for (const id of [
      checked.systemVersionId,
      ...checked.workspaces.map((w) => w.versionId),
    ]) {
      await this.version(owner, id, true);
      for (const source of await this.sources(owner, id))
        result.set(source.version.view.versionId, source);
    }
    return [...result.values()];
  }
  private async placementContent(
    owner: string,
    id: string,
  ): Promise<readonly string[]> {
    // A receiver-verified full closure can replace local-only tokens. No mutable version metadata is changed.
    const archives = await this.db.all<ReplicaRow>(
      "SELECT * FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND kind='registry' ORDER BY id",
      [owner, id],
    );
    if (archives.length) {
      const closure = RegistryClosureProofSchema.parse(
        parse(archives[0]!.evidence_json),
      );
      return closure.objects.map((x) => x.digest);
    }
    return (await this.version(owner, id)).digests;
  }
  /** Compose into the original Ticket admission transaction, preventing release races. */
  pinSelectionStatements(
    owner: string,
    pinId: string,
    disks: CheckoutDiskSet,
    requireVisible = true,
  ): readonly Statement[] {
    const checked = CheckoutDiskSetSchema.parse({
      systemVersionId: disks.systemVersionId,
      workspaces: disks.workspaces,
    });
    return [
      { id: checked.systemVersionId, kind: "system", slot: null },
      ...checked.workspaces.map((x) => ({
        id: x.versionId,
        kind: "workspace",
        slot: x.slotId,
      })),
    ].map((t) => {
      const args = [owner, pinId, owner, t.id, t.kind, t.slot];
      return stmt(
        (requireVisible ? live : "") +
          " INSERT INTO checkout_storage_pins(owner_id,pin_id,version_id) SELECT ?,?,id FROM checkout_storage_versions WHERE owner_id=? AND id=? AND kind=? AND slot_id IS ? AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims g WHERE g.owner_id=checkout_storage_versions.owner_id AND g.version_id=checkout_storage_versions.id)" +
          (requireVisible ? " AND id IN (SELECT id FROM live)" : ""),
        requireVisible ? [...liveArgs(owner), ...args] : args,
      );
    });
  }
  releasePinStatements(owner: string, pinId: string): readonly Statement[] {
    return [
      {
        kind: "run",
        sql: "DELETE FROM checkout_storage_pins WHERE owner_id=? AND pin_id=?",
        params: [owner, pinId],
      },
    ];
  }
  checkpointClaimStatements(
    owner: string,
    checkoutId: string,
    claimId: string,
  ): readonly Statement[] {
    return [
      stmt(
        "INSERT INTO checkout_storage_checkpoint_claims(authority_id,native_id,owner_id,checkout_id,claim_id) SELECT authority_id,native_id,owner_id,checkout_id,? FROM checkout_storage_checkpoints WHERE owner_id=? AND checkout_id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_retired_checkpoints r WHERE r.owner_id=checkout_storage_checkpoints.owner_id AND r.checkpoint_id=checkout_storage_checkpoints.id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_native_reclaim_grants g WHERE g.owner_id=checkout_storage_checkpoints.owner_id AND g.target_kind='checkpoint' AND g.target_id=checkout_storage_checkpoints.id)",
        [claimId, owner, checkoutId],
      ),
    ];
  }
  /** Caller supplies verified old-execution teardown before removing the exclusive claim. */
  releaseCheckpointClaimStatements(
    owner: string,
    claimId: string,
  ): readonly Statement[] {
    return [
      stmt(
        "DELETE FROM checkout_storage_checkpoint_claims WHERE owner_id=? AND claim_id=?",
        [owner, claimId],
      ),
    ];
  }
  private async operation(owner: string, id: string): Promise<OperationRow> {
    const row = await this.db.get<OperationRow>(
      "SELECT * FROM checkout_storage_operations WHERE owner_id=? AND id=?",
      [owner, id],
    );
    if (!row) throw new CheckoutStorageError("not_found");
    return row;
  }
  private async byKey(
    owner: string,
    kind: OperationRow["kind"],
    key: string,
  ): Promise<OperationRow | undefined> {
    return this.db.get<OperationRow>(
      "SELECT * FROM checkout_storage_operations WHERE owner_id=? AND kind=? AND idempotency_key=?",
      [owner, kind, key],
    );
  }
  async getOperation(owner: string, id: string): Promise<StorageOperationView> {
    return opView(await this.operation(owner, id));
  }
  async getSaveReceipt(owner: string, id: string): Promise<SaveReceipt | null> {
    const op = await this.operation(owner, id);
    if (op.kind !== "save") throw new CheckoutStorageError("not_found");
    return op.receipt_json
      ? SaveReceiptSchema.parse(parse(op.receipt_json))
      : null;
  }
  /** Reserve before the original end transaction; its companion statements are atomic with the lease fence. */
  async prepareSave(
    owner: string,
    disks: CheckoutDiskSet,
    retention: RetentionIntent,
    fence: CheckoutOperationFence,
    retainExecution: boolean,
    reservedBytes: number,
    checkoutId?: string,
  ): Promise<SavePreparation | undefined> {
    checkBytes(reservedBytes);
    const request = {
      disks,
      retention,
      fence,
      retainExecution,
      reservedBytes,
      checkoutId: checkoutId ?? null,
    };
    const prior = await this.byKey(owner, "save", fence.operationId);
    if (prior) {
      if (prior.request_json !== json(request) || !prior.plan_json)
        throw new CheckoutStorageError("conflict");
      return {
        plan: CapturePlanSchema.parse(parse(prior.plan_json)),
        statements: [],
      };
    }
    const plan = planStorageCapture(
      disks,
      retention,
      fence,
      retainExecution,
      checkoutId,
      this.makeId,
    );
    if (!plan) return undefined;
    for (const t of plan.targets) await this.version(owner, t.parentVersionId);
    const usage = await this.usage(owner);
    if (
      usage.limitBytes !== null &&
      usage.retainedBytes + usage.reservedBytes + reservedBytes >
        usage.limitBytes
    )
      throw new CheckoutStorageError("storage_limit");
    return {
      plan,
      statements: [
        operationInsert(
          owner,
          fence.operationId,
          "save",
          fence.operationId,
          request,
          this.clock(),
          "pending",
          reservedBytes,
          plan,
        ),
        ...plan.targets.map((t) =>
          stmt(
            "INSERT INTO checkout_storage_pins(owner_id,pin_id,version_id) SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims WHERE owner_id=? AND version_id=?)",
            [
              owner,
              fence.operationId,
              t.parentVersionId,
              owner,
              t.parentVersionId,
            ],
          ),
        ),
      ],
    };
  }
  async capturePlan(owner: string, operationId: string): Promise<CapturePlan> {
    const op = await this.operation(owner, operationId);
    if (op.kind !== "save" || !op.plan_json)
      throw new CheckoutStorageError("not_found");
    return CapturePlanSchema.parse(parse(op.plan_json));
  }
  async transition(
    owner: string,
    id: string,
    state: "running" | "partial" | "unknown" | "failed",
    reason?: string,
  ): Promise<StorageOperationView> {
    const op = await this.operation(owner, id);
    if (op.state === "completed") return opView(op);
    const view = StorageOperationViewSchema.parse({
      id,
      kind: op.kind,
      state,
      updatedAt: this.clock(),
      ...(reason && { reason }),
    });
    await this.db.batchTransaction([
      stmt(
        "UPDATE checkout_storage_operations SET state=?,reason=?,updated_at=? WHERE owner_id=? AND id=? AND state=?",
        [state, reason ?? null, view.updatedAt, owner, id, op.state],
      ),
    ]);
    return view;
  }
  private async replaySave(
    owner: string,
    plan: CapturePlan,
    receipt: SaveReceipt,
    proof: StoppedCheckoutProof,
    native?: NativeCaptureLocation,
  ): Promise<SaveReceipt> {
    if (
      !matchesCapturePlan(plan, StoppedCheckoutProofSchema.parse(proof)) ||
      receipt.stopPointId !== proof.stopPointId
    )
      throw new CheckoutStorageError("conflict");
    if (receipt.kind === "checkout" && receipt.execution.state === "retained") {
      const row = await this.db.get<{ value_json: string }>(
        "SELECT value_json FROM checkout_storage_checkpoints WHERE owner_id=? AND id=? AND checkout_id=?",
        [owner, receipt.execution.checkpointId, receipt.checkoutId],
      );
      if (
        !row ||
        !proof.nativeCheckpoint ||
        !native?.checkpointStorage ||
        row.value_json !== json({ ...proof.nativeCheckpoint, ...native })
      )
        throw new CheckoutStorageError(
          "conflict",
          "checkpoint_replay_mismatch",
        );
    } else if (proof.nativeCheckpoint || native?.checkpointStorage)
      throw new CheckoutStorageError("conflict", "checkpoint_replay_mismatch");
    return receipt;
  }
  async completeSave(
    owner: string,
    id: string,
    proof: StoppedCheckoutProof,
    replicas: readonly LocalCapturedReplica[],
    native?: NativeCaptureLocation,
  ): Promise<SaveReceipt> {
    const op = await this.operation(owner, id);
    if (op.kind !== "save" || !op.plan_json)
      throw new CheckoutStorageError("not_found");
    const plan = CapturePlanSchema.parse(parse(op.plan_json));
    if (op.receipt_json)
      return this.replaySave(
        owner,
        plan,
        SaveReceiptSchema.parse(parse(op.receipt_json)),
        proof,
        native,
      );
    const parents = new Map<string, StoredDiskVersion>();
    for (const t of plan.targets)
      parents.set(
        t.parentVersionId,
        await this.version(owner, t.parentVersionId),
      );
    let published: ReturnType<typeof publishStorageCapture>;
    try {
      published = publishStorageCapture(
        plan,
        proof,
        parents,
        replicas,
        this.clock(),
        native,
        this.makeId,
      );
    } catch (error) {
      if (json(proof.fence) === json(plan.fence))
        await this.transition(owner, id, "partial", "capture_proof_mismatch");
      throw error;
    }
    const actual =
      published.versions.reduce((a, b) => a + b.chargedBytes, 0) +
      (published.checkpoint?.checkpointStorage.chargedBytes ?? 0);
    checkBytes(actual);
    const statements: Statement[] = [
      stmt(
        "UPDATE checkout_storage_operations SET state='completed',reason=NULL,updated_at=?,receipt_json=?,reserved_bytes=0 WHERE owner_id=? AND id=? AND state=? AND " +
          usageSql +
          "-reserved_bytes+? <= " +
          limitSql,
        [
          published.receipt.savedAt,
          json(published.receipt),
          owner,
          id,
          op.state,
          owner,
          owner,
          owner,
          actual,
          owner,
        ],
      ),
    ];
    for (const [i, version] of published.versions.entries()) {
      const target = plan.targets[i]!;
      const replica = published.replicas.find(
        (r) => r.replicaId === target.replicaId,
      )!;
      statements.push(
        ...insertion(owner, version),
        stmt(
          "INSERT INTO checkout_storage_replicas(owner_id,id,version_id,kind,location_ref,evidence_json) VALUES(?,?,?,'local',?,?)",
          [
            owner,
            replica.replicaId,
            version.view.versionId,
            replica.locationRef,
            json(replica),
          ],
        ),
      );
      if (replica.blankSeed) {
        const seed = replica.blankSeed,
          parent = parents.get(target.parentVersionId);
        if (
          replica.releaseAuthority?.backendKind !== "docker" ||
          seed.ownerId !== owner ||
          seed.versionId !== target.parentVersionId ||
          seed.replicaId !== seed.versionId ||
          target.slot.kind !== "workspace" ||
          seed.slotId !== target.slot.slotId ||
          parent?.view.kind !== "workspace" ||
          parent.view.parentVersionIds.length ||
          parent.view.logicalBytes !== 0 ||
          !parent.digests.every((d) => d === "blank:workspace") ||
          seed.relativeDir !==
            ".hitchlet-checkout-" + replica.runtimeIdentityId + "/blank"
        )
          throw new CheckoutStorageError(
            "conflict",
            "blank_seed_witness_mismatch",
          );
        const logical = {
          kind: "logical_blank_seed",
          replicaId: seed.replicaId,
          locationRef: "blank:workspace",
          versionId: seed.versionId,
          slotId: seed.slotId,
        };
        statements.push(
          stmt(
            "INSERT INTO checkout_storage_replicas(owner_id,id,version_id,kind,location_ref,evidence_json) VALUES(?,?,?,'local','blank:workspace',?) ON CONFLICT(owner_id,id) DO UPDATE SET evidence_json=excluded.evidence_json WHERE checkout_storage_replicas.version_id=excluded.version_id AND checkout_storage_replicas.kind='local' AND checkout_storage_replicas.location_ref='blank:workspace' AND checkout_storage_replicas.evidence_json=excluded.evidence_json",
            [owner, seed.replicaId, seed.versionId, json(logical)],
          ),
        );
      }
    }
    if (published.checkout) {
      const c = published.checkout;
      statements.push(
        stmt(
          "INSERT INTO checkout_storage_checkouts(owner_id,id,view_json) VALUES(?,?,?)",
          [owner, c.checkoutId, json(c)],
        ),
        stmt(
          "INSERT INTO checkout_storage_checkout_disks(owner_id,checkout_id,slot_key,version_id) VALUES(?,?,?,?)",
          [owner, c.checkoutId, "system", c.systemVersionId],
        ),
        ...c.workspaces.map((w) =>
          stmt(
            "INSERT INTO checkout_storage_checkout_disks(owner_id,checkout_id,slot_key,version_id) VALUES(?,?,?,?)",
            [owner, c.checkoutId, w.slotId, w.versionId],
          ),
        ),
        referenceInsert(
          owner,
          this.makeId(),
          { kind: "checkout", checkoutId: c.checkoutId },
          published.receipt.savedAt,
        ),
      );
      if (published.checkpoint) {
        const n = published.checkpoint;
        statements.push(
          stmt(
            "INSERT INTO checkout_storage_checkpoints(owner_id,id,checkout_id,authority_id,native_id,value_json,charged_bytes) VALUES(?,?,?,?,?,?,?)",
            [
              owner,
              n.checkpointId,
              c.checkoutId,
              n.identityAuthorityId,
              n.nativeIdentityId,
              json(n),
              n.checkpointStorage.chargedBytes,
            ],
          ),
        );
      }
    } else
      for (const item of published.versions)
        statements.push(
          referenceInsert(
            owner,
            this.makeId(),
            { kind: "version", versionId: item.view.versionId },
            published.receipt.savedAt,
          ),
        );
    statements.push(...this.releasePinStatements(owner, id));
    try {
      await this.db.batchTransaction(statements);
    } catch (error) {
      const current = await this.operation(owner, id);
      if (current.receipt_json)
        return this.replaySave(
          owner,
          plan,
          SaveReceiptSchema.parse(parse(current.receipt_json)),
          proof,
          native,
        );
      throw error;
    }
    return published.receipt;
  }
  async listVersions(
    owner: string,
    q: StorageVersionListQuery = {},
  ): Promise<CursorPage<StorageVersionView>> {
    const limit = q.limit ?? 50;
    const rows = await this.db.all<VersionRow & { id: string }>(
      live +
        " SELECT v.* FROM checkout_storage_versions v WHERE v.owner_id=? AND v.id IN (SELECT id FROM live) AND v.id>? AND (? IS NULL OR v.kind=?) AND (? IS NULL OR v.slot_id=?) ORDER BY v.id LIMIT ?",
      [
        ...liveArgs(owner),
        owner,
        q.cursor ?? "",
        q.kind ?? null,
        q.kind ?? null,
        q.slotId ?? null,
        q.slotId ?? null,
        limit + 1,
      ],
    );
    return {
      items: rows.slice(0, limit).map((r) => readVersion(r).view),
      nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
    };
  }
  async listCheckouts(
    owner: string,
    q: PageQuery = {},
  ): Promise<CursorPage<CheckoutView>> {
    const limit = q.limit ?? 50;
    const rows = await this.db.all<{ id: string; view_json: string }>(
      "SELECT c.* FROM checkout_storage_checkouts c WHERE c.owner_id=? AND c.id>? AND EXISTS(SELECT 1 FROM checkout_storage_references r WHERE r.owner_id=c.owner_id AND r.kind='checkout' AND r.resource_id=c.id AND r.released_at IS NULL) ORDER BY c.id LIMIT ?",
      [owner, q.cursor ?? "", limit + 1],
    );
    return {
      items: rows
        .slice(0, limit)
        .map((r) => CheckoutViewSchema.parse(parse(r.view_json))),
      nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
    };
  }
  async listReferences(
    owner: string,
    q: StorageReferenceListQuery = {},
  ): Promise<CursorPage<StorageReferenceView>> {
    const limit = q.limit ?? 50;
    const ref = q.resource;
    const rows = await this.db.all<ReferenceRow>(
      "SELECT * FROM checkout_storage_references WHERE owner_id=? AND released_at IS NULL AND id>? AND (? IS NULL OR kind=?) AND (? IS NULL OR resource_id=?) ORDER BY id LIMIT ?",
      [
        owner,
        q.cursor ?? "",
        ref?.kind ?? null,
        ref?.kind ?? null,
        ref ? resourceId(ref) : null,
        ref ? resourceId(ref) : null,
        limit + 1,
      ],
    );
    return {
      items: rows.slice(0, limit).map(referenceView),
      nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
    };
  }
  private async resourceVersions(
    owner: string,
    resource: StorageResourceRef,
  ): Promise<readonly string[]> {
    if (resource.kind === "version") {
      await this.version(owner, resource.versionId, true);
      return [resource.versionId];
    }
    const c = await this.getCheckout(owner, resource.checkoutId);
    return [c.systemVersionId, ...c.workspaces.map((w) => w.versionId)];
  }
  async derive(
    owner: string,
    resource: StorageResourceRef,
    key: string,
  ): Promise<StorageReferenceView> {
    const target = StorageResourceRefSchema.parse(resource);
    const existing = await this.db.get<{
      reference_id: string;
      request_json: string;
    }>(
      "SELECT reference_id,request_json FROM checkout_storage_derive_keys WHERE owner_id=? AND idempotency_key=?",
      [owner, key],
    );
    if (existing) {
      if (existing.request_json !== json(target))
        throw new CheckoutStorageError("conflict");
      const row = await this.db.get<ReferenceRow>(
        "SELECT * FROM checkout_storage_references WHERE owner_id=? AND id=?",
        [owner, existing.reference_id],
      );
      if (!row) throw new CheckoutStorageError("not_found");
      return referenceView(row);
    }
    await this.resourceVersions(owner, target);
    const referenceId = this.makeId(),
      createdAt = this.clock();
    const guard =
      target.kind === "version"
        ? stmt(
            live +
              " INSERT INTO checkout_storage_references(owner_id,id,kind,resource_id,created_at) SELECT ?,?,?,?,? WHERE ? IN (SELECT id FROM live)",
            [
              ...liveArgs(owner),
              owner,
              referenceId,
              target.kind,
              resourceId(target),
              createdAt,
              resourceId(target),
            ],
          )
        : stmt(
            "INSERT INTO checkout_storage_references(owner_id,id,kind,resource_id,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM checkout_storage_references WHERE owner_id=? AND kind='checkout' AND resource_id=? AND released_at IS NULL)",
            [
              owner,
              referenceId,
              target.kind,
              resourceId(target),
              createdAt,
              owner,
              resourceId(target),
            ],
          );
    try {
      await this.db.batchTransaction([
        guard,
        stmt(
          "INSERT INTO checkout_storage_derive_keys(owner_id,idempotency_key,reference_id,request_json) VALUES(?,?,?,?)",
          [owner, key, referenceId, json(target)],
        ),
      ]);
    } catch (error) {
      if (
        await this.db.get(
          "SELECT 1 FROM checkout_storage_derive_keys WHERE owner_id=? AND idempotency_key=?",
          [owner, key],
        )
      )
        return this.derive(owner, target, key);
      throw error;
    }
    return { referenceId, resource: target, createdAt };
  }
  async release(
    owner: string,
    referenceId: string,
    key: string,
  ): Promise<StorageOperationView> {
    const prior = await this.byKey(owner, "release", key);
    if (prior) {
      if (prior.request_json !== json({ referenceId }))
        throw new CheckoutStorageError("conflict");
      return opView(prior);
    }
    const row = await this.db.get<ReferenceRow>(
      "SELECT * FROM checkout_storage_references WHERE owner_id=? AND id=?",
      [owner, referenceId],
    );
    if (!row) throw new CheckoutStorageError("not_found");
    if (row.released_at) {
      const original = await this.db.get<OperationRow>(
        "SELECT * FROM checkout_storage_operations WHERE owner_id=? AND kind='release' AND request_json=?",
        [owner, json({ referenceId })],
      );
      if (original) return opView(original);
      throw new CheckoutStorageError("conflict");
    }
    const id = this.makeId(),
      at = this.clock();
    try {
      await this.db.batchTransaction([
        stmt(
          "UPDATE checkout_storage_references SET released_at=? WHERE owner_id=? AND id=? AND released_at IS NULL",
          [at, owner, referenceId],
        ),
        operationInsert(
          owner,
          id,
          "release",
          key,
          { referenceId },
          at,
          "completed",
        ),
      ]);
    } catch (error) {
      if (
        (await this.byKey(owner, "release", key)) ||
        (await this.db.get(
          "SELECT 1 FROM checkout_storage_references WHERE owner_id=? AND id=? AND released_at IS NOT NULL",
          [owner, referenceId],
        ))
      )
        return this.release(owner, referenceId, key);
      throw error;
    }
    // Physical reclamation is separate; counted bytes are not freed on logical release.
    return this.getOperation(owner, id);
  }
  async archiveOperation(
    owner: string,
    resource: StorageResourceRef,
  ): Promise<StorageOperationView | null> {
    const row = await this.db.get<OperationRow>(
      "SELECT * FROM checkout_storage_operations WHERE owner_id=? AND kind='archive' AND json_extract(request_json,'$.resource.kind')=? AND COALESCE(json_extract(request_json,'$.resource.checkoutId'),json_extract(request_json,'$.resource.versionId'))=? ORDER BY CASE WHEN state='completed' THEN 0 ELSE 1 END, updated_at DESC,id LIMIT 1",
      [owner, resource.kind, resourceId(resource)],
    );
    return row ? opView(row) : null;
  }
  archive(
    owner: string,
    resource: StorageResourceRef,
    key: string,
    allowCreate = true,
  ): Promise<StorageOperationView> {
    return this.createArchiveOperation(owner, resource, key, allowCreate, true);
  }
  /** Only internal placement/replica policy may schedule a distinct verified destination.
   * The public owner archive request remains a single logical operation. */
  archiveAdditionalReplica(
    owner: string,
    resource: StorageResourceRef,
    key: string,
  ): Promise<StorageOperationView> {
    return this.createArchiveOperation(owner, resource, key, true, false);
  }
  private async createArchiveOperation(
    owner: string,
    resource: StorageResourceRef,
    key: string,
    allowCreate: boolean,
    reuseOriginal: boolean,
  ): Promise<StorageOperationView> {
    const prior = await this.byKey(owner, "archive", key);
    if (prior) {
      if (
        (parse(prior.request_json) as ArchiveRequest).resource &&
        json((parse(prior.request_json) as ArchiveRequest).resource) !==
          json(resource)
      )
        throw new CheckoutStorageError("conflict");
      return opView(prior);
    }
    const versionIds = await this.resourceVersions(owner, resource);
    if (reuseOriginal) {
      const original = await this.archiveOperation(owner, resource);
      if (original) return original;
    }
    if (!allowCreate)
      throw new CheckoutStorageError(
        "storage_content_unsupported",
        "archive_service_unavailable",
      );
    const id = this.makeId(),
      at = this.clock();
    const pins = versionIds.map((v) =>
      stmt(
        live +
          " INSERT INTO checkout_storage_pins(owner_id,pin_id,version_id) SELECT ?,?,? WHERE ? IN (SELECT id FROM live)",
        [...liveArgs(owner), owner, id, v, v],
      ),
    );
    const insert = operationInsert(
      owner,
      id,
      "archive",
      key,
      { resource, versionIds },
      at,
    );
    // Transactional exact immutable resource check also covers a racing automatic archive.
    const guarded = stmt(
      insert.sql.replace(
        "VALUES(?,?,?,?,?,?,?,?,?)",
        "SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM checkout_storage_operations WHERE owner_id=? AND kind='archive' AND json_extract(request_json,'$.resource.kind')=? AND COALESCE(json_extract(request_json,'$.resource.checkoutId'),json_extract(request_json,'$.resource.versionId'))=?)",
      ),
      [...insert.params!, owner, resource.kind, resourceId(resource)],
    );
    try {
      await this.db.batchTransaction([
        reuseOriginal ? guarded : insert,
        ...pins,
      ]);
    } catch (error) {
      if (await this.byKey(owner, "archive", key))
        return this.createArchiveOperation(
          owner,
          resource,
          key,
          allowCreate,
          reuseOriginal,
        );
      if (reuseOriginal) {
        const existing = await this.archiveOperation(owner, resource);
        if (existing) return existing;
      }
      throw error;
    }
    return this.getOperation(owner, id);
  }
  /** Saved resources eligible for automatic archive only after the exact original terminal return. */
  async automaticArchiveCandidates(): Promise<
    readonly {
      ownerId: string;
      saveOperationId: string;
      resource: StorageResourceRef;
      kind: "checkout" | "system" | "workspace";
      siteId: string;
      backendKind: string;
      enrollmentId: string;
    }[]
  > {
    const rows = await this.db.all<{
      owner_id: string;
      save_id: string;
      resource_id: string;
      kind: "checkout" | "system" | "workspace";
      site_id: string;
      backend_kind: string;
      enrollment_id: string;
    }>(`
      WITH saved AS (
        SELECT s.owner_id,s.id save_id,s.receipt_json FROM checkout_storage_operations s
        JOIN checkout_storage_return_confirmations c ON c.owner_id=s.owner_id AND c.save_operation_id=s.id AND c.released_at_ms IS NOT NULL
        WHERE s.kind='save' AND s.state='completed'
      ), resources AS (
        SELECT owner_id,save_id,'checkout' kind,json_extract(receipt_json,'$.checkoutId') resource_id,json_extract(receipt_json,'$.system.versionId') version_id
          FROM saved WHERE json_extract(receipt_json,'$.kind')='checkout'
        UNION ALL SELECT owner_id,save_id,'system',json_extract(receipt_json,'$.system.versionId'),json_extract(receipt_json,'$.system.versionId')
          FROM saved WHERE json_extract(receipt_json,'$.kind')='versions' AND json_type(receipt_json,'$.system')='object'
        UNION ALL SELECT owner_id,save_id,'workspace',json_extract(w.value,'$.versionId'),json_extract(w.value,'$.versionId')
          FROM saved JOIN json_each(receipt_json,'$.workspaces') w WHERE json_extract(receipt_json,'$.kind')='versions'
      )
      SELECT DISTINCT q.owner_id,q.save_id,q.resource_id,q.kind,m.site_id,n.backend_kind,e.id enrollment_id
      FROM resources q JOIN checkout_storage_replicas r ON r.owner_id=q.owner_id AND r.version_id=q.version_id AND r.kind='local'
       AND json_extract(r.evidence_json,'$.releaseAuthority.saveFence.operationId')=q.save_id
      JOIN nodes n ON n.id=json_extract(r.evidence_json,'$.releaseAuthority.nodeId')
      JOIN machines m ON m.id=n.machine_id JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL
      JOIN checkout_storage_references ref ON ref.owner_id=q.owner_id AND ref.resource_id=q.resource_id
       AND ref.kind=CASE WHEN q.kind='checkout' THEN 'checkout' ELSE 'version' END AND ref.released_at IS NULL
      WHERE NOT EXISTS(SELECT 1 FROM checkout_storage_operations a WHERE a.owner_id=q.owner_id AND a.kind='archive'
       AND json_extract(a.request_json,'$.resource.kind')=ref.kind AND COALESCE(json_extract(a.request_json,'$.resource.checkoutId'),json_extract(a.request_json,'$.resource.versionId'))=q.resource_id)
      ORDER BY q.owner_id,q.save_id,q.resource_id`);
    return rows.map((r) => ({
      ownerId: r.owner_id,
      saveOperationId: r.save_id,
      resource:
        r.kind === "checkout"
          ? { kind: "checkout", checkoutId: r.resource_id }
          : { kind: "version", versionId: r.resource_id },
      kind: r.kind,
      siteId: r.site_id,
      backendKind: r.backend_kind,
      enrollmentId: r.enrollment_id,
    }));
  }
  /** The automatic policy shares exact business pins and cannot create a second operation for an already archived/queued resource. */
  async enqueueAutomaticArchive(
    owner: string,
    saveOperationId: string,
    resource: StorageResourceRef,
  ): Promise<StorageOperationView | undefined> {
    const versionIds = await this.resourceVersions(owner, resource);
    const id = this.makeId(),
      at = this.clock(),
      key = "auto:" + saveOperationId + ":" + resourceId(resource);
    const pins = versionIds.map((v) =>
      stmt(
        live +
          " INSERT INTO checkout_storage_pins(owner_id,pin_id,version_id) SELECT ?,?,? WHERE ? IN (SELECT id FROM live)",
        [...liveArgs(owner), owner, id, v, v],
      ),
    );
    const original = await this.operation(owner, saveOperationId);
    if (
      original.kind !== "save" ||
      original.state !== "completed" ||
      !original.receipt_json
    )
      throw new CheckoutStorageError(
        "conflict",
        "automatic_archive_save_missing",
      );
    const receipt = SaveReceiptSchema.parse(parse(original.receipt_json));
    if (
      resource.kind === "checkout"
        ? receipt.kind !== "checkout" ||
          receipt.checkoutId !== resource.checkoutId
        : receipt.kind !== "versions" ||
          ![
            receipt.system?.versionId,
            ...receipt.workspaces.map((w) => w.versionId),
          ].includes(resource.versionId)
    )
      throw new CheckoutStorageError(
        "conflict",
        "automatic_archive_resource_mismatch",
      );
    const request = { resource, versionIds };
    const insert = stmt(
      `INSERT INTO checkout_storage_operations(owner_id,id,kind,idempotency_key,request_json,state,updated_at)
      SELECT ?,?,'archive',?,?,'pending',?
      WHERE EXISTS(SELECT 1 FROM checkout_storage_return_confirmations c WHERE c.owner_id=? AND c.save_operation_id=? AND c.released_at_ms IS NOT NULL)
       AND EXISTS(SELECT 1 FROM checkout_storage_references r WHERE r.owner_id=? AND r.kind=? AND r.resource_id=? AND r.released_at IS NULL)
       AND NOT EXISTS(SELECT 1 FROM checkout_storage_operations a WHERE a.owner_id=? AND a.kind='archive' AND json_extract(a.request_json,'$.resource.kind')=? AND COALESCE(json_extract(a.request_json,'$.resource.checkoutId'),json_extract(a.request_json,'$.resource.versionId'))=?)`,
      [
        owner,
        id,
        key,
        json(request),
        at,
        owner,
        saveOperationId,
        owner,
        resource.kind,
        resourceId(resource),
        owner,
        resource.kind,
        resourceId(resource),
      ],
    );
    try {
      await this.db.batchTransaction([insert, ...pins]);
    } catch (error) {
      const existing = await this.db.get(
        "SELECT 1 FROM checkout_storage_operations a WHERE a.owner_id=? AND a.kind='archive' AND json_extract(a.request_json,'$.resource.kind')=? AND COALESCE(json_extract(a.request_json,'$.resource.checkoutId'),json_extract(a.request_json,'$.resource.versionId'))=?",
        [owner, resource.kind, resourceId(resource)],
      );
      if (existing) return undefined;
      throw error;
    }
    return this.getOperation(owner, id);
  }
  /** The archive owner seals exact roots and atomically binds destinations before verification. */
  async bindArchivePlan(
    owner: string,
    id: string,
    targets: readonly ArchivePlanTarget[],
  ): Promise<readonly ArchivePlanTarget[]> {
    const op = await this.operation(owner, id);
    if (op.kind !== "archive") throw new CheckoutStorageError("not_found");
    const request = parse(op.request_json) as ArchiveRequest;
    if (
      targets.length !== request.versionIds.length ||
      new Set(targets.map((t) => t.versionId)).size !== targets.length ||
      new Set(targets.map((t) => t.replicaId)).size !== targets.length ||
      targets.some(
        (t) => !request.versionIds.includes(t.versionId) || !t.locationRef,
      )
    )
      throw new CheckoutStorageError("conflict", "archive_plan_mismatch");
    const exact = targets
      .map((t) => ({ ...t, root: RegistryObjectRefSchema.parse(t.root) }))
      .sort((a, b) => a.versionId.localeCompare(b.versionId));
    if (op.plan_json) {
      if (op.plan_json !== json(exact))
        throw new CheckoutStorageError("conflict");
      return exact;
    }
    await this.db.batchTransaction([
      stmt(
        "UPDATE checkout_storage_operations SET plan_json=? WHERE owner_id=? AND id=? AND plan_json IS NULL AND state<>'completed'",
        [json(exact), owner, id],
      ),
    ]);
    return exact;
  }
  async completeArchive(
    owner: string,
    id: string,
    targets: readonly ArchiveTarget[],
  ): Promise<StorageOperationView> {
    const op = await this.operation(owner, id);
    if (op.kind !== "archive") throw new CheckoutStorageError("not_found");
    if (op.state === "completed") return opView(op);
    const request = parse(op.request_json) as ArchiveRequest;
    if (!op.plan_json)
      throw new CheckoutStorageError("conflict", "archive_plan_missing");
    const planned = parse(op.plan_json) as readonly ArchivePlanTarget[];
    if (
      targets.length !== request.versionIds.length ||
      new Set(targets.map((t) => t.versionId)).size !== targets.length
    )
      throw new CheckoutStorageError("conflict");
    const statements: Statement[] = [
      stmt(
        "UPDATE checkout_storage_operations SET state='completed',reason=NULL,updated_at=? WHERE owner_id=? AND id=? AND state=?",
        [this.clock(), owner, id, op.state],
      ),
    ];
    for (const t of targets) {
      const proof = RegistryClosureProofSchema.parse(t.proof);
      const expected = planned.find((x) => x.versionId === t.versionId);
      if (
        !expected ||
        expected.replicaId !== t.replicaId ||
        expected.locationRef !== t.locationRef ||
        json(expected.root) !== json(proof.root) ||
        proof.operationId !== id ||
        proof.replicaId !== t.replicaId ||
        !t.locationRef
      )
        throw new CheckoutStorageError("conflict", "archive_proof_mismatch");
      const version = await this.version(owner, t.versionId);
      await this.verifyArchiveDigests(
        owner,
        id,
        version,
        t.replicaId,
        t.locationRef,
        proof.root,
        proof.objects,
        true,
      );
      await this.verifyBlankArchiveRoot(
        owner,
        version,
        t.locationRef,
        proof,
        id,
        t.replicaId,
      );
      statements.push(
        stmt(
          "INSERT INTO checkout_storage_replicas(owner_id,id,version_id,kind,location_ref,evidence_json) SELECT ?,?,?,'registry',?,? WHERE NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims WHERE owner_id=? AND version_id=?)",
          [
            owner,
            t.replicaId,
            t.versionId,
            t.locationRef,
            json(proof),
            owner,
            t.versionId,
          ],
        ),
      );
    }
    statements.push(...this.releasePinStatements(owner, id));
    await this.db.batchTransaction(statements);
    return this.getOperation(owner, id);
  }
  private async verifyArchiveDigests(
    ownerId: string,
    operationId: string,
    version: StoredDiskVersion,
    targetReplicaId: string,
    targetRef: string,
    root: RegistryObjectRef,
    objects: readonly RegistryObjectRef[],
    final: boolean,
  ): Promise<void> {
    if (
      await vmArchiveLineageMatches(
        this.db,
        {
          ownerId,
          operationId,
          versionId: version.view.versionId,
          targetReplicaId,
          targetRef,
        },
        version,
        root,
        objects,
        final,
      )
    )
      return;
    const missing = version.digests.filter(
      (d) =>
        !d.startsWith("local:") &&
        d !== "blank:workspace" &&
        !objects.some((o) => o.digest === d),
    );
    if (!missing.length) return;
    if (version.view.kind !== "system")
      throw new CheckoutStorageError("conflict", "archive_closure_incomplete");
    const key = {
      ownerId,
      operationId,
      versionId: version.view.versionId,
      targetReplicaId,
      targetRef,
    };
    const prepared = await readPreparedDockerSystemLineage(this.db, key);
    if (
      !prepared ||
      json(prepared.derivedRoot) !== json(root) ||
      !version.digests.includes(prepared.acceptedArtifactDigest) ||
      !missing.every((d) => d === prepared.acceptedArtifactDigest)
    )
      throw new CheckoutStorageError("conflict", "archive_closure_incomplete");
    if (final) {
      const verified = await readVerifiedDockerSystemLineage(this.db, key);
      if (
        !verified ||
        json(verified.archive.root) !== json(root) ||
        verified.archive.operationId !== operationId ||
        verified.archive.replicaId !== targetReplicaId ||
        verified.archive.objects.length !== objects.length ||
        verified.archive.objects.some(
          (o) => !objects.some((x) => json(x) === json(o)),
        )
      )
        throw new CheckoutStorageError(
          "conflict",
          "system_archive_lineage_unconfirmed",
        );
    }
  }
  private async verifyBlankArchiveRoot(
    owner: string,
    version: StoredDiskVersion,
    targetRef: string,
    proof?: RegistryClosureProof,
    operationId?: string,
    targetReplicaId?: string,
  ): Promise<void> {
    if (
      operationId &&
      targetReplicaId &&
      (await vmArchiveLineageMatches(
        this.db,
        {
          ownerId: owner,
          operationId,
          versionId: version.view.versionId,
          targetReplicaId,
          targetRef,
        },
        version,
        proof?.root,
        proof?.objects,
        !!proof,
      ))
    )
      return;
    if (!version.digests.includes("blank:workspace")) return;
    const rows = await this.db.all<{ evidence_json: string }>(
      `WITH RECURSIVE parents(id) AS (
      SELECT parent_id FROM checkout_storage_parents WHERE owner_id=? AND child_id=?
      UNION SELECT p.parent_id FROM checkout_storage_parents p JOIN parents a ON a.id=p.child_id WHERE p.owner_id=?
      ) SELECT r.evidence_json FROM parents p JOIN checkout_storage_versions v ON v.owner_id=? AND v.id=p.id
      JOIN checkout_storage_replicas seed ON seed.owner_id=v.owner_id AND seed.version_id=v.id AND seed.location_ref='blank:workspace'
      JOIN checkout_storage_replicas r ON r.owner_id=v.owner_id AND r.version_id=v.id AND r.kind='registry' AND r.location_ref=?
      WHERE json_extract(seed.evidence_json,'$.kind')='logical_blank_seed' AND json_extract(r.evidence_json,'$.root.source')='artifact'`,
      [owner, version.view.versionId, owner, owner, targetRef],
    );
    if (
      !rows.some((row) => {
        const original = RegistryClosureProofSchema.parse(
          parse(row.evidence_json),
        );
        return (
          !proof ||
          original.objects.every((x) =>
            proof.objects.some((y) => json(x) === json(y)),
          )
        );
      })
    )
      throw new CheckoutStorageError(
        "conflict",
        "blank_archive_parent_unverified",
      );
  }
  /** Attach a native-verified logical blank artifact to its immutable owner seed at the exact planned Registry target. */
  async registerBlankArchiveParent(
    owner: string,
    operationId: string,
    seedVersionId: string,
    seedReplicaId: string,
    targetRef: string,
    proof: RegistryClosureProof,
  ): Promise<void> {
    const operation = await this.operation(owner, operationId);
    if (
      operation.kind !== "archive" ||
      operation.state === "completed" ||
      !targetRef
    )
      throw new CheckoutStorageError(
        "conflict",
        "blank_archive_authority_changed",
      );
    const evidence = RegistryClosureProofSchema.parse(proof);
    const version = await this.version(owner, seedVersionId);
    if (
      version.view.kind !== "workspace" ||
      version.view.parentVersionIds.length ||
      version.view.logicalBytes !== 0 ||
      !version.digests.every((d) => d === "blank:workspace") ||
      seedReplicaId !== seedVersionId ||
      evidence.operationId !== operationId ||
      evidence.root.source !== "artifact"
    )
      throw new CheckoutStorageError(
        "conflict",
        "blank_archive_witness_mismatch",
      );
    const source = await this.db.get<{ evidence_json: string }>(
      "SELECT evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND version_id=? AND kind='local' AND location_ref='blank:workspace'",
      [owner, seedReplicaId, seedVersionId],
    );
    if (
      !source ||
      (parse(source.evidence_json) as { kind?: unknown }).kind !==
        "logical_blank_seed"
    )
      throw new CheckoutStorageError(
        "conflict",
        "blank_archive_witness_missing",
      );
    await this.publishArchiveAncestor(
      owner,
      operationId,
      seedVersionId,
      seedReplicaId,
      targetRef,
      evidence,
      "blank",
    );
  }
  /** Registers a verified receiver closure for an ancestor, not a new consumer resource. */
  async registerAncestorArchiveParent(
    owner: string,
    operationId: string,
    versionId: string,
    sourceReplicaId: string,
    targetRef: string,
    proof: RegistryClosureProof,
  ): Promise<void> {
    const operation = await this.operation(owner, operationId);
    if (
      operation.kind !== "archive" ||
      operation.plan_json !== null ||
      !["pending", "partial"].includes(operation.state) ||
      !targetRef
    )
      throw new CheckoutStorageError(
        "conflict",
        "archive_ancestor_authority_changed",
      );
    const evidence = RegistryClosureProofSchema.parse(proof),
      version = await this.version(owner, versionId);
    if (
      version.view.kind !== "workspace" ||
      evidence.operationId !== operationId ||
      evidence.root.source === "snapshot"
    )
      throw new CheckoutStorageError(
        "conflict",
        "archive_ancestor_proof_mismatch",
      );
    const source = await this.db.get<ReplicaRow>(
      "SELECT * FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND version_id=?",
      [owner, sourceReplicaId, versionId],
    );
    if (!source)
      throw new CheckoutStorageError(
        "conflict",
        "archive_ancestor_source_missing",
      );
    if (source.kind === "registry") {
      const prior = RegistryClosureProofSchema.parse(
        parse(source.evidence_json),
      );
      if (
        json(prior.root) !== json(evidence.root) ||
        prior.objects.length !== evidence.objects.length ||
        prior.objects.some(
          (o) => !evidence.objects.some((x) => json(x) === json(o)),
        )
      )
        throw new CheckoutStorageError(
          "conflict",
          "archive_ancestor_proof_mismatch",
        );
    } else {
      const local = parse(source.evidence_json) as LocalCapturedReplica;
      if (
        local.replicaId !== sourceReplicaId ||
        local.locationRef !== source.location_ref ||
        !local.releaseAuthority ||
        evidence.root.source !== "delta"
      )
        throw new CheckoutStorageError(
          "conflict",
          "archive_ancestor_source_missing",
        );
    }
    if (
      !version.digests
        .filter((d) => !d.startsWith("local:") && d !== "blank:workspace")
        .every((d) => evidence.objects.some((o) => o.digest === d))
    )
      throw new CheckoutStorageError("conflict", "archive_closure_incomplete");
    if (version.view.parentVersionIds.length)
      await this.verifyBlankArchiveRoot(owner, version, targetRef, evidence);
    await this.publishArchiveAncestor(
      owner,
      operationId,
      versionId,
      sourceReplicaId,
      targetRef,
      evidence,
      source.kind,
      source.evidence_json,
    );
  }
  private async publishArchiveAncestor(
    owner: string,
    operationId: string,
    versionId: string,
    sourceReplicaId: string,
    targetRef: string,
    evidence: RegistryClosureProof,
    kind: "blank" | "local" | "registry",
    sourceEvidence?: string,
  ): Promise<void> {
    const scope = `WITH RECURSIVE ancestors(id) AS (
       SELECT p.parent_id FROM checkout_storage_parents p JOIN checkout_storage_pins pin ON pin.owner_id=p.owner_id AND pin.version_id=p.child_id AND pin.pin_id=?
       JOIN checkout_storage_operations o ON o.owner_id=pin.owner_id AND o.id=pin.pin_id
       WHERE p.owner_id=? AND o.kind='archive' AND o.plan_json IS NULL AND o.state IN ('pending','partial')
         AND p.child_id IN (SELECT value FROM json_each(o.request_json,'$.versionIds'))
       UNION SELECT p.parent_id FROM checkout_storage_parents p JOIN ancestors a ON a.id=p.child_id WHERE p.owner_id=?
     )`;
    const predicate = ` EXISTS(SELECT 1 FROM ancestors WHERE id=?)
       AND EXISTS(SELECT 1 FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.id=? AND r.version_id=?
        AND r.kind=? AND (? IS NULL OR r.evidence_json=?)
        AND (?<>'blank' OR (r.location_ref='blank:workspace' AND json_extract(r.evidence_json,'$.kind')='logical_blank_seed'))
        AND (?<>'local' OR EXISTS(SELECT 1 FROM checkout_storage_operations s JOIN checkout_storage_return_confirmations f
          ON f.owner_id=s.owner_id AND f.save_operation_id=s.id AND f.released_at_ms IS NOT NULL
          WHERE s.owner_id=r.owner_id AND s.kind='save' AND s.state='completed'
            AND s.id=json_extract(r.evidence_json,'$.releaseAuthority.saveFence.operationId')))
        AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas g WHERE g.owner_id=r.owner_id AND g.replica_id=r.id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions e WHERE e.owner_id=r.owner_id AND e.replica_id=r.id))
       AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims WHERE owner_id=? AND version_id=?)`;
    const args = [
      operationId,
      owner,
      owner,
      versionId,
      owner,
      sourceReplicaId,
      versionId,
      kind === "blank" ? "local" : kind,
      sourceEvidence ?? null,
      sourceEvidence ?? null,
      kind,
      kind,
      owner,
      versionId,
    ];
    const allowed = await this.db.get(
      scope + " SELECT 1 WHERE " + predicate,
      args,
    );
    if (!allowed)
      throw new CheckoutStorageError(
        "conflict",
        kind === "blank"
          ? "blank_archive_parent_unbound"
          : "archive_ancestor_unbound",
      );
    const result = await this.db.run(
      scope +
        " INSERT INTO checkout_storage_replicas(owner_id,id,version_id,kind,location_ref,evidence_json) SELECT ?,?,?,'registry',?,? WHERE " +
        predicate +
        " AND NOT EXISTS(SELECT 1 FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND kind='registry' AND location_ref=?)",
      [
        ...args.slice(0, 3),
        owner,
        evidence.replicaId,
        versionId,
        targetRef,
        json(evidence),
        ...args.slice(3),
        owner,
        versionId,
        targetRef,
      ],
    );
    if (result.changes === 0n) {
      const existing = await this.db.get<{ evidence_json: string }>(
        scope +
          " SELECT r.evidence_json FROM checkout_storage_replicas r WHERE " +
          predicate +
          " AND r.owner_id=? AND r.version_id=? AND r.kind='registry' AND r.location_ref=?",
        [...args, owner, versionId, targetRef],
      );
      if (!existing)
        throw new CheckoutStorageError(
          "conflict",
          "archive_ancestor_authority_changed",
        );
      const prior = RegistryClosureProofSchema.parse(
        parse(existing.evidence_json),
      );
      if (
        json(prior.root) !== json(evidence.root) ||
        prior.objects.length !== evidence.objects.length ||
        prior.objects.some(
          (o) => !evidence.objects.some((x) => json(x) === json(o)),
        )
      )
        throw new CheckoutStorageError(
          "conflict",
          "archive_ancestor_proof_mismatch",
        );
    }
  }
  /** Finds an authorized retained group not yet assigned an immutable transfer plan. */
  async nextArchivePlanningGroup(
    dueBefore: string,
    excluded: readonly string[] = [],
  ): Promise<ArchivePlanningGroup | undefined> {
    const rows = await this.db.all<OperationRow & { owner_id: string }>(
      "SELECT * FROM checkout_storage_operations WHERE kind='archive' AND plan_json IS NULL AND state<>'completed' AND state<>'failed' AND (state='pending' OR updated_at<=?) ORDER BY updated_at,id",
      [dueBefore],
    );
    const row = rows.find(
      (value) => !excluded.includes(json([value.owner_id, value.id])),
    );
    if (!row) return undefined;
    const request = parse(row.request_json) as ArchiveRequest;
    return {
      ownerId: row.owner_id,
      operationId: row.id,
      versions: await Promise.all(
        request.versionIds.map(async (versionId) => ({
          versionId,
          sources: await this.sources(row.owner_id, versionId),
        })),
      ),
    };
  }
  /** The worker freezes the whole group and every exact source/target before any transfer. */
  async bindArchiveQueue(
    owner: string,
    id: string,
    targets: readonly ArchiveQueueTarget[],
  ): Promise<void> {
    const op = await this.operation(owner, id);
    if (op.kind !== "archive") throw new CheckoutStorageError("not_found");
    const request = parse(op.request_json) as ArchiveRequest;
    if (
      targets.length !== request.versionIds.length ||
      new Set(targets.map((x) => x.versionId)).size !== targets.length ||
      new Set(targets.map((x) => x.replicaId)).size !== targets.length ||
      targets.some(
        (x) => !request.versionIds.includes(x.versionId) || !x.locationRef,
      )
    )
      throw new CheckoutStorageError("conflict", "archive_plan_mismatch");
    const exact = targets
      .map((t) => {
        const root = RegistryObjectRefSchema.parse(t.root),
          objects = t.objects.map((x) => RegistryObjectRefSchema.parse(x));
        const names = objects.map((x) => x.source + "/" + x.digest);
        if (
          new Set(names).size !== names.length ||
          !objects.some((x) => json(x) === json(root))
        )
          throw new CheckoutStorageError(
            "conflict",
            "archive_closure_incomplete",
          );
        return { ...t, root, objects };
      })
      .sort((a, b) => a.versionId.localeCompare(b.versionId));
    const plan = exact.map(({ versionId, replicaId, locationRef, root }) => ({
      versionId,
      replicaId,
      locationRef,
      root,
    }));
    for (const target of exact) {
      const version = await this.version(owner, target.versionId);
      await this.verifyArchiveDigests(
        owner,
        id,
        version,
        target.replicaId,
        target.locationRef,
        target.root,
        target.objects,
        false,
      );
      await this.verifyBlankArchiveRoot(
        owner,
        version,
        target.locationRef,
        undefined,
        id,
        target.replicaId,
      );
    }
    if (op.plan_json) {
      const original = await this.db.all<{ target_json: string }>(
        "SELECT target_json FROM checkout_storage_archive_targets WHERE owner_id=? AND operation_id=? ORDER BY version_id",
        [owner, id],
      );
      if (
        op.plan_json !== json(plan) ||
        json(original.map((x) => parse(x.target_json))) !== json(exact)
      )
        throw new CheckoutStorageError(
          "conflict",
          "archive_queue_plan_mismatch",
        );
      return;
    }
    await this.db.batchTransaction([
      stmt(
        "UPDATE checkout_storage_operations SET plan_json=?,state='running',reason=NULL,updated_at=? WHERE owner_id=? AND id=? AND plan_json IS NULL AND state<>'completed'",
        [json(plan), this.clock(), owner, id],
      ),
      ...exact.map((t) =>
        stmt(
          "INSERT INTO checkout_storage_archive_targets(owner_id,operation_id,version_id,replica_id,source_ref,target_ref,target_json) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.id=? AND r.version_id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas d WHERE d.owner_id=r.owner_id AND d.replica_id=r.id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions e WHERE e.owner_id=r.owner_id AND e.replica_id=r.id))",
          [
            owner,
            id,
            t.versionId,
            t.replicaId,
            t.sourceRef,
            t.locationRef,
            json(t),
            owner,
            t.sourceRef,
            t.versionId,
          ],
        ),
      ),
    ]);
  }
  /** Claims one exact missing replica, leaving already verified siblings untouched. */
  async claimArchiveQueue(
    at: number,
    claimMs: number,
  ): Promise<ArchiveQueueClaim | undefined> {
    const where =
      " t.proof_json IS NULL AND t.retry_at_ms<=? AND (t.claim_id IS NULL OR t.claim_until_ms<=?) ";
    const row = await this.db.get<ArchiveQueueRow>(
      "SELECT t.* FROM checkout_storage_archive_targets t JOIN checkout_storage_operations o ON o.owner_id=t.owner_id AND o.id=t.operation_id WHERE" +
        where +
        " AND o.state<>'completed' ORDER BY t.retry_at_ms,t.operation_id,t.replica_id LIMIT 1",
      [at, at],
    );
    if (!row) return undefined;
    const target = parse(row.target_json) as ArchiveQueueTarget,
      claimId = this.makeId();
    const updated = await this.db.run(
      "UPDATE checkout_storage_archive_targets AS t SET claim_id=?,claim_until_ms=? WHERE owner_id=? AND operation_id=? AND replica_id=? AND" +
        where,
      [
        claimId,
        at + claimMs,
        row.owner_id,
        row.operation_id,
        target.replicaId,
        at,
        at,
      ],
    );
    if (updated.changes !== 1n) return undefined;
    return {
      ...target,
      ownerId: row.owner_id,
      authorizationDomainId: row.owner_id,
      operationId: row.operation_id,
      claimId,
      targetRef: target.locationRef,
    };
  }
  async renewArchiveQueue(
    work: ArchiveQueueClaim,
    at: number,
    claimMs: number,
  ): Promise<boolean> {
    const result = await this.db.run(
      "UPDATE checkout_storage_archive_targets SET claim_until_ms=? WHERE owner_id=? AND operation_id=? AND replica_id=? AND claim_id=? AND proof_json IS NULL AND claim_until_ms>?",
      [
        at + claimMs,
        work.ownerId,
        work.operationId,
        work.replicaId,
        work.claimId,
        at,
      ],
    );
    return result.changes === 1n;
  }
  /** Resolves only the original queued source, never an arbitrary retained native path. */
  async archiveQueueSource(
    operationId: string,
    sourceRef: string,
    at = Date.now(),
  ): Promise<{
    ownerId: string;
    versionId: string;
    targetRef: string;
    sources: readonly StorageContentSource[];
  }> {
    const rows = await this.db.all<ArchiveQueueRow>(
      "SELECT t.* FROM checkout_storage_archive_targets t JOIN checkout_storage_operations o ON o.owner_id=t.owner_id AND o.id=t.operation_id WHERE t.operation_id=? AND t.source_ref=? AND o.state<>'completed' AND t.proof_json IS NULL AND t.claim_id IS NOT NULL AND t.claim_until_ms>?",
      [operationId, sourceRef, at],
    );
    if (rows.length !== 1) throw new CheckoutStorageError("not_found");
    const row = rows[0]!,
      target = parse(row.target_json) as ArchiveQueueTarget,
      sources = await this.sources(row.owner_id, target.versionId);
    if (
      !sources.some(
        (s) =>
          s.version.view.versionId === target.versionId &&
          s.replicas.some((r) => r.id === sourceRef),
      )
    )
      throw new CheckoutStorageError(
        "storage_unavailable",
        "archive_source_unavailable",
      );
    return {
      ownerId: row.owner_id,
      versionId: target.versionId,
      targetRef: target.locationRef,
      sources,
    };
  }
  async deferArchiveQueue(
    work: ArchiveQueueClaim,
    retryAt: number,
  ): Promise<void> {
    await this.db.batchTransaction([
      stmt(
        "UPDATE checkout_storage_archive_targets SET claim_id=NULL,claim_until_ms=NULL,retry_at_ms=? WHERE owner_id=? AND operation_id=? AND replica_id=? AND claim_id=? AND proof_json IS NULL",
        [retryAt, work.ownerId, work.operationId, work.replicaId, work.claimId],
      ),
      stmt(
        "UPDATE checkout_storage_operations SET state='partial',reason='archive_replica_unconfirmed',updated_at=? WHERE owner_id=? AND id=? AND state<>'completed'",
        [this.clock(), work.ownerId, work.operationId],
      ),
    ]);
  }
  /** Commits only the original receiver proof using the current durable fence. */
  async completeArchiveQueue(
    work: ArchiveQueueClaim,
    proof: RegistryClosureProof,
    at: number,
  ): Promise<void> {
    const row = await this.db.get<ArchiveQueueRow>(
      "SELECT * FROM checkout_storage_archive_targets WHERE owner_id=? AND operation_id=? AND replica_id=?",
      [work.ownerId, work.operationId, work.replicaId],
    );
    if (!row) throw new CheckoutStorageError("not_found");
    const target = parse(row.target_json) as ArchiveQueueTarget;
    const evidence = RegistryClosureProofSchema.parse(proof);
    if (
      evidence.operationId !== work.operationId ||
      evidence.replicaId !== target.replicaId ||
      json(evidence.root) !== json(target.root) ||
      target.objects.some(
        (x) => !evidence.objects.some((y) => json(x) === json(y)),
      )
    )
      throw new CheckoutStorageError("conflict", "archive_proof_mismatch");
    const version = await this.version(work.ownerId, target.versionId);
    await this.verifyArchiveDigests(
      work.ownerId,
      work.operationId,
      version,
      target.replicaId,
      target.locationRef,
      evidence.root,
      evidence.objects,
      true,
    );
    await this.verifyBlankArchiveRoot(
      work.ownerId,
      version,
      target.locationRef,
      evidence,
      work.operationId,
      target.replicaId,
    );
    if (row.proof_json !== null) {
      if (row.proof_json !== json(evidence))
        throw new CheckoutStorageError("conflict", "archive_proof_mismatch");
    } else {
      const result = await this.db.run(
        "UPDATE checkout_storage_archive_targets SET proof_json=?,claim_id=NULL,claim_until_ms=NULL WHERE owner_id=? AND operation_id=? AND replica_id=? AND claim_id=? AND proof_json IS NULL AND claim_until_ms>?",
        [
          json(evidence),
          work.ownerId,
          work.operationId,
          work.replicaId,
          work.claimId,
          at,
        ],
      );
      if (result.changes !== 1n)
        throw new CheckoutStorageError("conflict", "archive_claim_expired");
    }
    await this.settleArchiveQueueGroup(work.ownerId, work.operationId);
  }
  /** Recovery after a crash between the final proof and whole-group settlement. */
  async settleReadyArchiveQueue(): Promise<boolean> {
    const row = await this.db.get<{ owner_id: string; operation_id: string }>(
      "SELECT t.owner_id,t.operation_id FROM checkout_storage_archive_targets t JOIN checkout_storage_operations o ON o.owner_id=t.owner_id AND o.id=t.operation_id WHERE o.state<>'completed' GROUP BY t.owner_id,t.operation_id HAVING SUM(CASE WHEN t.proof_json IS NULL THEN 1 ELSE 0 END)=0 ORDER BY t.operation_id LIMIT 1",
      [],
    );
    if (!row) return false;
    return this.settleArchiveQueueGroup(row.owner_id, row.operation_id);
  }
  private async settleArchiveQueueGroup(
    owner: string,
    id: string,
  ): Promise<boolean> {
    const rows = await this.db.all<ArchiveQueueRow>(
      "SELECT * FROM checkout_storage_archive_targets WHERE owner_id=? AND operation_id=? ORDER BY replica_id",
      [owner, id],
    );
    if (!rows.length || rows.some((row) => row.proof_json === null))
      return false;
    const targets = rows.map((row) => ({
      ...(parse(row.target_json) as ArchiveQueueTarget),
      proof: RegistryClosureProofSchema.parse(parse(row.proof_json!)),
    }));
    try {
      await this.completeArchive(owner, id, targets);
    } catch (error) {
      if ((await this.getOperation(owner, id)).state !== "completed")
        throw error;
    }
    return true;
  }
  async archiveQueueProgress(
    owner: string,
    id: string,
  ): Promise<{ total: number; verified: number; claimed: number }> {
    const op = await this.operation(owner, id);
    if (op.kind !== "archive") throw new CheckoutStorageError("not_found");
    const row = await this.db.get<{
      total: number;
      verified: number;
      claimed: number;
    }>(
      "SELECT COUNT(*) total, SUM(proof_json IS NOT NULL) verified, SUM(claim_id IS NOT NULL) claimed FROM checkout_storage_archive_targets WHERE owner_id=? AND operation_id=?",
      [owner, id],
    );
    return {
      total: Number(row?.total ?? 0),
      verified: Number(row?.verified ?? 0),
      claimed: Number(row?.claimed ?? 0),
    };
  }
  async retry(owner: string, id: string): Promise<StorageOperationView> {
    const op = await this.operation(owner, id);
    if (
      op.state === "completed" ||
      op.state === "pending" ||
      op.state === "running"
    )
      return opView(op);
    if (op.state === "failed")
      throw new CheckoutStorageError(
        "conflict",
        "failed_operation_requires_reconciliation",
      );
    // Retain original partial/unknown evidence and identity; the worker must reconcile it.
    return opView(op);
  }
  /** Durable pending claims also remain discoverable after process restart. */
  async pendingNativeReclaims(owner: string): Promise<readonly string[]> {
    return (
      await this.db.all<{ version_id: string }>(
        "SELECT version_id FROM checkout_storage_reclaim_claims WHERE owner_id=? AND receipt_json IS NULL ORDER BY id",
        [owner],
      )
    ).map((r) => r.version_id);
  }
  async pendingNativeCheckpoints(owner: string): Promise<readonly string[]> {
    return (
      await this.db.all<{ id: string }>(
        "SELECT n.id FROM checkout_storage_checkpoints n WHERE n.owner_id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_retired_checkpoints r WHERE r.owner_id=n.owner_id AND r.checkpoint_id=n.id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_checkpoint_claims c WHERE c.owner_id=n.owner_id AND c.checkout_id=n.checkout_id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_references r WHERE r.owner_id=n.owner_id AND r.kind='checkout' AND r.resource_id=n.checkout_id AND r.released_at IS NULL) ORDER BY n.id",
        [owner],
      )
    ).map((r) => r.id);
  }
  private shareReclaim(
    key: string,
    work: () => Promise<boolean>,
  ): Promise<boolean> {
    const active = this.reclaimInFlight.get(key);
    if (active) return active;
    const task = work().finally(() => this.reclaimInFlight.delete(key));
    this.reclaimInFlight.set(key, task);
    return task;
  }
  private async nativeGrant(
    owner: string,
    target: StorageReclaimGrant["target"],
    claimId: string,
    replicaId: string,
    locationRef: string,
    origin: StorageReleaseAuthority,
    guard: Statement,
  ): Promise<StorageReclaimGrant> {
    const find = () =>
      this.db.get<NativeGrantRow>(
        "SELECT grant_json,proof_json FROM checkout_storage_native_reclaim_grants WHERE owner_id=? AND target_kind=? AND replica_id=?",
        [owner, target.kind, replicaId],
      );
    let row = await find();
    if (!row) {
      const grant: StorageReclaimGrant = {
        grantId: this.makeId(),
        ownerId: owner,
        claimId,
        target,
        replicaId,
        locationRef,
        origin,
      };
      try {
        await this.db.batchTransaction([
          guard,
          stmt(
            "INSERT INTO checkout_storage_native_reclaim_grants(owner_id,target_kind,target_id,replica_id,grant_id,grant_json) VALUES(?,?,?,?,?,?)",
            [
              owner,
              target.kind,
              target.id,
              replicaId,
              grant.grantId,
              json(grant),
            ],
          ),
        ]);
      } catch (error) {
        row = await find();
        if (!row) throw error;
      }
      if (!row) return grant;
    }
    const grant = parse(row.grant_json) as StorageReclaimGrant;
    if (
      json({
        ...grant,
        ownerId: owner,
        target,
        claimId,
        replicaId,
        locationRef,
        origin,
      }) !== row.grant_json
    )
      throw new CheckoutStorageError(
        "conflict",
        "native_reclaim_grant_mismatch",
      );
    return grant;
  }
  private async reconcileNativeGrant(
    grant: StorageReclaimGrant,
    port: StorageReclaimPort,
  ): Promise<string | undefined> {
    const find = () =>
      this.db.get<NativeGrantRow>(
        "SELECT grant_json,proof_json FROM checkout_storage_native_reclaim_grants WHERE owner_id=? AND grant_id=?",
        [grant.ownerId, grant.grantId],
      );
    const row = await find();
    if (!row || row.grant_json !== json(grant))
      throw new CheckoutStorageError(
        "conflict",
        "native_reclaim_grant_mismatch",
      );
    if (row.proof_json)
      return (
        parse(row.proof_json) as Extract<
          StorageReclaimOutcome,
          { kind: "absent" }
        >
      ).evidenceId;
    const proof = await port.reconcile(grant);
    if (proof.kind !== "absent") return undefined;
    if (!proof.evidenceId || json(proof.grant) !== json(grant))
      throw new CheckoutStorageError(
        "conflict",
        "native_reclaim_proof_mismatch",
      );
    try {
      await this.db.batchTransaction([
        stmt(
          "UPDATE checkout_storage_native_reclaim_grants SET proof_json=? WHERE owner_id=? AND grant_id=? AND grant_json=? AND proof_json IS NULL",
          [json(proof), grant.ownerId, grant.grantId, json(grant)],
        ),
      ]);
    } catch (error) {
      if ((await find())?.proof_json !== json(proof)) throw error;
    }
    return proof.evidenceId;
  }
  /** Native replicas may be reclaimed only by a durable Storage-owned grant. Unsupported
   * receivers, transport loss or Registry dependencies remain pending and charged. */
  reconcileNativeVersionReclaim(
    owner: string,
    versionId: string,
    port: StorageReclaimPort,
    registry?: RegistryReclaimPort,
  ): Promise<boolean> {
    return this.shareReclaim(json([owner, "version", versionId]), async () => {
      const plan = await this.claimReclaim(owner, versionId);
      const existing = await this.db.get<ReclaimRow>(
        "SELECT id,plan_json,receipt_json FROM checkout_storage_reclaim_claims WHERE owner_id=? AND id=?",
        [owner, plan.id],
      );
      if (existing?.receipt_json) return true;
      const proofs: ReclaimProof[] = [];
      for (const replica of plan.replicas) {
        if (replica.kind === "registry") {
          if (registry) {
            const proof = await this.reconcileRegistryReplica(
              owner,
              plan,
              replica,
              registry,
            );
            if (proof) proofs.push(proof);
          }
          continue;
        }
        const row = await this.db.get<ReplicaRow>(
          "SELECT * FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND id=?",
          [owner, versionId, replica.replicaId],
        );
        if (!row || row.location_ref !== replica.locationRef)
          throw new CheckoutStorageError(
            "conflict",
            "native_reclaim_replica_mismatch",
          );
        const evidence = parse(row.evidence_json) as LocalCapturedReplica;
        if (await this.isLogicalBlankSeed(owner, versionId, row)) {
          proofs.push({
            ...replica,
            evidenceId: replica.replicaId,
            disposition: "detached",
          });
          continue;
        }
        if (
          !evidence.releaseAuthority ||
          !(await port.verifyReleased(owner, evidence.releaseAuthority))
        )
          continue;
        const grant = await this.nativeGrant(
          owner,
          { kind: "version", id: versionId },
          plan.id,
          replica.replicaId,
          replica.locationRef,
          evidence.releaseAuthority,
          stmt(
            "UPDATE checkout_storage_reclaim_claims SET plan_json=plan_json WHERE owner_id=? AND id=? AND version_id=? AND receipt_json IS NULL",
            [owner, plan.id, versionId],
          ),
        );
        const evidenceId = await this.reconcileNativeGrant(grant, port);
        if (evidenceId)
          proofs.push({ ...replica, evidenceId, verifiedAbsent: true });
      }
      if (proofs.length !== plan.replicas.length) return false;
      await this.completeReclaim(owner, plan.id, proofs);
      return true;
    });
  }
  private async isLogicalBlankSeed(
    owner: string,
    versionId: string,
    row: ReplicaRow,
  ): Promise<boolean> {
    if (
      row.kind !== "local" ||
      row.location_ref !== "blank:workspace" ||
      row.id !== versionId
    )
      return false;
    const version = await this.version(owner, versionId),
      view = version.view;
    if (
      view.kind !== "workspace" ||
      view.parentVersionIds.length ||
      view.logicalBytes !== 0 ||
      version.chargedBytes !== 0 ||
      !version.digests.every((d) => d === "blank:workspace")
    )
      return false;
    const seed = parse(row.evidence_json) as Record<string, unknown>;
    return (
      seed.kind === "logical_blank_seed" &&
      seed.replicaId === row.id &&
      seed.locationRef === row.location_ref &&
      seed.versionId === versionId &&
      seed.slotId === view.slotId
    );
  }
  /** Exact per-replica Registry disposition, persisted before final version accounting. */
  async reconcileRegistryReplica(
    owner: string,
    plan: ReclaimPlan,
    replica: ReclaimReplica,
    registry: RegistryReclaimPort,
  ): Promise<ReclaimProof | undefined> {
    if (
      replica.kind !== "registry" ||
      !plan.replicas.some((r) => json(r) === json(replica))
    )
      throw new CheckoutStorageError(
        "conflict",
        "registry_reclaim_authority_mismatch",
      );
    const result = await reconcileRegistryReclaim(
      this.db,
      {
        ownerId: owner,
        versionId: plan.versionId,
        replicaId: replica.replicaId,
        claimId: plan.id,
        targetRef: replica.locationRef,
      },
      registry,
      this.makeId,
    );
    if (!result) return undefined;
    return result.kind === "detached"
      ? { ...replica, evidenceId: result.evidenceId, disposition: "detached" }
      : { ...replica, evidenceId: result.evidenceId, verifiedAbsent: true };
  }
  /** Internal capacity policy only: no automatic eviction without an actual Registry restore qualification port. */
  reconcileLocalReplicaEviction(
    owner: string,
    versionId: string,
    replicaId: string,
    port: StorageLocalEvictionPort,
  ): Promise<boolean> {
    return this.shareReclaim(json([owner, "local-eviction", replicaId]), () =>
      reconcileLocalEviction(
        this.db,
        owner,
        versionId,
        replicaId,
        port,
        this.makeId,
      ),
    );
  }
  /** A checkpoint has a separate durable grant, native absence and charge. */
  reconcileNativeCheckpointReclaim(
    owner: string,
    checkpointId: string,
    port: StorageReclaimPort,
  ): Promise<boolean> {
    return this.shareReclaim(
      json([owner, "checkpoint", checkpointId]),
      async () => {
        const row = await this.db.get<{
          value_json: string;
          checkout_id: string;
          authority_id: string;
          native_id: string;
        }>(
          "SELECT value_json,checkout_id,authority_id,native_id FROM checkout_storage_checkpoints WHERE owner_id=? AND id=?",
          [owner, checkpointId],
        );
        if (!row) throw new CheckoutStorageError("not_found");
        if (
          await this.db.get(
            "SELECT 1 FROM checkout_storage_retired_checkpoints WHERE owner_id=? AND checkpoint_id=?",
            [owner, checkpointId],
          )
        )
          return true;
        const native = parse(row.value_json) as NativeCaptureLocation;
        if (
          !native.releaseAuthority ||
          !native.checkpointStorage ||
          !(await port.verifyReleased(owner, native.releaseAuthority))
        )
          return false;
        const grant = await this.nativeGrant(
          owner,
          { kind: "checkpoint", id: checkpointId },
          checkpointId,
          checkpointId,
          native.checkpointStorage.locationRef,
          native.releaseAuthority,
          stmt(
            "UPDATE checkout_storage_checkpoints SET value_json=value_json WHERE owner_id=? AND id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_checkpoint_claims c WHERE c.owner_id=checkout_storage_checkpoints.owner_id AND c.checkout_id=checkout_storage_checkpoints.checkout_id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_references r WHERE r.owner_id=checkout_storage_checkpoints.owner_id AND r.kind='checkout' AND r.resource_id=checkout_storage_checkpoints.checkout_id AND r.released_at IS NULL) AND NOT EXISTS(SELECT 1 FROM checkout_storage_retired_checkpoints r WHERE r.owner_id=checkout_storage_checkpoints.owner_id AND r.checkpoint_id=checkout_storage_checkpoints.id)",
            [owner, checkpointId],
          ),
        );
        const evidenceId = await this.reconcileNativeGrant(grant, port);
        if (!evidenceId) return false;
        await this.retireCheckpoint(owner, {
          checkpointId,
          identityAuthorityId: row.authority_id,
          nativeIdentityId: row.native_id,
          locationRef: grant.locationRef,
          evidenceId,
          verifiedAbsent: true,
        });
        return true;
      },
    );
  }
  /** Retained execution protects its disk group until its original native identity is verified absent. */
  async retireCheckpoint(
    owner: string,
    proof: CheckpointReclaimProof,
  ): Promise<void> {
    if (proof.verifiedAbsent !== true || !proof.evidenceId)
      throw new CheckoutStorageError("conflict");
    const nativeRow = await this.db.get<{ value_json: string }>(
      "SELECT value_json FROM checkout_storage_checkpoints WHERE owner_id=? AND id=?",
      [owner, proof.checkpointId],
    );
    if (
      nativeRow &&
      (parse(nativeRow.value_json) as NativeCaptureLocation).releaseAuthority
    ) {
      const grantRow = await this.db.get<NativeGrantRow>(
        "SELECT grant_json,proof_json FROM checkout_storage_native_reclaim_grants WHERE owner_id=? AND target_kind='checkpoint' AND replica_id=?",
        [owner, proof.checkpointId],
      );
      if (
        !grantRow?.proof_json ||
        (
          parse(grantRow.proof_json) as Extract<
            StorageReclaimOutcome,
            { kind: "absent" }
          >
        ).evidenceId !== proof.evidenceId
      )
        throw new CheckoutStorageError(
          "conflict",
          "native_reclaim_proof_required",
        );
    }
    const prior = await this.db.get<{ evidence_json: string }>(
      "SELECT evidence_json FROM checkout_storage_retired_checkpoints WHERE owner_id=? AND checkpoint_id=?",
      [owner, proof.checkpointId],
    );
    if (prior) {
      if (prior.evidence_json !== json(proof))
        throw new CheckoutStorageError("conflict");
      return;
    }
    await this.db.batchTransaction([
      stmt(
        "INSERT INTO checkout_storage_retired_checkpoints(owner_id,checkpoint_id,evidence_json) SELECT n.owner_id,n.id,? FROM checkout_storage_checkpoints n WHERE n.owner_id=? AND n.id=? AND n.authority_id=? AND n.native_id=? AND json_extract(n.value_json,'$.checkpointStorage.locationRef')=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_checkpoint_claims c WHERE c.owner_id=n.owner_id AND c.checkout_id=n.checkout_id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_references r WHERE r.owner_id=n.owner_id AND r.kind='checkout' AND r.resource_id=n.checkout_id AND r.released_at IS NULL)",
        [
          json(proof),
          owner,
          proof.checkpointId,
          proof.identityAuthorityId,
          proof.nativeIdentityId,
          proof.locationRef,
        ],
      ),
    ]);
  }
  /** Only invisible versions whose descendants have already been reclaimed are eligible. */
  async reclaimableVersions(
    owner: string,
    limit = 50,
  ): Promise<readonly string[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new CheckoutStorageError("conflict");
    const rows = await this.db.all<{ id: string }>(
      live +
        " SELECT v.id FROM checkout_storage_versions v WHERE v.owner_id=? AND v.id NOT IN (SELECT id FROM live) AND " +
        noContentReadPin +
        " AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions e WHERE e.owner_id=v.owner_id AND e.version_id=v.id AND e.proof_json IS NULL) AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims g WHERE g.owner_id=v.owner_id AND g.version_id=v.id) AND EXISTS(SELECT 1 FROM checkout_storage_replicas r WHERE r.owner_id=v.owner_id AND r.version_id=v.id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_parents p JOIN checkout_storage_replicas r ON r.owner_id=p.owner_id AND r.version_id=p.child_id WHERE p.owner_id=v.owner_id AND p.parent_id=v.id AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas d WHERE d.owner_id=r.owner_id AND d.replica_id=r.id)) ORDER BY v.id LIMIT ?",
      [...liveArgs(owner), owner, limit],
    );
    return rows.map((r) => r.id);
  }
  /** Persist the exact per-replica destruction plan before any external effect. */
  async claimReclaim(owner: string, versionId: string): Promise<ReclaimPlan> {
    const prior = await this.db.get<ReclaimRow>(
      "SELECT id,plan_json,receipt_json FROM checkout_storage_reclaim_claims WHERE owner_id=? AND version_id=?",
      [owner, versionId],
    );
    if (prior) return parse(prior.plan_json) as ReclaimPlan;
    const rows = await this.db.all<ReplicaRow>(
      "SELECT * FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas d WHERE d.owner_id=checkout_storage_replicas.owner_id AND d.replica_id=checkout_storage_replicas.id) ORDER BY id",
      [owner, versionId],
    );
    if (!rows.length) throw new CheckoutStorageError("not_found");
    const plan: ReclaimPlan = {
      id: this.makeId(),
      versionId,
      replicas: rows.map((r) => ({
        replicaId: r.id,
        locationRef: r.location_ref,
        kind: r.kind,
      })),
    };
    const guard =
      live +
      " INSERT INTO checkout_storage_reclaim_claims(owner_id,version_id,id,plan_json) SELECT v.owner_id,v.id,?,? FROM checkout_storage_versions v WHERE v.owner_id=? AND v.id=? AND v.id NOT IN (SELECT id FROM live) AND " +
      noContentReadPin +
      " AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions e WHERE e.owner_id=v.owner_id AND e.version_id=v.id AND e.proof_json IS NULL) AND NOT EXISTS(SELECT 1 FROM checkout_storage_parents p JOIN checkout_storage_replicas r ON r.owner_id=p.owner_id AND r.version_id=p.child_id WHERE p.owner_id=v.owner_id AND p.parent_id=v.id AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas d WHERE d.owner_id=r.owner_id AND d.replica_id=r.id)) AND (SELECT COUNT(*) FROM checkout_storage_replicas r WHERE r.owner_id=v.owner_id AND r.version_id=v.id AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas d WHERE d.owner_id=r.owner_id AND d.replica_id=r.id))=?";
    try {
      await this.db.batchTransaction([
        stmt(guard, [
          ...liveArgs(owner),
          plan.id,
          json(plan),
          owner,
          versionId,
          plan.replicas.length,
        ]),
      ]);
    } catch (error) {
      const existing = await this.db.get<ReclaimRow>(
        "SELECT id,plan_json,receipt_json FROM checkout_storage_reclaim_claims WHERE owner_id=? AND version_id=?",
        [owner, versionId],
      );
      if (existing) return parse(existing.plan_json) as ReclaimPlan;
      throw error;
    }
    return plan;
  }
  /** No charge is returned based on a deletion request, timeout, or a partial proof. */
  async completeReclaim(
    owner: string,
    claimId: string,
    proofs: readonly ReclaimProof[],
  ): Promise<void> {
    const row = await this.db.get<ReclaimRow>(
      "SELECT id,plan_json,receipt_json FROM checkout_storage_reclaim_claims WHERE owner_id=? AND id=?",
      [owner, claimId],
    );
    if (!row) throw new CheckoutStorageError("not_found");
    const plan = parse(row.plan_json) as ReclaimPlan;
    const proof = Array.from(proofs).sort((a, b) =>
      a.replicaId.localeCompare(b.replicaId),
    );
    if (
      proofs.length !== plan.replicas.length ||
      new Set(proofs.map((p) => p.replicaId)).size !== proofs.length ||
      proofs.some((p) => {
        const known = plan.replicas.find((r) => r.replicaId === p.replicaId);
        return (
          !known ||
          p.kind !== known.kind ||
          p.locationRef !== known.locationRef ||
          (p.verifiedAbsent === true) === (p.disposition === "detached") ||
          !p.evidenceId
        );
      })
    )
      throw new CheckoutStorageError("conflict", "reclaim_proof_mismatch");
    if (row.receipt_json) {
      if (row.receipt_json !== json(proof))
        throw new CheckoutStorageError("conflict");
      return;
    }
    for (const p of proof) {
      const original = await this.db.get<ReplicaRow>(
        "SELECT * FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND id=?",
        [owner, plan.versionId, p.replicaId],
      );
      if (!original)
        throw new CheckoutStorageError("conflict", "reclaim_proof_mismatch");
      if (p.kind === "registry") {
        if (
          !(await confirmedRegistryReclaim(
            this.db,
            {
              ownerId: owner,
              versionId: plan.versionId,
              replicaId: p.replicaId,
              claimId,
              targetRef: p.locationRef,
            },
            p.evidenceId,
            p.disposition === "detached" ? "detached" : "absent",
          ))
        )
          throw new CheckoutStorageError(
            "conflict",
            "registry_reclaim_proof_required",
          );
      } else if (
        await this.isLogicalBlankSeed(owner, plan.versionId, original)
      ) {
        if (p.disposition !== "detached" || p.evidenceId !== p.replicaId)
          throw new CheckoutStorageError(
            "conflict",
            "logical_blank_reclaim_proof_required",
          );
      } else {
        if (p.verifiedAbsent !== true)
          throw new CheckoutStorageError(
            "conflict",
            "native_reclaim_proof_required",
          );
        if (
          (parse(original.evidence_json) as LocalCapturedReplica)
            .releaseAuthority
        ) {
          const g = await this.db.get<NativeGrantRow>(
            "SELECT grant_json,proof_json FROM checkout_storage_native_reclaim_grants WHERE owner_id=? AND target_kind='version' AND replica_id=?",
            [owner, p.replicaId],
          );
          if (
            !g?.proof_json ||
            (parse(g.grant_json) as StorageReclaimGrant).claimId !== claimId ||
            (
              parse(g.proof_json) as Extract<
                StorageReclaimOutcome,
                { kind: "absent" }
              >
            ).evidenceId !== p.evidenceId
          )
            throw new CheckoutStorageError(
              "conflict",
              "native_reclaim_proof_required",
            );
        }
      }
    }
    const statements: Statement[] = [
      stmt(
        live +
          " UPDATE checkout_storage_reclaim_claims SET receipt_json=? WHERE owner_id=? AND id=? AND receipt_json IS NULL AND version_id NOT IN (SELECT id FROM live)",
        [...liveArgs(owner), json(proof), owner, claimId],
      ),
      ...proof.map((p) =>
        stmt(
          "INSERT INTO checkout_storage_reclaimed_replicas(owner_id,replica_id,claim_id,evidence_json) VALUES(?,?,?,?)",
          [owner, p.replicaId, claimId, json(p)],
        ),
      ),
      stmt(
        "UPDATE checkout_storage_versions SET charged_bytes=0 WHERE owner_id=? AND id=?",
        [owner, plan.versionId],
      ),
    ];
    try {
      await this.db.batchTransaction(statements);
    } catch (error) {
      const current = await this.db.get<ReclaimRow>(
        "SELECT id,plan_json,receipt_json FROM checkout_storage_reclaim_claims WHERE owner_id=? AND id=?",
        [owner, claimId],
      );
      if (current?.receipt_json === json(proof)) return;
      throw error;
    }
  }
  private async sources(
    owner: string,
    id: string,
  ): Promise<StorageContentSource[]> {
    const versions = await this.db.all<VersionRow & { id: string }>(
      "WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT p.parent_id FROM checkout_storage_parents p JOIN chain c ON c.id=p.child_id WHERE p.owner_id=?) SELECT v.* FROM checkout_storage_versions v JOIN chain ON chain.id=v.id WHERE v.owner_id=?",
      [id, owner, owner],
    );
    const out: StorageContentSource[] = [];
    for (const row of versions) {
      const version = readVersion(row);
      const replicas = await this.db.all<ReplicaRow>(
        "SELECT * FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas r WHERE r.owner_id=checkout_storage_replicas.owner_id AND r.replica_id=checkout_storage_replicas.id) AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions e WHERE e.owner_id=checkout_storage_replicas.owner_id AND e.replica_id=checkout_storage_replicas.id) ORDER BY id",
        [owner, row.id],
      );
      out.push({ version, replicas });
    }
    return out;
  }
  private async pinContent(
    owner: string,
    ids: readonly string[],
  ): Promise<() => Promise<void>> {
    const readId = this.makeId();
    await this.db.batchTransaction(
      [...new Set(ids)].map((id) =>
        stmt(
          live +
            " INSERT INTO checkout_storage_local_content_pins(owner_id,version_id,read_id,controller_epoch) SELECT ?,?,?,controller_epoch FROM installations WHERE singleton=1 AND ? IN (SELECT id FROM live) AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims c WHERE c.owner_id=? AND c.version_id=?)",
          [...liveArgs(owner), owner, id, readId, id, owner, id],
        ),
      ),
    );
    return async () => {
      await this.db.run(
        "DELETE FROM checkout_storage_local_content_pins WHERE owner_id=? AND read_id=?",
        [owner, readId],
      );
    };
  }
  private pinStream(
    body: ReadableStream<Uint8Array>,
    release: () => Promise<void>,
  ): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    let closed = false;
    const done = async () => {
      if (closed) return;
      closed = true;
      reader.releaseLock();
      await release();
    };
    return new ReadableStream({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            await done();
            controller.close();
          } else controller.enqueue(next.value);
        } catch (error) {
          await done();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          await done();
        }
      },
    });
  }
  async read(
    owner: string,
    input: StorageReadRequest,
  ): Promise<StorageReadResult> {
    const request = StorageReadRequestSchema.parse(input);
    let id: string;
    if (request.resource.kind === "version") {
      await this.version(owner, request.resource.versionId, true);
      id = request.resource.versionId;
    } else {
      const c = await this.getCheckout(owner, request.resource.checkoutId);
      const slot = request.slot!;
      const workspaceId = slot.kind === "workspace" ? slot.slotId : null;
      id =
        slot.kind === "system"
          ? c.systemVersionId
          : (c.workspaces.find((w) => w.slotId === workspaceId)?.versionId ??
            "");
      if (!id) throw new CheckoutStorageError("not_found");
    }
    if (!this.content)
      throw new CheckoutStorageError("storage_content_unsupported");
    const release = await this.pinContent(owner, [id]);
    try {
      const result = await this.content.read(
        owner,
        id,
        request,
        await this.sources(owner, id),
      );
      if (result.kind === "file")
        return { ...result, body: this.pinStream(result.body, release) };
      await release();
      return result;
    } catch (error) {
      await release();
      throw error;
    }
  }
  async export(
    owner: string,
    resource: StorageResourceRef,
    options?: StorageExportOptions,
  ): Promise<StorageContentStream> {
    const ids = await this.resourceVersions(owner, resource);
    if (!this.content)
      throw new CheckoutStorageError("storage_content_unsupported");
    const release = await this.pinContent(owner, ids);
    try {
      const slots =
        resource.kind === "version"
          ? [
              {
                slot: "",
                versionId: ids[0]!,
                sources: await this.sources(owner, ids[0]!),
              },
            ]
          : await this.getCheckout(owner, resource.checkoutId).then((c) =>
              Promise.all(
                [
                  { slot: "system", versionId: c.systemVersionId },
                  ...c.workspaces.map((w) => ({
                    slot: "workspaces/" + w.slotId,
                    versionId: w.versionId,
                  })),
                ].map(async (s) => ({
                  slot: s.slot,
                  versionId: s.versionId,
                  sources: await this.sources(owner, s.versionId),
                })),
              ),
            );
      const result = await this.content.export(owner, resource, slots, options);
      return { ...result, body: this.pinStream(result.body, release) };
    } catch (error) {
      await release();
      throw error;
    }
  }
}
