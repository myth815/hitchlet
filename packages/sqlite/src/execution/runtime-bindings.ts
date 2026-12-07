import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { Storage } from "../index.js";
import { parseJson } from "../admin-row-values.js";

type VmRuntimeRow = Readonly<{
  installation_id: string;
  runtime_identity_id: string;
  native_runtime_namespace_id: string;
  connection_revision_id: string;
  config_json: string;
}>;

/** Immutable VM runtime binding decoded from a matching operation and Node. */
export type VmRuntimeFacts = Readonly<{
  installationId: string;
  runtimeIdentityId: string;
  nativeRuntimeNamespaceId: string;
  connectionRevisionId: string;
  config: Record<string, unknown>;
}>;

/** Workload identity that authorizes access to a native tool binding. */
export type WorkloadRuntimeTarget = Readonly<{
  allocationId: string;
  generation: number;
  containerId: string;
  connectionRevisionId: string;
  runtimeIdentityId: string;
  nodeId: string;
}>;

/** Reads and records Runtime bindings for the original allocation and operation. */
export class SQLiteRuntimeBindings {
  /**
   * Opens a view of Runtime bindings in the installation ledger.
   * @param db - Active SQLite storage.
   */
  constructor(private readonly db: Storage) {}

  /**
   * Gets the configured Runtime profile for the exact node and runtime identity.
   * @param nodeId - Hitchlet Node chosen by the operation.
   * @param runtimeIdentityId - Original runtime identity.
   * @returns The configured Runtime profile and current installation when present.
   */
  async nodeRuntimeProfile(
    nodeId: string,
    runtimeIdentityId: string,
  ): Promise<
    | {
        runtimeProfile: unknown;
        installationId: string;
      }
    | undefined
  > {
    const row = await this.db.get<{
      config_json: string;
      installation_id: string;
    }>(
      "SELECT n.config_json,i.installation_id FROM nodes n JOIN installations i ON i.singleton=1 WHERE n.id=? AND n.runtime_identity_id=?",
      [nodeId, runtimeIdentityId],
    );
    return (
      row && {
        runtimeProfile: parseJson(row.config_json).runtimeProfile,
        installationId: row.installation_id,
      }
    );
  }

  /**
   * Lists current Portainer Nodes for independent Runtime observations.
   * @returns Node identities and their configured Runtime associations.
   */
  async portainerNodes(): Promise<
    ReadonlyArray<{
      id: string;
      runtimeIdentityId: string;
      nativeEngineId: string;
      runtimeProfile(): unknown;
    }>
  > {
    const nodes = await this.db.all<{
      id: string;
      runtime_identity_id: string;
      native_id: string;
      config_json: string;
    }>(
      "SELECT n.id,n.runtime_identity_id,r.native_id,n.config_json FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.backend_kind='portainer'",
    );
    return nodes.map((node) => ({
      id: node.id,
      runtimeIdentityId: node.runtime_identity_id,
      nativeEngineId: node.native_id,
      runtimeProfile: () => parseJson(node.config_json).runtimeProfile,
    }));
  }

  /**
   * Resolves the currently activated transport linked to the original Portainer allocation.
   * @param identity - Frozen allocation and runtime identities selected for the operation.
   * @returns Configuration, endpoint and credential reference for the original runtime.
   */
  async portainerAllocation(identity: ProvisionPlan["identity"]): Promise<
    | {
        revisionId: string;
        endpointRef: string;
        providerEndpointId: string;
        secretVersionRef: string;
        nativeEngineId: string;
        runtimeProfile: unknown;
        providerEvidence: { dockerVersion: string; portainerVersion: string };
        protection: { revisionId: string; rules: unknown } | undefined;
      }
    | undefined
  > {
    const row = await this.db.get<
      Record<string, string | number | bigint | null>
    >(
      "SELECT r.id actual_revision_id,r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,r.evidence_json,ri.native_id,n.config_json,(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AS effective_deny_id,(SELECT management_deny_rules_json FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AS effective_deny_rules FROM provider_connection_revisions r JOIN runtime_identities ri ON ri.id=r.verified_runtime_identity_id JOIN allocations a ON a.id=? AND a.runtime_identity_id=ri.id JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=ri.id JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=ri.id WHERE r.id=pc.current_revision_id AND r.verified_runtime_identity_id=? AND ri.id=? AND n.backend_kind='portainer'",
      [
        identity.allocationId,
        identity.runtimeIdentityId,
        identity.runtimeIdentityId,
      ],
    );
    if (
      !row ||
      typeof row.actual_revision_id !== "string" ||
      typeof row.endpoint_ref !== "string" ||
      typeof row.provider_endpoint_id !== "string" ||
      typeof row.secret_version_ref !== "string" ||
      typeof row.native_id !== "string" ||
      typeof row.config_json !== "string"
    )
      return undefined;
    const evidence: Record<string, unknown> = parseJson(
      String(row.evidence_json),
    );
    if (
      typeof evidence.dockerVersion !== "string" ||
      typeof evidence.portainerVersion !== "string"
    )
      throw new Error("Current Portainer transport evidence is invalid");
    return {
      revisionId: row.actual_revision_id,
      endpointRef: row.endpoint_ref,
      providerEndpointId: row.provider_endpoint_id,
      secretVersionRef: row.secret_version_ref,
      nativeEngineId: row.native_id,
      runtimeProfile: parseJson(row.config_json).runtimeProfile,
      providerEvidence: {
        dockerVersion: evidence.dockerVersion,
        portainerVersion: evidence.portainerVersion,
      },
      protection:
        typeof row.effective_deny_id === "string" &&
        typeof row.effective_deny_rules === "string"
          ? {
              revisionId: row.effective_deny_id,
              rules: JSON.parse(row.effective_deny_rules) as unknown,
            }
          : undefined,
    };
  }

  /**
   * Records which activated transport was used to address the operation's original Runtime.
   * @param operationId - Existing durable operation identity.
   * @param revisionId - Activated connection revision used for this request.
   */
  async recordTransportRevision(
    operationId: string,
    revisionId: string,
  ): Promise<void> {
    await this.db.run(
      "UPDATE operations SET result_json=json_set(COALESCE(result_json,'{}'),'$.transportRevisionId',?) WHERE id=?",
      [revisionId, operationId],
    );
  }

  /**
   * Reads the exact live Docker workload approved for runtime tool packages.
   * @param target - Workload and operation binding previously granted by the Controller.
   * @returns The Engine identity and Runtime profile, or undefined after the binding expires.
   */
  async toolRuntime(target: WorkloadRuntimeTarget): Promise<
    | {
        nativeEngineId: string;
        runtimeProfile: unknown;
      }
    | undefined
  > {
    const row = await this.db.get<{ native_id: string; config_json: string }>(
      `SELECT ri.native_id,n.config_json FROM allocations a
       JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
       JOIN managed_resources m ON m.allocation_id=a.id AND m.generation=a.generation
       JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
       WHERE a.id=? AND a.generation=? AND a.node_id=? AND ri.id=? AND a.purpose='tenant'
         AND a.desired_state='present' AND a.observed_state='running' AND n.backend_kind='portainer'
         AND m.kind='container' AND m.ownership='owned' AND m.observed_state='present' AND m.provider_id=?
         AND COALESCE(json_extract(m.details_json,'$.memberName'),'workload')='workload'
         AND o.kind='allocation.provision' AND o.state='succeeded' AND o.connection_revision_id=?
         AND json_extract(o.intent_json,'$.runtimeConfig.runtimeProfile.toolPacksEnabled')=1`,
      [
        target.allocationId,
        target.generation,
        target.nodeId,
        target.runtimeIdentityId,
        target.containerId,
        target.connectionRevisionId,
      ],
    );
    if (
      !row ||
      typeof row.native_id !== "string" ||
      typeof row.config_json !== "string"
    )
      return undefined;
    return {
      nativeEngineId: row.native_id,
      runtimeProfile: parseJson(row.config_json).runtimeProfile,
    };
  }

  /**
   * Reads an immutable Provider connection used to prove credential revocation.
   * @param revisionId - Previously recorded connection revision.
   * @returns Connection facts bound to the native Engine, when present.
   */
  async recoveryRevision(revisionId: string): Promise<
    | {
        endpointRef: string;
        providerEndpointId: string;
        secretVersionRef: string;
        nativeEngineId: string;
      }
    | undefined
  > {
    const row = await this.db.get<{
      endpoint_ref: string;
      provider_endpoint_id: string;
      secret_version_ref: string;
      native_id: string;
    }>(
      "SELECT r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,i.native_id FROM provider_connection_revisions r JOIN runtime_identities i ON i.id=r.verified_runtime_identity_id WHERE r.id=?",
      [revisionId],
    );
    return (
      row && {
        endpointRef: row.endpoint_ref,
        providerEndpointId: row.provider_endpoint_id,
        secretVersionRef: row.secret_version_ref,
        nativeEngineId: row.native_id,
      }
    );
  }

  /**
   * Reads the original installation and Runtime identified by a recovery operation.
   * @param nodeId - Hitchlet Node selected for recovery.
   * @returns Runtime request identity when the Node still exists.
   */
  async recoveryNode(nodeId: string): Promise<
    | {
        installationId: string;
        runtimeIdentityId: string;
        nativeEngineId: string;
      }
    | undefined
  > {
    const row = await this.db.get<{
      installation_id: string;
      runtime_identity_id: string;
      native_id: string;
    }>(
      "SELECT i.installation_id,n.runtime_identity_id,r.native_id FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id JOIN installations i ON i.singleton=1 WHERE n.id=?",
      [nodeId],
    );
    return (
      row && {
        installationId: row.installation_id,
        runtimeIdentityId: row.runtime_identity_id,
        nativeEngineId: row.native_id,
      }
    );
  }

  /**
   * Lists the ownership records needed to reconcile live resources after a recovery.
   * @param nodeId - Hitchlet Node being reconciled.
   * @returns Recorded claims for resources whose cleanup has not completed.
   */
  async recoveryAllocations(nodeId: string): Promise<
    ReadonlyArray<{
      allocationId: string;
      generation: string;
      contractHash: string | null;
      operationId: string | null;
    }>
  > {
    const rows = await this.db.all<{
      id: string;
      generation: bigint;
      contract_hash: string | null;
      operation_id: string | null;
    }>(
      "SELECT a.id,a.generation,r.contract_hash,o.id operation_id FROM allocations a LEFT JOIN resolved_provision_contracts r ON r.id=a.resolved_provision_contract_id LEFT JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE a.node_id=? AND a.cleanup_status<>'complete'",
      [nodeId],
    );
    return rows.map((row) => ({
      allocationId: row.id,
      generation: String(row.generation),
      contractHash: row.contract_hash,
      operationId: row.operation_id,
    }));
  }

  /**
   * Reads the exact runtime binding for an authorized VM provision operation.
   * @param backend - Native VM runtime family.
   * @param identity - Frozen identity tuple from the provision plan.
   * @returns The decoded VM configuration and immutable runtime identities when present.
   */
  async vmProvision(
    backend: "hyperv" | "tart",
    identity: ProvisionPlan["identity"],
  ): Promise<VmRuntimeFacts | undefined> {
    const provider = backend === "hyperv" ? "hyperv" : "tart";
    const nativeKind = backend === "hyperv" ? "hyperv_host" : "tart_host";
    const row = await this.db.get<VmRuntimeRow>(
      `SELECT i.installation_id,a.runtime_identity_id,ri.native_id AS native_runtime_namespace_id,
            operation.connection_revision_id,n.config_json
       FROM allocations a
       JOIN operations operation ON operation.id=? AND operation.allocation_id=a.id
       JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id AND n.backend_kind='${provider}'
       JOIN runtime_identities ri ON ri.id=a.runtime_identity_id AND ri.backend_kind='${provider}' AND ri.native_kind='${nativeKind}'
       JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=ri.id AND pc.backend_kind='${provider}' AND pc.enabled=1
       JOIN provider_connection_revisions current_revision ON current_revision.id=pc.current_revision_id AND current_revision.connection_id=pc.id AND current_revision.verified_runtime_identity_id=ri.id
       JOIN provider_connection_revisions frozen_revision ON frozen_revision.id=operation.connection_revision_id AND frozen_revision.connection_id=pc.id AND frozen_revision.verified_runtime_identity_id=ri.id
       JOIN installations i ON i.singleton=1
      WHERE a.id=? AND a.runtime_identity_id=? AND a.generation=? AND a.control_version=?
        AND operation.generation=a.generation AND operation.control_version=a.control_version
        AND operation.connection_revision_id=? AND i.installation_id=?`,
      [
        identity.operationId,
        identity.allocationId,
        identity.runtimeIdentityId,
        identity.generation,
        identity.controlVersion,
        identity.connectionRevisionId,
        identity.installationId,
      ],
    );
    return row && vmRuntimeFacts(row, provider);
  }
  /**
   * Reads the exact runtime binding for an authorized VM cleanup operation.
   * @param backend - Native VM runtime family.
   * @param identity - Frozen identity tuple from the provision plan.
   * @param authorization - Credentials and version of the claimed cleanup operation.
   * @param controllerEpoch - Current controller epoch used to fence cleanup.
   * @param now - Controller time for expiry of the claim.
   * @returns The decoded VM configuration and immutable runtime identities when present.
   */
  async vmCleanup(
    backend: "hyperv" | "tart",
    identity: ProvisionPlan["identity"],
    authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
    controllerEpoch: number,
    now: number,
  ): Promise<VmRuntimeFacts | undefined> {
    const provider = backend === "hyperv" ? "hyperv" : "tart";
    const nativeKind = backend === "hyperv" ? "hyperv_host" : "tart_host";
    const row = await this.db.get<VmRuntimeRow>(
      `SELECT i.installation_id,a.runtime_identity_id,ri.native_id AS native_runtime_namespace_id,
            cleanup.connection_revision_id,n.config_json
       FROM operations cleanup
       JOIN allocations a ON a.id=cleanup.allocation_id
       JOIN operations created ON created.id=? AND created.allocation_id=a.id AND created.kind='allocation.provision'
       JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id AND n.backend_kind='${provider}'
       JOIN runtime_identities ri ON ri.id=a.runtime_identity_id AND ri.backend_kind='${provider}' AND ri.native_kind='${nativeKind}'
       JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=ri.id AND pc.backend_kind='${provider}'
       JOIN provider_connection_revisions current_revision ON current_revision.id=pc.current_revision_id AND current_revision.connection_id=pc.id AND current_revision.verified_runtime_identity_id=ri.id
       JOIN provider_connection_revisions frozen_revision ON frozen_revision.id=cleanup.connection_revision_id AND frozen_revision.connection_id=pc.id AND frozen_revision.verified_runtime_identity_id=ri.id
       JOIN installations i ON i.singleton=1
      WHERE cleanup.id=? AND cleanup.kind='allocation.cleanup' AND cleanup.state='running'
        AND cleanup.owner_token=? AND cleanup.version=? AND cleanup.locked_until_ms>?
        AND cleanup.generation=a.generation AND cleanup.control_version=a.control_version
        AND cleanup.runtime_identity_id=a.runtime_identity_id AND cleanup.connection_revision_id=?
        AND created.generation=a.generation AND created.runtime_identity_id=a.runtime_identity_id
        AND created.connection_revision_id=cleanup.connection_revision_id AND created.control_version<=a.control_version
        AND json_extract(cleanup.intent_json,'$.purpose')=? AND json_extract(created.intent_json,'$.purpose')=?
        AND json_extract(cleanup.intent_json,'$.executionMode')='${provider}' AND json_extract(created.intent_json,'$.executionMode')='${provider}'
        AND a.purpose=? AND cleanup.controller_epoch=?
        AND cleanup.installation_id IS NULL AND created.installation_id IS NULL
        AND i.controller_epoch=?
        AND a.desired_state='absent' AND a.id=? AND a.runtime_identity_id=?
        AND a.generation=? AND a.control_version=? AND i.installation_id=?
        AND ri.id=? AND pc.id=n.provider_connection_id
        AND current_revision.verified_runtime_identity_id=ri.id
        AND frozen_revision.verified_runtime_identity_id=ri.id`,
      [
        authorization.createOperationId,
        authorization.cleanupOperationId,
        authorization.ownerToken,
        authorization.operationVersion,
        now,
        identity.connectionRevisionId,
        identity.purpose,
        identity.purpose,
        identity.purpose,
        controllerEpoch,
        controllerEpoch,
        identity.allocationId,
        identity.runtimeIdentityId,
        identity.generation,
        identity.controlVersion,
        identity.installationId,
        identity.runtimeIdentityId,
      ],
    );
    return row && vmRuntimeFacts(row, provider);
  }
}

/**
 * Maps a persisted VM binding to the identity and configuration the Runtime expects.
 * @param row - Row verified against the original allocation and operation.
 * @param provider - Native backend selected by the caller.
 * @returns A decoded runtime binding.
 * @throws Error when the exact Node configuration is invalid.
 */
function vmRuntimeFacts(
  row: VmRuntimeRow,
  provider: "hyperv" | "tart",
): VmRuntimeFacts {
  let config: Record<string, unknown>;
  try {
    config = parseJson(row.config_json);
  } catch {
    throw new Error(
      `Exact ${provider === "hyperv" ? "HyperV" : "Tart"} Node configuration is invalid`,
    );
  }
  return {
    config,
    installationId: row.installation_id,
    runtimeIdentityId: row.runtime_identity_id,
    nativeRuntimeNamespaceId: row.native_runtime_namespace_id,
    connectionRevisionId: row.connection_revision_id,
  };
}
