import {
  type ImagePublicationCandidate,
  type ImagePublicationBatch,
  type ImagePublicationGroup,
  type ImagePublicationOption,
  type ImagePublicationProofTarget,
  type ImagePublicationReceipt,
  type ImagePublicationStore,
} from "@hitchlet/images";
import type { ImageAliasReceipt } from "@hitchlet/inventory";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { parseJson, type Row } from "../admin-row-values.js";

type SQLitePublicationToken =
  | Readonly<{
      kind: "context";
      versionId: string;
      expectedEntityVersion: number;
      manifestJson: string;
      artifactFences: readonly Readonly<{
        id: string;
        artifactRef: string;
        digest: string;
        requirementsJson: string;
        accessRecipeJson: string;
        minimumCpuMillis: number;
        minimumMemoryMiB: number;
        minimumScratchMiB: number;
        architecture: string;
        guestOs: string;
        backendKind: string;
        environmentKind: string;
        variant: string;
      }>[];
    }>
  | Readonly<{
      kind: "candidate";
      fence: Readonly<{
        validationId: string;
        validationVersion: number;
        networkProfileId: string;
        nodeVersion: number;
        capabilitiesJson: string;
        configJson: string;
        connectionRevisionId: string;
        providerEvidenceJson: string;
        networkRevisionId: string;
        platformDenyRevisionId: string;
      }>;
    }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContextToken(
  value: unknown,
): value is Extract<SQLitePublicationToken, { kind: "context" }> {
  return (
    isRecord(value) &&
    value.kind === "context" &&
    typeof value.versionId === "string" &&
    typeof value.expectedEntityVersion === "number" &&
    typeof value.manifestJson === "string" &&
    Array.isArray(value.artifactFences)
  );
}

function isCandidateToken(
  value: unknown,
): value is Extract<SQLitePublicationToken, { kind: "candidate" }> {
  if (
    !isRecord(value) ||
    value.kind !== "candidate" ||
    !isRecord(value.fence)
  ) {
    return false;
  }
  const fence = value.fence;
  return (
    typeof fence.validationId === "string" &&
    typeof fence.validationVersion === "number" &&
    typeof fence.networkProfileId === "string" &&
    typeof fence.nodeVersion === "number" &&
    typeof fence.capabilitiesJson === "string" &&
    typeof fence.configJson === "string" &&
    typeof fence.connectionRevisionId === "string" &&
    typeof fence.providerEvidenceJson === "string" &&
    typeof fence.networkRevisionId === "string" &&
    typeof fence.platformDenyRevisionId === "string"
  );
}

/** Publication reads facts and rechecks every write dependency inside the CAS transaction. */
export class SQLiteImagePublicationStore
  implements ImagePublicationStore<unknown>
{
  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
  ) {}
  async preparePublication(
    versionId: string,
    expected: number,
  ): Promise<ImagePublicationBatch<unknown> | undefined> {
    const version = await this.db.get<Row>(
      "SELECT * FROM image_versions WHERE id=?",
      [versionId],
    );
    if (!version) return undefined;
    if (Number(version.entity_version) !== expected)
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Image version changed before publication",
      );
    const artifacts = await this.db.all<Row>(
      "SELECT * FROM image_artifacts WHERE image_version_id=? ORDER BY id",
      [versionId],
    );
    if (!artifacts.length) return undefined;
    const groups: ImagePublicationGroup<unknown>[] = [];
    for (const artifact of artifacts) {
      const candidates = await this.db.all<Row>(
        `SELECT v.*,a.backend_kind AS current_backend_kind,a.artifact_ref AS current_artifact_ref,a.content_digest AS current_artifact_digest,a.architecture AS current_architecture,a.guest_os AS current_guest_os,a.minimum_cpu_millis AS current_minimum_cpu_millis,a.minimum_memory_mib AS current_minimum_memory_mib,a.minimum_scratch_mib AS current_minimum_scratch_mib,a.requirements_json AS current_requirements,a.access_recipe_json AS current_access_recipe,n.id AS current_node_id,n.runtime_identity_id AS current_runtime_identity_id,ri.native_id AS current_native_runtime_namespace_id,(SELECT installation_id FROM installations WHERE singleton=1) AS current_installation_id,n.capabilities_json AS current_capabilities,n.config_json AS current_config,n.version AS current_node_version,n.admission AS node_admission,pc.current_revision_id,pc.enabled AS current_provider_enabled,cr.evidence_json AS current_provider,cr.endpoint_ref,cr.provider_endpoint_id,cr.secret_version_ref,np.current_revision_id AS current_network,np.status AS current_network_status,d.id AS current_deny,EXISTS(SELECT 1 FROM json_each(v.accepted_contract_json,'$.storageBindings') b JOIN profile_grant_revocations r ON r.storage_profile_revision_id=json_extract(b.value,'$.storageProfileRevisionId')) AS current_storage_revoked,EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=np.current_revision_id) AS current_network_revoked FROM image_validations v JOIN image_artifacts a ON a.id=v.image_artifact_id JOIN nodes n ON n.id=v.node_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=n.backend_kind JOIN provider_connections pc ON pc.id=n.provider_connection_id JOIN provider_connection_revisions cr ON cr.id=pc.current_revision_id JOIN network_profiles np ON np.id=json_extract(v.accepted_contract_json,'$.networkProfileId') JOIN platform_network_deny_revisions d ON d.revision=(SELECT max(revision) FROM platform_network_deny_revisions) WHERE v.image_artifact_id=? ORDER BY v.finished_at_ms DESC`,
        [String(artifact.id)],
      );
      const options: ImagePublicationOption<unknown>[] = [];
      for (const row of candidates) {
        const contract = parseJson(String(row.accepted_contract_json));
        const checks = parseJson(String(row.checks_json));
        const config = parseJson(String(row.current_config)) as Record<
          string,
          unknown
        >;
        const caps = parseJson(String(row.current_capabilities)) as Record<
          string,
          unknown
        >;
        const providerEvidence = parseJson(
          String(row.current_provider),
        ) as Record<string, unknown>;
        const minimumResources = {
          cpuMillis: Number(row.current_minimum_cpu_millis),
          memoryMiB: Number(row.current_minimum_memory_mib),
          scratchMiB: Number(row.current_minimum_scratch_mib),
        };
        const candidate: ImagePublicationCandidate = {
          state: String(row.state),
          testOutcome: String(row.test_outcome),
          cleanupStatus: String(row.cleanup_status),
          reportId: row.report_id === null ? null : String(row.report_id),
          evidenceExpiresAtMs:
            row.evidence_expires_at_ms === null
              ? null
              : Number(row.evidence_expires_at_ms),
          executionMode: String(config.executionMode),
          providerEnabled: Number(row.current_provider_enabled) === 1,
          networkStatus: String(row.current_network_status),
          nodeAdmission: String(row.node_admission),
          storageGrantRevoked: Number(row.current_storage_revoked) === 1,
          networkGrantRevoked: Number(row.current_network_revoked) === 1,
          contract,
          artifact: {
            id: String(artifact.id),
            backendKind: String(artifact.backend_kind),
            environmentKind: String(artifact.environment_kind),
            variant: String(artifact.variant),
            contentDigest: String(artifact.content_digest),
            artifactRef: String(artifact.artifact_ref),
            architecture: String(artifact.architecture),
            guestOs: String(artifact.guest_os),
            minimumResources,
            requirements: parseJson(String(artifact.requirements_json)),
            accessRecipe: parseJson(String(artifact.access_recipe_json)),
          },
          versionManifest: parseJson(String(version.manifest_json)),
          checks,
          currentCapabilities: caps,
          currentConfig: config,
          currentProviderEvidence: providerEvidence,
          currentConnectionRevisionId: String(row.current_revision_id),
          currentNetworkRevisionId: String(row.current_network),
          currentPlatformDenyRevisionId: String(row.current_deny),
        };
        const target: ImagePublicationProofTarget = {
          endpointUrl: String(row.endpoint_ref),
          environmentId: String(row.provider_endpoint_id),
          secretVersionRef: String(row.secret_version_ref),
          expected: providerEvidence,
          backendKind: String(row.current_backend_kind),
          installationId: String(row.current_installation_id),
          nodeId: String(row.current_node_id),
          runtimeIdentityId: String(row.current_runtime_identity_id),
          nativeRuntimeNamespaceId: String(
            row.current_native_runtime_namespace_id,
          ),
          connectionRevisionId: String(row.current_revision_id),
          config,
          artifactRef: String(row.current_artifact_ref),
          digest: String(row.current_artifact_digest),
          architecture: String(row.current_architecture),
          guestOs: String(row.current_guest_os),
        };
        const token: SQLitePublicationToken = {
          kind: "candidate",
          fence: {
            validationId: String(row.id),
            validationVersion: Number(row.version),
            networkProfileId: String(contract.networkProfileId),
            nodeVersion: Number(row.current_node_version),
            capabilitiesJson: String(row.current_capabilities),
            configJson: String(row.current_config),
            connectionRevisionId: String(row.current_revision_id),
            providerEvidenceJson: String(row.current_provider),
            networkRevisionId: String(row.current_network),
            platformDenyRevisionId: String(row.current_deny),
          },
        };
        options.push({ candidate, target, token });
      }
      groups.push({ options });
    }
    return {
      token: {
        kind: "context",
        versionId,
        expectedEntityVersion: expected,
        manifestJson: String(version.manifest_json),
        artifactFences: artifacts.map((artifact) => ({
          id: String(artifact.id),
          artifactRef: String(artifact.artifact_ref),
          digest: String(artifact.content_digest),
          requirementsJson: String(artifact.requirements_json),
          accessRecipeJson: String(artifact.access_recipe_json),
          minimumCpuMillis: Number(artifact.minimum_cpu_millis),
          minimumMemoryMiB: Number(artifact.minimum_memory_mib),
          minimumScratchMiB: Number(artifact.minimum_scratch_mib),
          architecture: String(artifact.architecture),
          guestOs: String(artifact.guest_os),
          backendKind: String(artifact.backend_kind),
          environmentKind: String(artifact.environment_kind),
          variant: String(artifact.variant),
        })),
      },
      groups,
    };
  }

  async commitPublication(
    contextTokenValue: unknown,
    candidateTokenValues: readonly unknown[],
  ): Promise<ImagePublicationReceipt | undefined> {
    if (!isContextToken(contextTokenValue))
      throw new TypeError("Invalid image publication context token");
    const contextToken = contextTokenValue;
    const { versionId, expectedEntityVersion: expected } = contextToken;
    const selected = candidateTokenValues.map((token) => {
      if (!isCandidateToken(token))
        throw new TypeError("Invalid image publication candidate token");
      return token.fence;
    });
    const commitTime = this.now();
    const statements: Statement[] = selected.map((fence) => ({
      kind: "run",
      sql: `UPDATE image_validations SET version=version WHERE id=? AND EXISTS(SELECT 1 AS matched FROM image_validations v JOIN nodes n ON n.id=v.node_id JOIN provider_connections pc ON pc.id=n.provider_connection_id JOIN provider_connection_revisions cr ON cr.id=pc.current_revision_id JOIN network_profiles np ON np.id=? WHERE v.id=? AND v.version=? AND v.state='succeeded' AND v.test_outcome='passed' AND v.report_id IS NOT NULL AND v.cleanup_status='complete' AND (json_extract(n.config_json,'$.executionMode')='docker' OR ((v.evidence_expires_at_ms IS NULL OR v.evidence_expires_at_ms>?) AND julianday(json_extract(n.capabilities_json,'$.expiresAt'))>julianday(?,'unixepoch'))) AND NOT EXISTS(SELECT 1 FROM json_each(v.accepted_contract_json,'$.storageBindings') b JOIN profile_grant_revocations r ON r.storage_profile_revision_id=json_extract(b.value,'$.storageProfileRevisionId')) AND n.version=? AND n.capabilities_json=? AND n.config_json=? AND n.admission='enabled' AND pc.enabled=1 AND pc.current_revision_id=? AND cr.evidence_json=? AND np.status='active' AND np.current_revision_id=? AND ?=(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=np.current_revision_id))`,
      params: [
        fence.validationId,
        fence.networkProfileId,
        fence.validationId,
        fence.validationVersion,
        commitTime,
        commitTime / 1000,
        fence.nodeVersion,
        fence.capabilitiesJson,
        fence.configJson,
        fence.connectionRevisionId,
        fence.providerEvidenceJson,
        fence.networkRevisionId,
        fence.platformDenyRevisionId,
      ],
      expectChanges: 1,
    }));
    statements.push({
      kind: "run",
      sql: "UPDATE image_versions SET status='published',entity_version=entity_version+1,published_at_ms=?,updated_at_ms=? WHERE id=? AND entity_version=? AND status IN ('draft','validating') AND manifest_json=? AND (SELECT count(*) FROM image_artifacts WHERE image_version_id=?)=?",
      params: [
        commitTime,
        commitTime,
        versionId,
        expected,
        contextToken.manifestJson,
        versionId,
        contextToken.artifactFences.length,
      ],
      expectChanges: 1,
    });
    for (const artifact of contextToken.artifactFences) {
      statements.push({
        kind: "run",
        sql: "UPDATE image_artifacts SET id=id WHERE id=? AND artifact_ref=? AND content_digest=? AND requirements_json=? AND access_recipe_json=? AND minimum_cpu_millis=? AND minimum_memory_mib=? AND minimum_scratch_mib=? AND architecture=? AND guest_os=? AND image_version_id=? AND backend_kind=? AND environment_kind=? AND variant=?",
        params: [
          artifact.id,
          artifact.artifactRef,
          artifact.digest,
          artifact.requirementsJson,
          artifact.accessRecipeJson,
          artifact.minimumCpuMillis,
          artifact.minimumMemoryMiB,
          artifact.minimumScratchMiB,
          artifact.architecture,
          artifact.guestOs,
          versionId,
          artifact.backendKind,
          artifact.environmentKind,
          artifact.variant,
        ],
        expectChanges: 1,
      });
    }
    await this.db.batchTransaction(statements);
    return {
      versionId,
      status: "published" as const,
      entityVersion: expected + 1,
    };
  }

  async moveAlias(
    imageId: string,
    alias: string,
    versionId: string,
    expectedVersion: number,
  ): Promise<ImageAliasReceipt> {
    const statement: Statement =
      expectedVersion === 0
        ? {
            kind: "run",
            sql: "INSERT INTO image_aliases(image_id,alias,image_version_id) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM image_versions WHERE id=? AND image_id=? AND status='published')",
            params: [imageId, alias, versionId, versionId, imageId],
            expectChanges: 1,
          }
        : {
            kind: "run",
            sql: "UPDATE image_aliases SET image_version_id=?,version=version+1 WHERE image_id=? AND alias=? AND version=? AND EXISTS(SELECT 1 FROM image_versions WHERE id=? AND image_id=? AND status='published')",
            params: [
              versionId,
              imageId,
              alias,
              expectedVersion,
              versionId,
              imageId,
            ],
            expectChanges: 1,
          };
    await this.db.batchTransaction([statement]);
    return { imageId, alias, versionId, version: expectedVersion + 1 };
  }
}
