import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  RegistryClosureProofSchema,
  VmNativeArchiveStageSelectionSchema,
  hyperVVhdxChainSchema,
  hyperVWorkspaceIdentitySchema,
  type RegistryClosureProof,
} from "@hitchlet/contracts/internal";
import { StorageVersionViewSchema } from "@hitchlet/contracts";
import type {
  ProvisionIdentity,
  ResolvedCheckout,
} from "@hitchlet/execution-contract";
import type { Storage } from "./index.js";
import type { Statement } from "./protocol.js";
import {
  reserveVmStageCapacity,
  vmStageCapacityStatements,
  vmStageDeclaredBytes,
  vmStageCapacityClaimId,
  settleVmStageReceiptCapacity,
} from "./checkout-storage-stage-capacity.js";

export type StagedReplicaReceipt = Readonly<{
  versionId: string;
  replicaId: string;
  sourceReplicaId: string;
  sourceTargetRef: string;
  sourceProof: RegistryClosureProof;
  kind: "system" | "workspace";
  parentVersionIds: readonly string[];
  slotId?: string;
  locationRef: string;
  /** Exact device request retained before staging; cleanup must not need the source Registry online. */
  nativeRequest?: Readonly<Record<string, unknown>>;
  /** Exact verified OCI config and manifest identity; native Docker storage backends may report either. */
  expectedImageIds?: readonly string[];
  backendKind?: "docker" | "hyperv" | "tart";
  nativeReceipt?: Readonly<Record<string, unknown>>;
  chargedBytes: number;
  evidenceId: string;
  nativeIdentity: string;
}>;
type PreparedReplica = Omit<
  StagedReplicaReceipt,
  "chargedBytes" | "evidenceId" | "nativeIdentity" | "nativeReceipt"
>;
type StageAuthority = Readonly<{
  identity: ProvisionIdentity;
  ownerId: string;
  nodeId: string;
  engineId: string;
  revisionId: string;
  backingPathDigest: string;
}>;
export type StagedReplicaPreparation = StageAuthority &
  Readonly<{ replica: PreparedReplica }>;
export type StagedReplicaBatch = StageAuthority &
  Readonly<{ replicas: readonly StagedReplicaReceipt[] }>;
export type StagedReplicaCleanup = Readonly<{
  identity: ProvisionIdentity;
  cleanupOperationId: string;
  ownerToken: string;
  replicaId: string;
  locationRef: string;
  evidenceId: string;
  kind: "absent";
}>;
export type StagedReplicaCleanupEntry = Readonly<{
  prepared: StagedReplicaPreparation;
  receipt?: StagedReplicaReceipt;
  cleaned: boolean;
}>;
type StageRow = {
  prepared_json: string;
  receipt_json: string | null;
  cleanup_json: string | null;
};
export type RetainedStageDependency = Readonly<{
  kind: "retained";
  cleanupOperationId: string;
  replicaId: string;
  locationRef: string;
  heldBytes: number;
  capacityClaimId?: string;
  childReplicaId: string;
  childVersionId: string;
  childSaveOperationId: string;
  childEvidenceId: string;
  stopPointId: string;
}>;
export type RetainedStageReclaim = Readonly<{
  prepared: StagedReplicaPreparation;
  receipt: StagedReplicaReceipt;
  dependency: RetainedStageDependency;
  encoded: string;
}>;
type AuthorityRow = {
  binding_json: string;
  engine_storage_json: string;
  native_id: string;
  version_json: string;
  evidence_json: string;
};
const fail = () => new Error("checkout_staging_authority_mismatch");
const json = (v: unknown) =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[a-f0-9]{12}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
function preparation(
  batch: StagedReplicaBatch,
  r: StagedReplicaReceipt,
): StagedReplicaPreparation {
  const { replicas: _, ...authority } = batch;
  const {
    chargedBytes: __,
    evidenceId: ___,
    nativeIdentity: ____,
    nativeReceipt: _____,
    ...replica
  } = r;
  return {
    ...authority,
    replica:
      replica.kind === "system" && replica.expectedImageIds?.length
        ? {
            ...replica,
            locationRef: "docker-image:" + replica.expectedImageIds[0],
          }
        : replica,
  };
}
const active = `FROM checkout_storage_ticket_bindings b JOIN allocations a ON a.id=b.allocation_id AND a.ticket_id=b.ticket_id
 JOIN operations o ON o.id=b.provision_operation_id AND o.allocation_id=a.id
 JOIN installations i ON i.singleton=1 AND o.installation_id IS NULL AND o.kind='allocation.provision' AND o.runtime_identity_id=a.runtime_identity_id AND i.controller_epoch=o.controller_epoch
 JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
 JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=?
 JOIN provider_connections c ON c.id=n.provider_connection_id AND c.current_revision_id=o.connection_revision_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
 JOIN checkout_storage_versions v ON v.owner_id=b.owner_id AND v.id=?
 JOIN checkout_storage_replicas r ON r.owner_id=v.owner_id AND r.version_id=v.id AND r.id=? AND r.kind='registry' AND r.location_ref=?
 WHERE b.owner_id=? AND a.id=? AND a.generation=? AND a.control_version=? AND a.purpose='tenant' AND a.desired_state='present'
 AND a.runtime_identity_id=? AND a.node_id=? AND ri.native_id=? AND o.id=? AND i.installation_id=? AND o.connection_revision_id=?
 AND o.generation=a.generation AND o.control_version=a.control_version AND o.state='running' AND o.owner_token IS NOT NULL AND o.locked_until_ms>=?
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims gc WHERE gc.owner_id=r.owner_id AND gc.version_id=r.version_id)
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)`;
function args(input: StagedReplicaPreparation, now: number) {
  const i = input.identity,
    r = input.replica;
  return [
    r.backendKind ?? "docker",
    r.versionId,
    r.sourceReplicaId,
    r.sourceTargetRef,
    input.ownerId,
    i.allocationId,
    i.generation,
    i.controlVersion,
    i.runtimeIdentityId,
    input.nodeId,
    input.engineId,
    i.operationId,
    i.installationId,
    input.revisionId,
    now,
  ];
}

/** Native receiver ACKs never add a logical version or consumer-retained charge. */
export class SQLiteCheckoutStaging {
  constructor(
    private readonly db: Storage,
    private readonly now: () => number = Date.now,
  ) {}
  private readRow(identity: ProvisionIdentity, versionId: string) {
    return this.db.get<StageRow>(
      "SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE allocation_id=? AND generation=? AND version_id=?",
      [identity.allocationId, identity.generation, versionId],
    );
  }
  private async authorize(
    input: StagedReplicaPreparation,
  ): Promise<AuthorityRow> {
    const i = input.identity,
      r = input.replica;
    if (
      i.purpose !== "tenant" ||
      input.revisionId !== i.connectionRevisionId ||
      !uuid.test(r.replicaId) ||
      !uuid.test(r.versionId) ||
      !uuid.test(r.sourceReplicaId)
    )
      throw fail();
    const row = await this.db.get<AuthorityRow>(
      "SELECT b.binding_json,ri.engine_storage_json,ri.native_id,v.view_json version_json,r.evidence_json " +
        active,
      args(input, this.now()),
    );
    if (!row) throw fail();
    const bound = JSON.parse(row.binding_json) as ResolvedCheckout;
    const frozen = bound.registrySources?.find(
      (s) => s.versionId === r.versionId,
    );
    if (
      !frozen ||
      frozen.replicaId !== r.sourceReplicaId ||
      frozen.targetRef !== r.sourceTargetRef ||
      !isDeepStrictEqual(frozen.proof, r.sourceProof) ||
      !isDeepStrictEqual(
        RegistryClosureProofSchema.parse(JSON.parse(row.evidence_json)),
        r.sourceProof,
      )
    )
      throw fail();
    const version = StorageVersionViewSchema.parse(
      JSON.parse(row.version_json),
    );
    if (
      version.kind !== r.kind ||
      !isDeepStrictEqual(version.parentVersionIds, r.parentVersionIds) ||
      (version.kind === "workspace"
        ? version.slotId !== r.slotId
        : r.slotId !== undefined)
    )
      throw fail();
    const storage = JSON.parse(row.engine_storage_json) as {
      kind: string;
      path: string;
    };
    const backend = r.backendKind ?? "docker",
      path = backend === "hyperv" ? win32 : posix;
    if (
      storage.kind !== "local" ||
      !path.isAbsolute(storage.path) ||
      "sha256:" + hash(storage.path) !== input.backingPathDigest
    )
      throw fail();
    if (backend !== "docker") {
      const request = r.nativeRequest,
        parsed = VmNativeArchiveStageSelectionSchema.safeParse(
          request?.selection,
        );
      if (
        !parsed.success ||
        request?.nativeRuntimeNamespaceId !== input.engineId ||
        r.expectedImageIds !== undefined
      )
        throw fail();
      const selection = parsed.data,
        slot = selection.slot;
      if (
        !isDeepStrictEqual(selection.identity, i) ||
        selection.ownerId !== input.ownerId ||
        selection.versionId !== r.versionId ||
        selection.replicaId !== r.replicaId ||
        selection.sourceReplicaId !== r.sourceReplicaId ||
        !isDeepStrictEqual(selection.root, r.sourceProof.root) ||
        !isDeepStrictEqual(selection.parentVersionIds, r.parentVersionIds) ||
        selection.backingPathDigest !== input.backingPathDigest ||
        slot.kind !== r.kind ||
        (slot.kind === "workspace" && slot.slotId !== r.slotId) ||
        selection.format !== (backend === "hyperv" ? "vhdx" : "raw-disk") ||
        selection.members.some(
          (m) =>
            !r.sourceProof.objects.some(
              (o) =>
                o.source === "delta" &&
                o.digest === m.digest &&
                o.sizeBytes === m.sizeBytes,
            ),
        )
      )
        throw fail();
      const location =
        backend === "tart"
          ? "tart-archive:" + input.engineId + ":" + r.replicaId
          : win32.join(
              storage.path,
              ".hitchlet-hyperv-registry",
              i.allocationId,
              r.replicaId,
              selection.members.at(-1)!.name,
            );
      if (r.locationRef !== location) throw fail();
    } else if (r.kind === "system") {
      if (
        r.nativeRequest !== undefined ||
        r.expectedImageIds?.length !== 2 ||
        new Set(r.expectedImageIds).size !== 2 ||
        r.expectedImageIds.some(
          (id) =>
            !digest.test(id) ||
            !r.sourceProof.objects.some(
              (o) => o.source === "delta" && o.digest === id,
            ),
        ) ||
        r.locationRef !== "docker-image:" + r.expectedImageIds[0]
      )
        throw fail();
    } else {
      if (r.expectedImageIds !== undefined) throw fail();
      if (
        r.locationRef !==
        "docker-overlay:" +
          posix.join(
            storage.path,
            ".hitchlet-checkout-" + i.runtimeIdentityId,
            "replicas",
            r.replicaId,
            "upper",
          )
      )
        throw fail();
      const request = r.nativeRequest;
      if (
        !request ||
        request.ownerId !== input.ownerId ||
        request.versionId !== r.versionId ||
        request.replicaId !== r.replicaId ||
        request.sourceReplicaId !== r.sourceReplicaId ||
        request.operationId !== i.operationId ||
        request.installationId !== i.installationId ||
        request.runtimeIdentityId !== i.runtimeIdentityId ||
        request.nativeEngineId !== input.engineId ||
        request.backingPathDigest !== input.backingPathDigest ||
        request.kind !== "workspace" ||
        request.slotId !== r.slotId ||
        request.format !== "docker-overlay-pax" ||
        !isDeepStrictEqual(request.root, r.sourceProof.root) ||
        !isDeepStrictEqual(request.parentVersionIds, r.parentVersionIds)
      )
        throw fail();
      const member =
        Array.isArray(request.members) && request.members.length === 1
          ? request.members[0]
          : undefined;
      if (
        !member ||
        member.name !== "upper.tar" ||
        member.kind !== "blob" ||
        member.mediaType !== "application/octet-stream" ||
        member.source !== "delta" ||
        !r.sourceProof.objects.some(
          (x) =>
            x.source === member.source &&
            x.digest === member.digest &&
            x.sizeBytes === member.sizeBytes,
        )
      )
        throw fail();
    }
    return row;
  }
  /** Persist original intent before any target native mutation, permitting deterministic lost-ACK recovery. */
  async prepareStagedReplica(input: StagedReplicaPreparation): Promise<void> {
    const r = input.replica,
      i = input.identity,
      encoded = json(input);
    const old = await this.readRow(i, r.versionId);
    const vm = r.backendKind === "hyperv" || r.backendKind === "tart";
    if (old) {
      if (old.prepared_json !== encoded || old.cleanup_json) throw fail();
      if (!vm || old.receipt_json) return;
      await this.authorize(input);
      await this.db.batchTransaction(reserveVmStageCapacity(i, this.now()));
      return;
    }
    const proof = await this.authorize(input);
    const sql =
      "INSERT INTO checkout_storage_staged_replicas(allocation_id,generation,provision_operation_id,owner_id,version_id,replica_id,source_replica_id,prepared_json) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 " +
      active +
      " AND b.binding_json=? AND r.evidence_json=?) ON CONFLICT DO NOTHING";
    const params = [
      i.allocationId,
      i.generation,
      i.operationId,
      input.ownerId,
      r.versionId,
      r.replicaId,
      r.sourceReplicaId,
      encoded,
      ...args(input, this.now()),
      proof.binding_json,
      proof.evidence_json,
    ];
    if (vm) {
      vmStageDeclaredBytes(r.nativeRequest);
      const replaySql = sql.replace(
        "ON CONFLICT DO NOTHING",
        "ON CONFLICT(allocation_id,generation,version_id) DO UPDATE SET prepared_json=excluded.prepared_json WHERE checkout_storage_staged_replicas.prepared_json=excluded.prepared_json AND checkout_storage_staged_replicas.cleanup_json IS NULL",
      );
      await this.db.batchTransaction([
        { kind: "run", sql: replaySql, params, expectChanges: 1 },
        ...reserveVmStageCapacity(i, this.now()),
      ]);
    } else await this.db.run(sql, params);
    if ((await this.readRow(i, r.versionId))?.prepared_json !== encoded)
      throw fail();
  }
  /** Each actual native receiver receipt settles independently; final workload READY still requires the whole selected set. */
  async recordStagedReplicas(batch: StagedReplicaBatch): Promise<void> {
    const i = batch.identity;
    if (!batch.replicas.length) throw fail();
    const statements: Statement[] = [];
    for (const r of batch.replicas) {
      const input = preparation(batch, r),
        encoded = json(input),
        receipt = json(r);
      const old = await this.readRow(i, r.versionId);
      if (
        !old ||
        old.prepared_json !== encoded ||
        old.cleanup_json ||
        !Number.isSafeInteger(r.chargedBytes) ||
        r.chargedBytes < 0 ||
        !r.evidenceId ||
        !digest.test(r.nativeIdentity) ||
        ((r.backendKind ?? "docker") === "docker" &&
          r.kind === "system" &&
          (r.locationRef !== "docker-image:" + r.nativeIdentity ||
            !r.expectedImageIds?.includes(r.nativeIdentity))) ||
        (r.backendKind === "hyperv" && !r.nativeReceipt) ||
        (r.backendKind !== "hyperv" && r.nativeReceipt !== undefined)
      )
        throw fail();
      // Native transfer verifies every declared logical byte. Physical allocation is an independent target receipt.
      if (r.backendKind === "hyperv") {
        const native = r.nativeReceipt!,
          layers = hyperVVhdxChainSchema.safeParse(native.layers);
        if (
          native.status !== "staged" ||
          native.replicaId !== r.replicaId ||
          native.locationRef !== r.locationRef ||
          native.evidenceId !== r.evidenceId ||
          native.nativeIdentity !== r.nativeIdentity ||
          native.chargedBytes !== r.chargedBytes ||
          !layers.success ||
          layers.data.at(-1)?.path !== r.locationRef ||
          (r.kind === "workspace"
            ? !hyperVWorkspaceIdentitySchema.safeParse(native.workspace).success
            : native.workspace !== undefined)
        )
          throw fail();
      }
      if (old.receipt_json) {
        if (old.receipt_json !== receipt) throw fail();
        continue;
      }
      const proof = await this.authorize(input);
      statements.push({
        kind: "run" as const,
        sql:
          "UPDATE checkout_storage_staged_replicas SET receipt_json=? WHERE allocation_id=? AND generation=? AND version_id=? AND prepared_json=? AND receipt_json IS NULL AND cleanup_json IS NULL AND EXISTS(SELECT 1 " +
          active +
          " AND b.binding_json=? AND r.evidence_json=?)",
        params: [
          receipt,
          i.allocationId,
          i.generation,
          r.versionId,
          encoded,
          ...args(input, this.now()),
          proof.binding_json,
          proof.evidence_json,
        ],
        expectChanges: 1,
      });
    }
    const vm = batch.replicas.some(
      (r) => r.backendKind === "hyperv" || r.backendKind === "tart",
    );
    if (statements.length) {
      if (vm) statements.push(...settleVmStageReceiptCapacity(i, this.now()));
      await this.db.batchTransaction(statements);
    }
    if (vm && !(await this.committedVmStageCapacity(i)))
      throw Error("checkout_staging_capacity_pending");
  }
  private async committedVmStageCapacity(
    i: ProvisionIdentity,
  ): Promise<boolean> {
    return !!(await this.db.get(
      "SELECT 1 FROM capacity_claims WHERE id=? AND allocation_id=? AND component='storage' AND state='committed'",
      [vmStageCapacityClaimId(i), i.allocationId],
    ));
  }
  /** Before reusing a native receipt for current provisioning, restore exact
   * quarantined physical capacity only when the pool actually has headroom. */
  async requireVmStageCapacity(i: ProvisionIdentity): Promise<void> {
    if (await this.committedVmStageCapacity(i)) return;
    await this.db.batchTransaction(reserveVmStageCapacity(i, this.now()));
    if (!(await this.committedVmStageCapacity(i)))
      throw Error("checkout_staging_capacity_pending");
  }
  /** Prepared native commands remain available even when the original stage ACK was lost. */
  async readStageCleanup(
    identity: ProvisionIdentity,
  ): Promise<readonly StagedReplicaCleanupEntry[]> {
    const rows = await this.db.all<StageRow>(
      `SELECT s.prepared_json,s.receipt_json,s.cleanup_json FROM checkout_storage_staged_replicas s
      JOIN allocations a ON a.id=s.allocation_id AND a.generation=s.generation AND a.runtime_identity_id=?
      JOIN operations o ON o.id=s.provision_operation_id AND o.allocation_id=a.id AND o.generation=a.generation
        AND o.kind='allocation.provision' AND o.installation_id IS NULL AND o.runtime_identity_id=a.runtime_identity_id
      JOIN installations i ON i.singleton=1 AND i.installation_id=? AND i.installation_id=json_extract(s.prepared_json,'$.identity.installationId')
      WHERE s.allocation_id=? AND s.generation=? ORDER BY s.version_id`,
      [
        identity.runtimeIdentityId,
        identity.installationId,
        identity.allocationId,
        identity.generation,
      ],
    );
    return rows.map((row) => ({
      prepared: JSON.parse(row.prepared_json) as StagedReplicaPreparation,
      ...(row.receipt_json
        ? { receipt: JSON.parse(row.receipt_json) as StagedReplicaReceipt }
        : {}),
      cleaned: row.cleanup_json !== null,
    }));
  }
  private async stageCapacityClaim(
    identity: Pick<ProvisionIdentity, "allocationId" | "generation">,
  ): Promise<string | undefined> {
    const id = vmStageCapacityClaimId(identity);
    return (await this.db.get(
      "SELECT 1 FROM capacity_claims WHERE id=? AND allocation_id=? AND component='storage' AND state IN ('committed','quarantined')",
      [id, identity.allocationId],
    ))
      ? id
      : undefined;
  }
  private async settleStageCapacity(
    sql: string,
    params: NonNullable<Statement["params"]>,
    identity: Pick<ProvisionIdentity, "allocationId" | "generation">,
    replicaId: string,
    expected: string,
    evidenceId: string,
  ): Promise<boolean> {
    if (!(await this.stageCapacityClaim(identity)))
      return (await this.db.run(sql, params)).changes === 1n;
    try {
      await this.db.batchTransaction([
        { kind: "run", sql, params, expectChanges: 1 },
        ...vmStageCapacityStatements(identity, this.now(), evidenceId),
      ]);
      return true;
    } catch (error) {
      const later = await this.db.get<StageRow>(
        "SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE replica_id=?",
        [replicaId],
      );
      if (later?.cleanup_json !== expected) throw error;
      return true;
    }
  }
  /** An authenticated native absence can settle scratch for this current cleanup only. */
  async recordStageCleanup(input: StagedReplicaCleanup): Promise<void> {
    const i = input.identity;
    if (input.kind !== "absent" || !input.evidenceId) throw fail();
    const row = await this.db.get<StageRow>(
      "SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE allocation_id=? AND generation=? AND replica_id=?",
      [i.allocationId, i.generation, input.replicaId],
    );
    if (!row) throw fail();
    const prepared = JSON.parse(row.prepared_json) as StagedReplicaPreparation;
    if (
      prepared.identity.installationId !== i.installationId ||
      prepared.identity.runtimeIdentityId !== i.runtimeIdentityId ||
      prepared.replica.locationRef !== input.locationRef ||
      prepared.replica.replicaId !== input.replicaId
    )
      throw fail();
    // Replayed cleanup may use a renewed owner token; the exact stable observation and original native reference must agree.
    const proof = json({
      cleanupOperationId: input.cleanupOperationId,
      replicaId: input.replicaId,
      locationRef: input.locationRef,
      evidenceId: input.evidenceId,
      kind: input.kind,
    });
    if (row.cleanup_json) {
      if (row.cleanup_json !== proof) throw fail();
      return;
    }
    const changed = await this.settleStageCapacity(
      `UPDATE checkout_storage_staged_replicas SET cleanup_json=?
      WHERE allocation_id=? AND generation=? AND replica_id=? AND prepared_json=? AND cleanup_json IS NULL
      AND EXISTS(SELECT 1 FROM allocations a JOIN operations o ON o.allocation_id=a.id AND o.id=?
      JOIN installations j ON j.singleton=1 AND o.installation_id IS NULL AND o.runtime_identity_id=a.runtime_identity_id AND j.controller_epoch=o.controller_epoch
      WHERE a.id=? AND a.generation=? AND a.control_version=? AND a.runtime_identity_id=? AND a.purpose='tenant'
      AND o.kind='allocation.cleanup' AND o.state='running' AND o.owner_token=? AND o.control_version=a.control_version AND o.generation=a.generation
      AND o.locked_until_ms>=? AND j.installation_id=?)`,
      [
        proof,
        i.allocationId,
        i.generation,
        input.replicaId,
        row.prepared_json,
        input.cleanupOperationId,
        i.allocationId,
        i.generation,
        i.controlVersion,
        i.runtimeIdentityId,
        input.ownerToken,
        this.now(),
        i.installationId,
      ],
      i,
      input.replicaId,
      proof,
      input.evidenceId,
    );
    if (!changed) {
      const current = await this.db.get<{ cleanup_json: string }>(
        "SELECT cleanup_json FROM checkout_storage_staged_replicas WHERE allocation_id=? AND generation=? AND replica_id=?",
        [i.allocationId, i.generation, input.replicaId],
      );
      if (current?.cleanup_json !== proof) throw fail();
    }
  }
  /** A stopped and accepted Hyper-V child still physically references its staged parent.
   * Hand that original scratch to Storage, without claiming that any bytes were deleted. */
  async retainHyperVStageDependency(
    input: Omit<StagedReplicaCleanup, "evidenceId" | "kind">,
  ): Promise<boolean> {
    const i = input.identity;
    const row = await this.db.get<StageRow>(
      "SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE allocation_id=? AND generation=? AND replica_id=?",
      [i.allocationId, i.generation, input.replicaId],
    );
    if (!row || !row.receipt_json) return false;
    const prepared = JSON.parse(row.prepared_json) as StagedReplicaPreparation,
      receipt = JSON.parse(row.receipt_json) as StagedReplicaReceipt;
    if (prepared.replica.backendKind !== "hyperv") return false;
    if (
      prepared.identity.installationId !== i.installationId ||
      prepared.identity.runtimeIdentityId !== i.runtimeIdentityId ||
      prepared.replica.locationRef !== input.locationRef
    )
      throw fail();
    if (row.cleanup_json) {
      const prior = JSON.parse(row.cleanup_json);
      return prior.kind === "retained";
    }
    const parent = hyperVVhdxChainSchema.parse(receipt.nativeReceipt?.layers);
    const children = await this.db.all<{
      replica_id: string;
      version_id: string;
      evidence_json: string;
      save_id: string;
      stop_point_id: string;
      compute_exit_json: string;
    }>(
      `SELECT r.id replica_id,r.version_id,r.evidence_json,s.id save_id,c.stop_point_id,c.compute_exit_json
      FROM checkout_storage_replicas r JOIN checkout_storage_parents p ON p.owner_id=r.owner_id AND p.child_id=r.version_id AND p.parent_id=?
      JOIN checkout_storage_operations s ON s.owner_id=r.owner_id AND s.id=json_extract(r.evidence_json,'$.releaseAuthority.saveFence.operationId') AND s.state='completed'
      JOIN checkout_storage_return_confirmations c ON c.owner_id=s.owner_id AND c.save_operation_id=s.id AND c.compute_exit_json IS NOT NULL
      WHERE r.owner_id=? AND r.kind='local' AND json_extract(r.evidence_json,'$.releaseAuthority.backendKind')='hyperv'
      AND json_extract(r.evidence_json,'$.releaseAuthority.identity.installationId')=? AND json_extract(r.evidence_json,'$.releaseAuthority.identity.runtimeIdentityId')=?
      AND json_extract(r.evidence_json,'$.releaseAuthority.nodeId')=? AND json_extract(r.evidence_json,'$.releaseAuthority.nativeRuntimeNamespaceId')=?
      AND json_extract(s.plan_json,'$.fence.allocationId')=? AND json_extract(s.plan_json,'$.fence.generation')=?`,
      [
        prepared.replica.versionId,
        prepared.ownerId,
        i.installationId,
        i.runtimeIdentityId,
        prepared.nodeId,
        prepared.engineId,
        i.allocationId,
        i.generation,
      ],
    );
    const dependent = children.filter((c) => {
      const e = JSON.parse(c.evidence_json),
        native = e.nativeReceipt,
        chain = hyperVVhdxChainSchema.safeParse(native?.layers);
      return (
        e.replicaId === c.replica_id &&
        typeof e.evidenceId === "string" &&
        native?.replicaId === c.replica_id &&
        native.locationRef === e.locationRef &&
        chain.success &&
        chain.data.length > parent.length &&
        parent.every((layer, index) =>
          isDeepStrictEqual(layer, chain.data[index]),
        ) &&
        chain.data.at(-1)?.path === native.locationRef &&
        native.digest === chain.data.at(-1)?.digest &&
        (prepared.replica.kind === "system" ||
          native.slotId === prepared.replica.slotId)
      );
    });
    if (!dependent.length) return false;
    if (dependent.length !== 1) throw fail();
    const child = dependent[0]!,
      e = JSON.parse(child.evidence_json);
    const capacityClaimId = await this.stageCapacityClaim(i);
    const proof: RetainedStageDependency = {
      ...(capacityClaimId && { capacityClaimId }),
      kind: "retained",
      cleanupOperationId: input.cleanupOperationId,
      replicaId: input.replicaId,
      locationRef: input.locationRef,
      heldBytes: receipt.chargedBytes,
      childReplicaId: child.replica_id,
      childVersionId: child.version_id,
      childSaveOperationId: child.save_id,
      childEvidenceId: e.evidenceId,
      stopPointId: child.stop_point_id,
    };
    const encoded = json(proof);
    const result = await this.db.run(
      `UPDATE checkout_storage_staged_replicas SET cleanup_json=?
      WHERE allocation_id=? AND generation=? AND replica_id=? AND prepared_json=? AND receipt_json=? AND cleanup_json IS NULL
      AND EXISTS(SELECT 1 FROM allocations a JOIN operations o ON o.allocation_id=a.id AND o.id=?
        JOIN installations j ON j.singleton=1 AND o.installation_id IS NULL AND o.runtime_identity_id=a.runtime_identity_id AND j.controller_epoch=o.controller_epoch
        WHERE a.id=? AND a.generation=? AND a.control_version=? AND a.runtime_identity_id=? AND a.purpose='tenant'
        AND o.kind='allocation.cleanup' AND o.state='running' AND o.owner_token=? AND o.control_version=a.control_version AND o.generation=a.generation
        AND o.locked_until_ms>=? AND j.installation_id=?)
      AND EXISTS(SELECT 1 FROM checkout_storage_replicas r JOIN checkout_storage_return_confirmations c ON c.owner_id=r.owner_id AND c.save_operation_id=?
        WHERE r.owner_id=? AND r.id=? AND r.version_id=? AND r.evidence_json=? AND c.stop_point_id=? AND c.compute_exit_json=?)`,
      [
        encoded,
        i.allocationId,
        i.generation,
        input.replicaId,
        row.prepared_json,
        row.receipt_json,
        input.cleanupOperationId,
        i.allocationId,
        i.generation,
        i.controlVersion,
        i.runtimeIdentityId,
        input.ownerToken,
        this.now(),
        i.installationId,
        child.save_id,
        prepared.ownerId,
        child.replica_id,
        child.version_id,
        child.evidence_json,
        child.stop_point_id,
        child.compute_exit_json,
      ],
    );
    if (result.changes !== 1n) {
      const later = await this.db.get<StageRow>(
        "SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE replica_id=?",
        [input.replicaId],
      );
      if (later?.cleanup_json !== encoded) throw fail();
    }
    return true;
  }
  /** Only the exact native child-absence grant may authorize the later physical parent deletion. */
  async pendingRetainedStageReclaims(): Promise<
    readonly RetainedStageReclaim[]
  > {
    const rows = await this.db
      .all<StageRow>(`SELECT s.prepared_json,s.receipt_json,s.cleanup_json FROM checkout_storage_staged_replicas s
      JOIN allocations a ON a.id=s.allocation_id AND a.generation=s.generation AND a.cleanup_status='complete' AND a.observed_state='absent'
      JOIN installations i ON i.singleton=1 AND i.installation_id=json_extract(s.prepared_json,'$.identity.installationId')
      JOIN checkout_storage_return_confirmations c ON c.owner_id=s.owner_id AND c.save_operation_id=json_extract(s.cleanup_json,'$.childSaveOperationId') AND c.released_at_ms IS NOT NULL
      JOIN checkout_storage_native_reclaim_grants g ON g.owner_id=s.owner_id AND g.target_kind='version' AND g.target_id=json_extract(s.cleanup_json,'$.childVersionId') AND g.replica_id=json_extract(s.cleanup_json,'$.childReplicaId')
        AND json_extract(g.proof_json,'$.kind')='absent'
      WHERE json_extract(s.cleanup_json,'$.kind')='retained' AND s.receipt_json IS NOT NULL`);
    return rows.map((r) => ({
      prepared: JSON.parse(r.prepared_json),
      receipt: JSON.parse(r.receipt_json!),
      dependency: JSON.parse(r.cleanup_json!),
      encoded: r.cleanup_json!,
    }));
  }
  async completeRetainedStageReclaim(
    item: RetainedStageReclaim,
    evidenceId: string,
  ): Promise<void> {
    if (!evidenceId) throw fail();
    const d = item.dependency,
      p = item.prepared,
      absent = json({
        kind: "absent",
        cleanupOperationId: d.cleanupOperationId,
        replicaId: d.replicaId,
        locationRef: d.locationRef,
        evidenceId,
        retainedDependency: d,
      });
    const result = await this.settleStageCapacity(
      `UPDATE checkout_storage_staged_replicas SET cleanup_json=? WHERE owner_id=? AND replica_id=? AND prepared_json=? AND receipt_json=? AND cleanup_json=?
      AND EXISTS(SELECT 1 FROM checkout_storage_native_reclaim_grants g WHERE g.owner_id=? AND g.target_kind='version' AND g.replica_id=? AND g.target_id=? AND json_extract(g.proof_json,'$.kind')='absent')
      AND EXISTS(SELECT 1 FROM checkout_storage_return_confirmations c WHERE c.owner_id=? AND c.save_operation_id=? AND c.stop_point_id=? AND c.released_at_ms IS NOT NULL)`,
      [
        absent,
        p.ownerId,
        d.replicaId,
        json(p),
        json(item.receipt),
        item.encoded,
        p.ownerId,
        d.childReplicaId,
        d.childVersionId,
        p.ownerId,
        d.childSaveOperationId,
        d.stopPointId,
      ],
      p.identity,
      d.replicaId,
      absent,
      evidenceId,
    );
    if (!result) {
      const later = await this.db.get<StageRow>(
        "SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE replica_id=?",
        [d.replicaId],
      );
      if (later?.cleanup_json !== absent) throw fail();
    }
  }
  /** Recover only this allocation's staged scratch; no cross-Ticket cache lookup. */
  async readStagedReplicas(
    identity: ProvisionIdentity,
  ): Promise<readonly StagedReplicaReceipt[]> {
    const rows = await this.db.all<{ receipt_json: string }>(
      `SELECT s.receipt_json FROM checkout_storage_staged_replicas s
      JOIN allocations a ON a.id=s.allocation_id AND a.generation=s.generation AND a.runtime_identity_id=?
      JOIN operations o ON o.id=s.provision_operation_id AND o.allocation_id=a.id AND o.generation=a.generation
        AND o.kind='allocation.provision' AND o.installation_id IS NULL AND o.runtime_identity_id=a.runtime_identity_id
      JOIN installations i ON i.singleton=1 AND i.installation_id=? AND i.installation_id=json_extract(s.prepared_json,'$.identity.installationId')
      WHERE s.allocation_id=? AND s.generation=? AND s.receipt_json IS NOT NULL AND s.cleanup_json IS NULL ORDER BY s.version_id`,
      [
        identity.runtimeIdentityId,
        identity.installationId,
        identity.allocationId,
        identity.generation,
      ],
    );
    return rows.map(
      (row) => JSON.parse(row.receipt_json) as StagedReplicaReceipt,
    );
  }
}
