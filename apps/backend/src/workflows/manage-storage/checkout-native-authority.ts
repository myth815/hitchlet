import { isDeepStrictEqual } from "node:util";
import type {
  CheckoutProviderVerificationTarget,
  CheckoutProviderVerificationChallenge,
} from "@hitchlet/contracts/internal";
import { EngineStorageRevisionSchema } from "@hitchlet/contracts/admin";
import type { Storage } from "@hitchlet/sqlite";
import type { StorageReclaimGrant } from "@hitchlet/sqlite/checkout-storage";
import type { StorageReleaseAuthority } from "@hitchlet/resources/checkout-storage";
import { SQLiteCheckoutProviderVerificationStore } from "@hitchlet/sqlite/inventory";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import type { CheckoutReclaimCoordinator } from "./checkout-reclaim.js";

interface NativeConnection {
  installation_id: string;
  controller_epoch: bigint;
  node_id: string;
  runtime_identity_id: string;
  native_id: string;
  backend_kind: string;
  connection_revision_id: string;
  config_json: string;
  evidence_json: string;
  engine_storage_json: string | null;
}
export interface CheckoutQualificationArtifact {
  id: string;
  artifact_ref: string;
  content_digest: string;
  guest_os: string;
  architecture: string;
  minimum_cpu_millis: bigint;
  minimum_memory_mib: bigint;
  minimum_scratch_mib: bigint;
  access_recipe_json: string;
  requirements_json: string;
}
export interface CheckoutQualificationNetwork {
  id: string;
  policy_json: string;
}
interface NativeConnectionAuthority {
  installationId: string;
  controllerEpoch: number;
  nodeId: string;
  runtimeIdentityId: string;
  nativeRuntimeNamespaceId: string;
  backendKind: string;
  activeConnectionRevisionId: string;
  runtimeProfile: unknown;
  facts: unknown;
  storage: ReturnType<typeof EngineStorageRevisionSchema.parse> | undefined;
}
export interface CheckoutQualificationAuthority
  extends NativeConnectionAuthority {
  deadlineMs: number;
  artifacts: readonly CheckoutQualificationArtifact[];
  networks: readonly CheckoutQualificationNetwork[];
  capacity: { cpuMillis: number; memoryMiB: number; scratchMiB: number };
}

/** Original provider authority and actual current registered connection, shared by native qualification and reclamation. */
export class CheckoutNativeAuthority {
  private readonly verificationStore: SQLiteCheckoutProviderVerificationStore;
  private readonly deadlines = new Map<string, number>();
  constructor(
    private readonly db: Storage,
    private readonly reclaim: CheckoutReclaimCoordinator,
  ) {
    this.verificationStore = new SQLiteCheckoutProviderVerificationStore(db);
  }
  private deadline(key: string, ttl: number) {
    let current = this.deadlines.get(key);
    if (!current || current <= Date.now()) {
      current = Date.now() + ttl;
      this.deadlines.set(key, current);
    }
    return current;
  }
  private async connection(
    nodeId: string,
    runtimeIdentityId: string,
    nativeRuntimeNamespaceId: string,
    backendKind: string,
  ): Promise<NativeConnectionAuthority | undefined> {
    const row = await this.db.get<NativeConnection>(
      `SELECT i.installation_id,i.controller_epoch,n.id node_id,n.runtime_identity_id,ri.native_id,n.backend_kind,c.current_revision_id connection_revision_id,n.config_json,r.evidence_json,ri.engine_storage_json
       FROM nodes n JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=n.backend_kind
       JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1
         AND c.runtime_identity_id=n.runtime_identity_id AND c.backend_kind=n.backend_kind
       JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id AND r.verified_runtime_identity_id=n.runtime_identity_id
       JOIN installations i ON i.singleton=1 WHERE n.id=? AND n.runtime_identity_id=? AND ri.native_id=? AND n.backend_kind=?`,
      [nodeId, runtimeIdentityId, nativeRuntimeNamespaceId, backendKind],
    );
    if (!row) return undefined;
    const config = JSON.parse(row.config_json) as { runtimeProfile?: unknown };
    if (!config.runtimeProfile) return undefined;
    const storage =
      row.engine_storage_json &&
      EngineStorageRevisionSchema.safeParse(
        JSON.parse(row.engine_storage_json),
      );
    return {
      installationId: row.installation_id,
      controllerEpoch: Number(row.controller_epoch),
      nodeId: row.node_id,
      runtimeIdentityId: row.runtime_identity_id,
      nativeRuntimeNamespaceId: row.native_id,
      backendKind: row.backend_kind,
      activeConnectionRevisionId: row.connection_revision_id,
      runtimeProfile: config.runtimeProfile,
      facts: JSON.parse(row.evidence_json),
      storage: storage && storage.success ? storage.data : undefined,
    };
  }
  /** Current verified scope, eligible installed sealed artifacts, existing network policies and actual capacity headroom. */
  async qualification(
    target: CheckoutProviderVerificationTarget,
    challenge: CheckoutProviderVerificationChallenge,
  ): Promise<CheckoutQualificationAuthority | undefined> {
    const current = await this.verificationStore.target(target.nodeId);
    if (
      !current ||
      current.registration ||
      current.installationId !== target.installationId ||
      current.controllerEpoch !== target.controllerEpoch ||
      current.runtimeIdentityId !== target.runtimeIdentityId ||
      current.nativeRuntimeId !== target.nativeRuntimeId ||
      current.connectionRevisionId !== target.connectionRevisionId ||
      current.backendKind !== target.backendKind ||
      current.configJson !== target.configJson ||
      current.engineStorageJson !== target.engineStorageJson ||
      challenge.installationId !== target.installationId ||
      challenge.controllerEpoch !== target.controllerEpoch ||
      challenge.nodeId !== target.nodeId ||
      challenge.machineId !== target.machineId ||
      challenge.runtimeIdentityId !== target.runtimeIdentityId ||
      challenge.nativeRuntimeId !== target.nativeRuntimeId ||
      challenge.connectionRevisionId !== target.connectionRevisionId ||
      challenge.backendKind !== target.backendKind
    )
      return undefined;
    const connection = await this.connection(
      target.nodeId,
      target.runtimeIdentityId,
      target.nativeRuntimeId,
      target.backendKind,
    );
    if (
      !connection ||
      connection.activeConnectionRevisionId !== target.connectionRevisionId ||
      !connection.storage?.backingId
    )
      return undefined;
    // Hyper-V prewarm verifies a sealed native export without creating a Docker image-cache
    // record. Select its published candidates here; the native qualification adapter must
    // still independently match the live namespace, exact sealed artifact and backing.
    const artifacts = await this.db.all<CheckoutQualificationArtifact>(
      `SELECT ia.id,ia.artifact_ref,ia.content_digest,ia.guest_os,ia.architecture,ia.minimum_cpu_millis,ia.minimum_memory_mib,ia.minimum_scratch_mib,ia.access_recipe_json,ia.requirements_json
      FROM image_artifacts ia JOIN image_versions iv ON iv.id=ia.image_version_id AND iv.status='published'
      JOIN images i ON i.id=iv.image_id AND i.status='active'
      WHERE ia.backend_kind=? AND (ia.backend_kind='hyperv' OR EXISTS(
        SELECT 1 FROM image_caches c WHERE c.image_artifact_id=ia.id AND c.node_id=?
          AND c.observed_state='ready' AND c.desired_state='present' AND c.digest_verified_at_ms IS NOT NULL))
      ORDER BY ia.minimum_memory_mib,ia.minimum_scratch_mib,ia.id`,
      [target.backendKind, target.nodeId],
    );
    const networks = await this.db.all<CheckoutQualificationNetwork>(
      `SELECT r.id,r.policy_json FROM network_profiles p JOIN network_profile_revisions r ON r.id=p.current_revision_id WHERE p.status='active' ORDER BY r.id`,
    );
    const free = await this.db.get<{
      cpu: bigint;
      memory: bigint;
      scratch: bigint;
    }>(
      `SELECT
      p.total_cpu_millis-p.system_cpu_millis-COALESCE((SELECT SUM(c.cpu_millis) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state<>'released'),0) cpu,
      p.total_memory_mib-p.system_memory_mib-COALESCE((SELECT SUM(c.memory_mib) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state<>'released'),0) memory,
      p.total_scratch_mib-p.system_scratch_mib-COALESCE((SELECT SUM(c.scratch_mib) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state<>'released'),0) scratch
      FROM nodes n JOIN capacity_pools p ON p.id=n.pool_id WHERE n.id=?`,
      [target.nodeId],
    );
    if (!free || !artifacts.length || !networks.length) return undefined;
    return {
      ...connection,
      deadlineMs: this.deadline(challenge.verificationId, 10 * 60_000),
      artifacts,
      networks,
      capacity: {
        cpuMillis: Number(free.cpu),
        memoryMiB: Number(free.memory),
        scratchMiB: Number(free.scratch),
      },
    };
  }
  /** A consumer's selected immutable replica is readable only from its original terminal save and current verified native connection. */
  async contentScope(
    ownerId: string,
    versionId: string,
    replicaId: string,
    locationRef: string,
    evidenceJson: string,
  ) {
    const row = await this.db.get<{
      evidence_json: string;
      enrollment_id: string;
      stop_point_id: string;
    }>(
      `SELECT s.evidence_json,e.id enrollment_id,c.stop_point_id FROM checkout_storage_replicas s
       JOIN checkout_storage_return_confirmations c ON c.owner_id=s.owner_id AND c.save_operation_id=json_extract(s.evidence_json,'$.releaseAuthority.saveFence.operationId') AND c.released_at_ms IS NOT NULL
       JOIN nodes n ON n.id=json_extract(s.evidence_json,'$.releaseAuthority.nodeId') AND n.runtime_identity_id=json_extract(s.evidence_json,'$.releaseAuthority.identity.runtimeIdentityId')
       JOIN host_enrollments e ON e.machine_id=n.machine_id AND e.device_credential_hash IS NOT NULL
       WHERE s.owner_id=? AND s.version_id=? AND s.id=? AND s.kind='local' AND s.location_ref=? AND s.evidence_json=?
         AND json_type(s.evidence_json,'$.releaseAuthority')='object'
         AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=s.owner_id AND gc.replica_id=s.id)
          AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions gc WHERE gc.owner_id=s.owner_id AND gc.replica_id=s.id)
         AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims gc WHERE gc.owner_id=s.owner_id AND gc.version_id=s.version_id)`,
      [ownerId, versionId, replicaId, locationRef, evidenceJson],
    );
    if (!row) return undefined;
    const evidence = JSON.parse(row.evidence_json) as {
      releaseAuthority: StorageReleaseAuthority;
    };
    const origin = evidence.releaseAuthority;
    if (
      (origin.backendKind !== "hyperv" && origin.backendKind !== "tart") ||
      !(await this.reclaim.verifyReleased(ownerId, origin))
    )
      return undefined;
    const current = await this.connection(
      origin.nodeId,
      origin.identity.runtimeIdentityId,
      origin.nativeRuntimeNamespaceId,
      origin.backendKind,
    );
    if (!current || current.installationId !== origin.identity.installationId)
      return undefined;
    const reverse = await new SQLiteProviderConnectionStore(
      this.db,
    ).vmDeviceRevision(current.activeConnectionRevisionId, origin.backendKind);
    if (
      reverse &&
      (reverse.cleanupOnly ||
        reverse.enrollmentId !== row.enrollment_id ||
        reverse.namespaceId !== current.nativeRuntimeNamespaceId ||
        reverse.revisionId !== current.activeConnectionRevisionId)
    )
      return undefined;
    return {
      ...current,
      enrollmentId: row.enrollment_id,
      stopPointId: row.stop_point_id,
      original: origin.identity,
      saveFence: origin.saveFence,
      evidence,
    };
  }
  /** Only a durable Storage grant, after original terminal proof, can use current same-native Runtime authority. */
  async reclaimScope(grant: StorageReclaimGrant) {
    if (!(await this.reclaim.verifyReleased(grant.ownerId, grant.origin)))
      return undefined;
    const row = await this.db.get<{
      grant_json: string;
      proof_json: string | null;
    }>(
      "SELECT grant_json,proof_json FROM checkout_storage_native_reclaim_grants WHERE owner_id=? AND grant_id=?",
      [grant.ownerId, grant.grantId],
    );
    if (
      !row ||
      row.proof_json ||
      !isDeepStrictEqual(JSON.parse(row.grant_json), grant)
    )
      return undefined;
    const { origin } = grant;
    const connection = await this.connection(
      origin.nodeId,
      origin.identity.runtimeIdentityId,
      origin.nativeRuntimeNamespaceId,
      origin.backendKind,
    );
    if (
      !connection ||
      connection.installationId !== origin.identity.installationId
    )
      return undefined;
    const replica =
      grant.target.kind === "version"
        ? await this.db.get<{ location_ref: string; evidence_json: string }>(
            "SELECT location_ref,evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND version_id=? AND kind='local'",
            [grant.ownerId, grant.replicaId, grant.target.id],
          )
        : undefined;
    if (!replica || replica.location_ref !== grant.locationRef)
      return undefined;
    return {
      ...connection,
      deadlineMs: this.deadline(grant.grantId, 120_000),
      original: origin.identity,
      evidence: JSON.parse(replica.evidence_json) as unknown,
    };
  }
}
