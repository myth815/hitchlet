import {
  recoveredDockerBindingsSql,
  retiredGuestAccessRevokedSql,
} from "./recovered-docker.js";
import { isIPv4 } from "node:net";
import {
  HostEnrollmentAttachmentSchema,
  HyperVNodeRuntimeConfigSchema,
  type HostEnrollmentAttachment,
} from "@hitchlet/contracts/admin";
import {
  vmAllocationIdentitySchema,
  type VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import type { z } from "zod";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { ClaimedImageCacheOperation } from "@hitchlet/images";
import type { Storage } from "../index.js";
import { parseJson } from "../admin-row-values.js";
import { delegatedAuthorityUntilSql } from "../tickets/delegation-authority.js";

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

/** SSH and socket identity from a committed Hyper-V guest delivery. */
export interface HyperVGuestDockerTarget {
  readonly identity: VmAllocationIdentity;
  readonly vmId: string;
  readonly controlVersion: number;
  readonly guestSystemUuid: string | null;
  readonly guestHost: string;
  readonly engineId: string;
  readonly ssh: NonNullable<
    z.infer<typeof HyperVNodeRuntimeConfigSchema>["infrastructureGuest"]
  >;
  readonly relay: z.infer<typeof HyperVNodeRuntimeConfigSchema>["sshRelay"];
}

/** The authenticated source of one durable SSH connection revision. */
export type DockerSshRevision =
  | {
      readonly attachment: HostEnrollmentAttachment;
      readonly secretVersionRef: string;
    }
  | {
      readonly guest: HyperVGuestDockerTarget;
      readonly secretVersionRef: string;
    };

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
   * Lists current SSH Docker Nodes for independent Runtime observations.
   * @returns Node identities and their configured Runtime associations.
   */
  async dockerNodes(): Promise<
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
      "SELECT n.id,n.runtime_identity_id,r.native_id,n.config_json FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.backend_kind='docker'",
    );
    return nodes.map((node) => ({
      id: node.id,
      runtimeIdentityId: node.runtime_identity_id,
      nativeEngineId: node.native_id,
      runtimeProfile: () => parseJson(node.config_json).runtimeProfile,
    }));
  }

  /**
   * Reads the pinned SSH attachment from a direct Docker connection revision.
   * @param revisionId - Authorized immutable connection revision.
   * @returns Bound attachment if this revision uses SSH and the enrollment still matches.
   */
  public async dockerSshRevision(
    revisionId: string,
    cleanup = false,
  ): Promise<DockerSshRevision | undefined> {
    const scope = await this.db.get<{
      allocation: string;
      generation: number | bigint;
      vmId: string;
      engineId: string;
      secretVersionRef: string;
    }>(
      `SELECT r.provider_endpoint_id AS allocation, json_extract(r.config_json,'$.guestGeneration') AS generation,
           json_extract(r.config_json,'$.guestVmId') AS vmId, i.native_id AS engineId, r.secret_version_ref AS secretVersionRef
      FROM provider_connection_revisions r
      JOIN runtime_identities i ON i.id=r.verified_runtime_identity_id AND i.native_kind='docker_engine'
      WHERE r.id=? AND r.endpoint_ref LIKE 'ssh://%' AND r.secret_version_ref IS NOT NULL
        AND json_extract(r.config_json,'$.transport')='ssh'
        AND json_extract(r.config_json,'$.scope')='hyperv-guest'`,
      [revisionId],
    );
    if (scope) {
      const guest = await this.hyperVGuestDockerTarget(
        scope.allocation,
        cleanup,
      );
      return guest &&
        guest.identity.generation === Number(scope.generation) &&
        guest.vmId === scope.vmId &&
        guest.engineId === scope.engineId
        ? { guest, secretVersionRef: scope.secretVersionRef }
        : undefined;
    }
    const row = await this.db.get<{
      attachment: string;
      secretVersionRef: string;
    }>(
      `SELECT json_extract(r.config_json,'$.attachment') AS attachment, r.secret_version_ref AS secretVersionRef
         FROM provider_connection_revisions r
         JOIN runtime_identities i ON i.id=r.verified_runtime_identity_id AND i.native_kind='docker_engine'
         JOIN host_enrollments e ON e.id=r.provider_endpoint_id AND e.machine_id IS NOT NULL
        WHERE r.id=? AND r.endpoint_ref LIKE 'ssh://%' AND r.secret_version_ref IS NOT NULL
          AND json_extract(r.config_json,'$.transport')='ssh'
          AND e.host_identity=json_extract(r.config_json,'$.attachment.identity')
          AND json_extract(e.attachment_json,'$.host')
              =json_extract(r.config_json,'$.attachment.host')
          AND json_extract(e.attachment_json,'$.port')
              =json_extract(r.config_json,'$.attachment.port')
          AND json_extract(e.attachment_json,'$.hostKey')
              =json_extract(r.config_json,'$.attachment.hostKey')`,
      [revisionId],
    );
    if (!row) return undefined;
    const attachment = HostEnrollmentAttachmentSchema.safeParse(
      JSON.parse(row.attachment),
    );
    return attachment.success
      ? { attachment: attachment.data, secretVersionRef: row.secretVersionRef }
      : undefined;
  }

  public async dockerDeviceRevision(revisionId: string) {
    return this.db.get<{ enrollmentId: string; engineId: string }>(
      `SELECT e.id AS enrollmentId,i.native_id AS engineId FROM provider_connection_revisions r
       JOIN runtime_identities i ON i.id=r.verified_runtime_identity_id AND i.native_kind='docker_engine'
       JOIN host_enrollments e ON e.id=r.provider_endpoint_id
       WHERE r.id=? AND r.endpoint_ref='device://'||e.id
         AND json_extract(r.config_json,'$.transport')='device'
         AND e.machine_id IS NOT NULL AND e.device_credential_hash IS NOT NULL`,
      [revisionId],
    );
  }

  /**
   * Resolves the current SSH transport for an image-cache operation's original Engine.
   * @param operation - Frozen Node, Engine, endpoint, and revision from the cache claim.
   * @returns The active revision from the same connection and endpoint, when usable.
   */
  public async dockerImageCacheRevision(
    operation: Pick<
      ClaimedImageCacheOperation,
      | "nodeId"
      | "runtimeIdentityId"
      | "nativeEngineId"
      | "connectionRevisionId"
      | "providerEndpointId"
    >,
  ): Promise<string | undefined> {
    const row = await this.db.get<{ revisionId: string }>(
      `SELECT active.id AS revisionId
         FROM nodes n
         JOIN runtime_identities i ON i.id=n.runtime_identity_id
           AND i.backend_kind='docker' AND i.native_kind='docker_engine'
         JOIN provider_connections c ON c.id=n.provider_connection_id
           AND c.runtime_identity_id=i.id AND c.backend_kind='docker'
         JOIN provider_connection_revisions frozen ON frozen.id=? AND frozen.connection_id=c.id
           AND frozen.verified_runtime_identity_id=i.id
         JOIN provider_connection_revisions active ON active.id=c.current_revision_id
           AND active.connection_id=c.id AND active.verified_runtime_identity_id=i.id
           AND active.provider_endpoint_id=frozen.provider_endpoint_id
        WHERE n.id=? AND n.backend_kind='docker' AND i.id=? AND i.native_id=?
          AND frozen.provider_endpoint_id=?
          AND (
            (frozen.endpoint_ref LIKE 'ssh://%' AND json_extract(frozen.config_json,'$.transport')='ssh'
             AND active.endpoint_ref LIKE 'ssh://%' AND json_extract(active.config_json,'$.transport')='ssh'
             AND active.secret_version_ref IS NOT NULL)
            OR (frozen.endpoint_ref=active.endpoint_ref AND active.endpoint_ref LIKE 'device://%'
             AND json_extract(frozen.config_json,'$.transport')='device'
             AND json_extract(active.config_json,'$.transport')='device')
          )`,
      [
        operation.connectionRevisionId,
        operation.nodeId,
        operation.runtimeIdentityId,
        operation.nativeEngineId,
        operation.providerEndpointId,
      ],
    );
    return row?.revisionId;
  }

  /**
   * Resolves a VM's previously authenticated guest address and frozen SSH profile.
   * @param allocationId - Platform-owned Ubuntu allocation as recorded by delivery.
   * @returns The exact running guest and its verified daemon, when present.
   */
  public async hyperVGuestDockerTarget(
    allocationId: string,
    cleanup = false,
  ): Promise<HyperVGuestDockerTarget | undefined> {
    const row = await this.db.get<{
      identity: string;
      profile: string;
      vmId: string;
      controlVersion: bigint;
      guestSystemUuid: string | null;
      guestHost: string;
      engineId: string;
      artifact: string;
    }>(
      `SELECT json_extract(o.result_json,'$.identity') AS identity,a.control_version AS controlVersion,
           json_extract(o.intent_json,'$.runtimeConfig.runtimeProfile') AS profile,
           json_extract(o.result_json,'$.infrastructure.vmId') AS vmId,
           json_extract(o.result_json,'$.infrastructure.guestSystemUuid') AS guestSystemUuid,
           json_extract(o.result_json,'$.infrastructure.guestHost') AS guestHost,
           json_extract(o.result_json,'$.infrastructure.engineId') AS engineId,
           i.artifact_ref AS artifact
      FROM hyperv_ubuntu_bases b JOIN allocations a ON a.id=b.allocation_id
      JOIN image_artifacts i ON i.id=a.image_artifact_id AND i.backend_kind='hyperv'
      JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
        AND o.kind='allocation.provision' AND o.state='succeeded'
      WHERE a.id=? AND a.cleanup_status<>'complete'
        AND (?=1 OR (a.observed_state<>'absent' AND NOT EXISTS(SELECT 1 FROM host_retirements r
          WHERE r.machine_id=a.machine_id AND r.retired_at_ms IS NOT NULL)))
        AND json_extract(o.result_json,'$.identity.allocationId')=a.id
        AND json_extract(o.result_json,'$.identity.runtimeIdentityId')=a.runtime_identity_id
        AND json_extract(o.result_json,'$.identity.operationId')=o.id
        AND json_extract(o.result_json,'$.identity.generation')=a.generation
        AND json_extract(o.result_json,'$.identity.connectionRevisionId')=o.connection_revision_id
        AND json_extract(o.result_json,'$.infrastructure.guestHost') IS NOT NULL
      ORDER BY o.updated_at_ms DESC,o.id LIMIT 1`,
      [allocationId, cleanup ? 1 : 0],
    );
    if (
      !row ||
      !row.identity ||
      !row.profile ||
      !row.vmId ||
      !row.engineId ||
      !isIPv4(row.guestHost)
    )
      return undefined;
    const identity = vmAllocationIdentitySchema.safeParse(
      parseJson(row.identity),
    );
    const profile = HyperVNodeRuntimeConfigSchema.safeParse(
      parseJson(row.profile),
    );
    if (
      !identity.success ||
      !profile.success ||
      !profile.data.infrastructureGuest ||
      profile.data.infrastructureGuest.artifactRef !== row.artifact
    ) {
      return undefined;
    }
    return {
      identity: identity.data,
      vmId: row.vmId,
      controlVersion: Number(row.controlVersion),
      guestSystemUuid: row.guestSystemUuid,
      guestHost: row.guestHost,
      engineId: row.engineId,
      ssh: profile.data.infrastructureGuest,
      relay: profile.data.sshRelay,
    };
  }

  /**
   * Reads the current guest key activated for the same VM during SSH takeover.
   * @param allocationId - Original Ubuntu allocation.
   * @param generation - Its frozen provisioning generation.
   * @returns The active direct-child SSH credential reference, if the Engine is attached.
   */
  public async hyperVGuestDockerCredential(
    allocationId: string,
    generation: number,
  ): Promise<string | undefined> {
    const row = await this.db.get<{ secretRef: string }>(
      `SELECT r.secret_version_ref AS secretRef
      FROM hyperv_ubuntu_bases b JOIN nodes n ON n.id=b.docker_node_id
      JOIN provider_connections c ON c.id=n.provider_connection_id AND c.runtime_identity_id=n.runtime_identity_id
      JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
        AND r.verified_runtime_identity_id=n.runtime_identity_id
      WHERE b.allocation_id=? AND r.provider_endpoint_id=b.allocation_id AND c.enabled=1
        AND json_extract(r.config_json,'$.scope')='hyperv-guest'
        AND json_extract(r.config_json,'$.guestGeneration')=?`,
      [allocationId, generation],
    );
    return row?.secretRef;
  }

  /**
   * Resolves the currently activated transport linked to the original Docker allocation.
   * @param identity - Frozen allocation and runtime identities selected for the operation.
   * @param cleanup - Active cleanup ownership, when a returned Engine may supply transport.
   * @returns The verified transport and the original Node's runtime configuration.
   */
  async dockerAllocation(
    identity: ProvisionPlan["identity"],
    cleanup: ProvisionPlan["cleanupAuthorization"],
  ): Promise<
    | {
        revisionId: string;
        endpointRef: string;
        providerEndpointId: string;
        nativeEngineId: string;
        recoveredGuest: boolean;
        runtimeProfile: unknown;
        providerEvidence: { dockerVersion: string };
        protection: { revisionId: string; rules: unknown } | undefined;
      }
    | undefined
  > {
    const row = await this.db.get<
      Record<string, string | number | bigint | null>
    >(
      `WITH recovered AS (${recoveredDockerBindingsSql})
       SELECT r.id actual_revision_id,r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,
              r.evidence_json,ri.native_id,n.config_json,
              recovered.revision_id IS NOT NULL AND json_extract(r.config_json,'$.scope')='hyperv-guest' AS recovered_guest,
              (SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AS effective_deny_id,
              (SELECT management_deny_rules_json FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AS effective_deny_rules
         FROM allocations a
         JOIN runtime_identities ri ON ri.id=a.runtime_identity_id
         JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=ri.id
         JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=ri.id
         JOIN provider_connection_revisions frozen ON frozen.id=? AND frozen.connection_id=pc.id
           AND frozen.verified_runtime_identity_id=ri.id
         JOIN provider_connection_revisions current ON current.id=pc.current_revision_id AND current.connection_id=pc.id
           AND current.verified_runtime_identity_id=ri.id
         LEFT JOIN operations cleanup ON cleanup.id=? AND cleanup.allocation_id=a.id
           AND cleanup.kind='allocation.cleanup' AND cleanup.state='running'
           AND cleanup.connection_revision_id=frozen.id AND cleanup.generation=a.generation
           AND cleanup.owner_token=? AND cleanup.version=? AND cleanup.control_version=a.control_version
         LEFT JOIN recovered ON recovered.machine_id=a.machine_id AND recovered.runtime_identity_id=ri.id
           AND cleanup.id IS NOT NULL AND a.desired_state='absent'
         LEFT JOIN host_retirements retirement ON retirement.machine_id=a.machine_id AND retirement.retired_at_ms IS NOT NULL
         JOIN provider_connection_revisions r ON r.id=COALESCE(recovered.revision_id,current.id)
           AND json_extract(r.config_json,'$.transport') IN ('ssh','device')
           AND json_extract(r.config_json,'$.transport')=json_extract(frozen.config_json,'$.transport')
        WHERE a.id=? AND ri.id=? AND n.backend_kind='docker'
          AND (retirement.machine_id IS NULL OR json_extract(r.config_json,'$.scope') IS NOT 'hyperv-guest'
            OR (recovered.revision_id IS NOT NULL AND cleanup.locked_until_ms>unixepoch('subsec')*1000
              AND cleanup.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)))`,
      [
        identity.connectionRevisionId,
        cleanup?.cleanupOperationId ?? null,
        cleanup?.ownerToken ?? null,
        cleanup?.operationVersion ?? null,
        identity.allocationId,
        identity.runtimeIdentityId,
      ],
    );
    if (
      !row ||
      typeof row.actual_revision_id !== "string" ||
      typeof row.endpoint_ref !== "string" ||
      typeof row.provider_endpoint_id !== "string" ||
      typeof row.native_id !== "string" ||
      typeof row.config_json !== "string"
    )
      return undefined;
    const evidence: Record<string, unknown> = parseJson(
      String(row.evidence_json),
    );
    if (
      typeof evidence.dockerVersion !== "string" ||
      (evidence.transport !== "ssh" && evidence.transport !== "device")
    )
      throw new Error("Current Docker connection evidence is invalid");
    return {
      revisionId: row.actual_revision_id,
      endpointRef: row.endpoint_ref,
      providerEndpointId: row.provider_endpoint_id,
      nativeEngineId: row.native_id,
      recoveredGuest: Boolean(row.recovered_guest),
      runtimeProfile: parseJson(row.config_json).runtimeProfile,
      providerEvidence: {
        dockerVersion: evidence.dockerVersion,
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

  /** Reads separate storage and authorization records for a retired guest allocation. */
  async retiredGuestDependencies(identity: ProvisionPlan["identity"]) {
    const allocation = await this.db.get<{ accessSecretRef: string | null }>(
      `SELECT a.access_secret_ref AS accessSecretRef FROM allocations a
        WHERE a.id=? AND a.generation=? AND a.control_version=? AND a.desired_state='absent'
          AND ${retiredGuestAccessRevokedSql("a.id")}`,
      [identity.allocationId, identity.generation, identity.controlVersion],
    );
    if (!allocation) return undefined;
    const [storageGrants, references] = await Promise.all([
      this.db.all<{
        id: string;
        revisionId: string;
        target: string;
        mode: string;
        authorizedSubpath: string;
      }>(
        `SELECT g.id,g.storage_profile_revision_id AS revisionId,g.mount_path AS target,g.mode,g.authorized_subpath AS authorizedSubpath
          FROM allocations a JOIN ticket_storage_grants g ON g.ticket_id=a.ticket_id WHERE a.id=?`,
        [identity.allocationId],
      ),
      this.db.all<{
        kind: string;
        id: string | null;
        source: string | null;
        target: string | null;
        mode: string | null;
        persistent: bigint | null;
      }>(
        `SELECT kind,provider_id AS id,json_extract(details_json,'$.source') AS source,
          json_extract(details_json,'$.target') AS target,json_extract(details_json,'$.mode') AS mode,
          json_extract(details_json,'$.persistent') AS persistent
          FROM managed_resources
          WHERE allocation_id=? AND generation=? AND ownership='reference' AND observed_state<>'absent'`,
        [identity.allocationId, identity.generation],
      ),
    ]);
    return { ...allocation, storageGrants, references };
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
  async toolRuntime(
    target: WorkloadRuntimeTarget,
    includeReturned = false,
  ): Promise<
    | {
        nativeEngineId: string;
        runtimeProfile: unknown;
        managedToolSession: boolean;
        authorizedUntilMs: number;
      }
    | undefined
  > {
    const row = await this.db.get<{
      native_id: string;
      config_json: string;
      managed_session: number | bigint | null;
      authorized_until_ms: number | bigint | null;
    }>(
      `SELECT ri.native_id,n.config_json,
         json_type(o.intent_json,'$.runtimeConfig.runtimeProfile.toolSession')='object' AS managed_session,
         min(l.expires_at_ms,COALESCE(${delegatedAuthorityUntilSql("a.ticket_id")},l.expires_at_ms)) AS authorized_until_ms
       FROM allocations a
       JOIN leases l ON l.allocation_id=a.id AND l.generation=a.generation AND l.state='active'
       JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
       JOIN managed_resources m ON m.allocation_id=a.id AND m.generation=a.generation
       JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
       WHERE a.id=? AND a.generation=? AND a.node_id=? AND ri.id=? AND a.purpose='tenant'
         AND (?=1 OR (a.desired_state='present' AND a.observed_state='running')) AND n.backend_kind='docker'
         AND m.kind='container' AND m.ownership='owned' AND (?=1 OR m.observed_state='present') AND m.provider_id=?
         AND COALESCE(json_extract(m.details_json,'$.memberName'),'workload')='workload'
         AND o.kind='allocation.provision' AND o.state='succeeded' AND o.connection_revision_id=?
         AND (json_extract(o.intent_json,'$.runtimeConfig.runtimeProfile.toolPacksEnabled')=1
              OR json_type(o.intent_json,'$.runtimeConfig.runtimeProfile.toolSession')='object')`,
      [
        target.allocationId,
        target.generation,
        target.nodeId,
        target.runtimeIdentityId,
        includeReturned ? 1 : 0,
        includeReturned ? 1 : 0,
        target.containerId,
        target.connectionRevisionId,
      ],
    );
    if (
      !row ||
      typeof row.native_id !== "string" ||
      typeof row.config_json !== "string" ||
      row.authorized_until_ms === null
    )
      return undefined;
    return {
      nativeEngineId: row.native_id,
      runtimeProfile: parseJson(row.config_json).runtimeProfile,
      managedToolSession: Number(row.managed_session) === 1,
      authorizedUntilMs: Number(row.authorized_until_ms),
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
        transport: "ssh";
      }
    | undefined
  > {
    const row = await this.db.get<{
      endpoint_ref: string;
      provider_endpoint_id: string;
      secret_version_ref: string;
      native_id: string;
      transport: string | null;
    }>(
      "SELECT r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,i.native_id,json_extract(r.config_json,'$.transport') AS transport FROM provider_connection_revisions r JOIN runtime_identities i ON i.id=r.verified_runtime_identity_id WHERE r.id=? AND json_extract(r.config_json,'$.transport')='ssh' AND r.endpoint_ref LIKE 'ssh://%'",
      [revisionId],
    );
    return (
      row && {
        endpointRef: row.endpoint_ref,
        providerEndpointId: row.provider_endpoint_id,
        secretVersionRef: row.secret_version_ref,
        nativeEngineId: row.native_id,
        transport: "ssh",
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
