import { randomUUID } from "node:crypto";
import {
  HyperVUbuntuViewSchema,
  type HyperVUbuntuRequest,
} from "@hitchlet/contracts/admin";
import type {
  BindHyperVUbuntuDocker,
  HyperVUbuntuBaseRecord,
  HyperVUbuntuCandidate,
  HyperVUbuntuDockerConnection,
  HyperVUbuntuDrainDecision,
  HyperVUbuntuDrainFacts,
  HyperVUbuntuLifecycleFacts,
  HyperVUbuntuStore,
  HyperVUbuntuWriteOutcome,
  ReserveHyperVUbuntu,
} from "@hitchlet/environments";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import { prepareMachineAdmission } from "../tickets/machine-admission.js";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";

type Row = Record<string, string | bigint | null | undefined>;

/** Persists the platform-owned VM and its child pool in the existing resource ledger. */
export class SQLiteHyperVUbuntuStore implements HyperVUbuntuStore {
  constructor(private readonly db: Storage) {}

  async base(id: string): Promise<HyperVUbuntuBaseRecord | undefined> {
    const row: Row | undefined = await this.db.get<Row>(
      `SELECT b.*,a.generation,a.version AS allocation_version,a.updated_at_ms AS observed_at_ms,
              a.node_id,a.machine_id,a.desired_state,a.observed_state,a.cleanup_status,
              p.id AS root_pool_id,pr.id AS provision_id,pr.state AS provision_state,
              COALESCE(json_extract(pr.result_json,'$.integrity.reason'),json_extract(pr.result_json,'$.diagnostic')) AS diagnostic,
              json_extract(pr.result_json,'$.infrastructure') AS guest,
              (SELECT json_object('cpuMillis',coalesce(sum(c.cpu_millis),0),'memoryMiB',coalesce(sum(c.memory_mib),0),'scratchMiB',coalesce(sum(c.scratch_mib),0))
                 FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state<>'released') AS root_claim,
              CASE WHEN child.id IS NULL THEN NULL ELSE json_object(
                'nodeId',child.id,'poolId',cp.id,
                'total',json_object('cpuMillis',cp.total_cpu_millis,'memoryMiB',cp.total_memory_mib,'scratchMiB',cp.total_scratch_mib),
                'reserve',json_object('cpuMillis',cp.system_cpu_millis,'memoryMiB',cp.system_memory_mib,'scratchMiB',cp.system_scratch_mib),
                'inUse',(SELECT json_object('cpuMillis',coalesce(sum(c.cpu_millis),0),'memoryMiB',coalesce(sum(c.memory_mib),0),'scratchMiB',coalesce(sum(c.scratch_mib),0))
                           FROM capacity_claims c WHERE c.pool_id=cp.id AND c.state<>'released')) END AS docker
         FROM hyperv_ubuntu_bases b JOIN allocations a ON a.id=b.allocation_id
         JOIN nodes n ON n.id=a.node_id JOIN capacity_pools p ON p.id=n.pool_id
         JOIN operations pr ON pr.allocation_id=a.id AND pr.kind='allocation.provision'
         LEFT JOIN nodes child ON child.id=b.docker_node_id LEFT JOIN capacity_pools cp ON cp.id=child.pool_id
        WHERE b.allocation_id=?`,
      [id],
    );
    return row ? decodeBase(row) : undefined;
  }

  async candidates(
    input: HyperVUbuntuRequest,
    now: number,
  ): Promise<readonly HyperVUbuntuCandidate[]> {
    const rows: Row[] = await this.db.all<Row>(
      `SELECT n.machine_id,n.version AS node_version,n.config_json,
              pc.current_revision_id,p.id AS pool_id,av.id AS artifact_id,
              av.artifact_ref,av.content_digest,av.requirements_json,av.access_recipe_json,v.entity_version AS image_version,
              av.guest_os,av.architecture,av.environment_kind,av.minimum_cpu_millis,av.minimum_memory_mib,av.minimum_scratch_mib,
              net.current_revision_id AS network_id,nr.policy_json AS network_policy,deny.id AS deny_id
         FROM nodes n JOIN machines m ON m.id=n.machine_id
         JOIN capacity_pools p ON p.id=n.pool_id AND p.parent_allocation_id IS NULL
         JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1
         JOIN image_artifacts av ON av.image_version_id=? AND av.backend_kind='hyperv'
         JOIN image_versions v ON v.id=av.image_version_id
         JOIN network_profiles net ON net.id=? AND net.status='active'
         JOIN network_profile_revisions nr ON nr.id=net.current_revision_id AND nr.profile_id=net.id
         JOIN platform_network_deny_revisions deny ON deny.id=(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1)
        WHERE n.id=? AND n.backend_kind='hyperv' AND n.admission='enabled'
          AND n.observed_health='healthy' AND n.observed_at_ms>?-${NODE_OBSERVATION_MAX_AGE_MS} AND n.observed_at_ms<=?
          AND json_extract(n.config_json,'$.executionMode')='hyperv'
          AND m.host_os='windows' AND m.architecture='amd64' AND m.source='local'
          AND m.admission='enabled' AND m.observed_power='on'
          AND v.status IN ('draft','validating','published')`,
      [input.imageVersionId, input.networkProfileId, input.nodeId, now, now],
    );
    return rows.map(decodeCandidate);
  }

  async reserve(input: ReserveHyperVUbuntu): Promise<HyperVUbuntuWriteOutcome> {
    const { id, nodeId, target, hash, accepted, resources, actorId, now } =
      input;
    const capacity = resources.request;
    const { machineId, poolId }: HyperVUbuntuCandidate = target;
    let admission: Statement;
    try {
      admission = await prepareMachineAdmission(
        this.db,
        machineId,
        nodeId,
        capacity,
        now,
      );
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        return "conflict";
      throw error;
    }
    return this.writePlacement([
      admission,
      {
        kind: "run",
        sql: `INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,resource_contract_json,ownership_json,created_at_ms,updated_at_ms)
              SELECT ?,'infrastructure',n.machine_id,n.id,n.runtime_identity_id,av.id,1,'present',?,'{}',?,?
                FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1
                JOIN image_artifacts av ON av.id=? JOIN image_versions v ON v.id=av.image_version_id
                JOIN network_profiles np ON np.current_revision_id=? AND np.status='active'
               WHERE n.id=? AND n.version=? AND n.pool_id=? AND pc.current_revision_id=?
                 AND v.status IN ('draft','validating','published') AND v.entity_version=?
                 AND ?=(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1)
                 AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations rev WHERE rev.network_profile_revision_id=np.current_revision_id)
                 AND EXISTS(SELECT 1 FROM system_maintenance WHERE paused=0 AND disk_state='healthy' AND recovery_json IS NULL)`,
        params: [
          id,
          JSON.stringify(resources),
          now,
          now,
          target.artifactId,
          target.networkRevisionId,
          nodeId,
          target.nodeVersion,
          poolId,
          target.connectionRevisionId,
          target.imageVersion,
          target.denyRevisionId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `INSERT INTO capacity_claims(id,allocation_id,pool_id,component,state,cpu_millis,memory_mib,scratch_mib,created_at_ms,updated_at_ms)
              VALUES(?,?,?,'runtime','reserved',?,?,0,?,?), (?,?,?,'storage','reserved',0,0,?,?,?)`,
        params: [
          randomUUID(),
          id,
          poolId,
          capacity.cpuMillis,
          capacity.memoryMiB,
          now,
          now,
          randomUUID(),
          id,
          poolId,
          capacity.scratchMiB,
          now,
          now,
        ],
        expectChanges: 2,
      },
      {
        kind: "run",
        sql: "INSERT INTO hyperv_ubuntu_bases(allocation_id,request_hash,requested_by) VALUES(?,?,?)",
        params: [id, hash, actorId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
              SELECT ?,a.id,a.runtime_identity_id,?,a.image_artifact_id,a.generation,a.control_version,i.controller_epoch,
                     'allocation.provision','provision',a.id||':provision:1','planned',?,?, ?,?,?,?
                FROM allocations a CROSS JOIN installations i WHERE a.id=? AND i.singleton=1`,
        params: [
          randomUUID(),
          target.connectionRevisionId,
          hash,
          JSON.stringify({
            executionMode: "hyperv",
            runtimeConfig: target.runtimeConfig,
            purpose: "infrastructure",
            infrastructure: accepted,
          }),
          now,
          now + 900_000,
          now,
          now,
          id,
        ],
        expectChanges: 1,
      },
    ]);
  }

  async dockerConnection(
    id: string,
  ): Promise<HyperVUbuntuDockerConnection | undefined> {
    const row: Row | undefined = await this.db.get<Row>(
      `SELECT pc.runtime_identity_id,pc.current_revision_id,ri.native_id,r.provider_endpoint_id,r.evidence_json
         FROM provider_connections pc JOIN runtime_identities ri ON ri.id=pc.runtime_identity_id
         JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=ri.id
        WHERE pc.id=? AND pc.enabled=1 AND pc.backend_kind='portainer' AND ri.native_kind='docker_engine'`,
      [id],
    );
    if (!row) return undefined;
    return {
      runtimeIdentityId: requiredText(row.runtime_identity_id),
      currentRevisionId: requiredText(row.current_revision_id),
      nativeId: requiredText(row.native_id),
      providerEndpointId: requiredText(row.provider_endpoint_id),
      evidence: JSON.parse(requiredText(row.evidence_json)) as unknown,
    };
  }

  async bindDocker(
    input: BindHyperVUbuntuDocker,
  ): Promise<HyperVUbuntuWriteOutcome> {
    const {
      id,
      hash,
      name,
      connectionId,
      connection,
      machineId,
      allocationVersion,
      guestEngineId,
      total,
      reserve,
      actorId,
      validBeforeMs,
      now,
    } = input;
    const pool = randomUUID();
    const node = randomUUID();
    return this.writePlacement([
      {
        kind: "run",
        sql: `INSERT INTO capacity_pools(id,machine_id,parent_allocation_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms)
            SELECT ?,a.machine_id,a.id,?,?,?,?,?,?,?,? FROM allocations a
            JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
            JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' AND o.state='succeeded'
            WHERE a.id=? AND a.machine_id=? AND a.version=? AND a.desired_state='present' AND a.observed_state='running'
              AND b.release_requested_at_ms IS NULL AND b.docker_node_id IS NULL
              AND json_extract(o.result_json,'$.infrastructure.engineId')=?
              AND max(?,${sqliteCurrentTimeMs})<?
              AND ?>0 AND ?<=(SELECT coalesce(sum(cpu_millis),0) FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state='committed')
              AND ?<=(SELECT coalesce(sum(memory_mib),0) FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state='committed')
              AND ?<=(SELECT coalesce(sum(scratch_mib),0) FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state='committed')`,
        params: [
          pool,
          total.cpuMillis,
          total.memoryMiB,
          total.scratchMiB,
          reserve.cpuMillis,
          reserve.memoryMiB,
          reserve.scratchMiB,
          now,
          now,
          id,
          machineId,
          allocationVersion,
          guestEngineId,
          now,
          validBeforeMs,
          total.cpuMillis,
          total.cpuMillis,
          total.memoryMiB,
          total.scratchMiB,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,config_json,created_at_ms,updated_at_ms)
              SELECT ?,?,?,'portainer',pc.id,pc.runtime_identity_id,?,?,?,?
                FROM provider_connections pc JOIN runtime_identities ri ON ri.id=pc.runtime_identity_id
               WHERE pc.id=? AND pc.enabled=1 AND pc.backend_kind='portainer' AND ri.native_kind='docker_engine'
                 AND ri.native_id=? AND pc.current_revision_id=?`,
        params: [
          node,
          machineId,
          name,
          pool,
          JSON.stringify({ providerEndpointId: connection.providerEndpointId }),
          now,
          now,
          connectionId,
          guestEngineId,
          connection.currentRevisionId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE consumers SET authorization_json=json_insert(authorization_json,'$.nodeIds[#]',?),version=version+1,updated_at_ms=? WHERE id=? AND status='active' AND role='admin' AND json_type(authorization_json,'$.nodeIds')='array' AND NOT EXISTS(SELECT 1 FROM json_each(authorization_json,'$.nodeIds') WHERE value=?)",
        params: [node, now, actorId, node],
      },
      {
        kind: "run",
        sql: "UPDATE hyperv_ubuntu_bases SET docker_node_id=?,docker_request_hash=? WHERE allocation_id=? AND docker_node_id IS NULL AND release_requested_at_ms IS NULL",
        params: [node, hash, id],
        expectChanges: 1,
      },
    ]);
  }

  /**
   * Applies a placement CAS and its companion writes.
   * @param statements - Reservation or attachment writes under one lock.
   * @returns The placement outcome for the calling workflow.
   */
  private async writePlacement(
    statements: readonly Statement[],
  ): Promise<HyperVUbuntuWriteOutcome> {
    try {
      await this.db.batchTransaction(statements);
      return "committed";
    } catch (error) {
      if (
        error instanceof StorageError &&
        (error.code === "STORAGE_CAS_FAILED" ||
          error.code === "STORAGE_CONSTRAINT")
      )
        return "conflict";
      throw error;
    }
  }

  async requestRelease(id: string, now: number): Promise<void> {
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE hyperv_ubuntu_bases SET release_requested_at_ms=? WHERE allocation_id=? AND release_requested_at_ms IS NULL",
        params: [now, id],
      },
      {
        kind: "run",
        sql: `UPDATE nodes SET admission='draining',version=version+1,updated_at_ms=?
               WHERE id=(SELECT docker_node_id FROM hyperv_ubuntu_bases WHERE allocation_id=?) AND admission='enabled'`,
        params: [now, id],
      },
    ]);
  }

  async drainCandidates(): Promise<readonly HyperVUbuntuDrainFacts[]> {
    const rows: Row[] = await this.db.all<Row>(
      `SELECT a.id,a.generation,a.control_version,a.desired_state,b.release_requested_at_ms,
              (SELECT count(*) FROM capacity_pools p JOIN capacity_claims c ON c.pool_id=p.id
                WHERE p.parent_allocation_id=a.id AND c.state<>'released') AS active_child_claims
         FROM hyperv_ubuntu_bases b JOIN allocations a ON a.id=b.allocation_id
        WHERE b.release_requested_at_ms IS NOT NULL AND a.desired_state='present'
        ORDER BY (active_child_claims=0) DESC,b.release_requested_at_ms,a.id LIMIT 16`,
    );
    return rows.map(decodeDrainCandidate);
  }

  async beginCleanup(expected: HyperVUbuntuDrainDecision): Promise<boolean> {
    const { allocationId: id, now }: HyperVUbuntuDrainDecision = expected;
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE allocations SET desired_state='absent',cleanup_status='running',control_version=control_version+1,version=version+1,updated_at_ms=?
                WHERE id=? AND desired_state='present' AND generation=? AND control_version=?
                  AND EXISTS(SELECT 1 FROM hyperv_ubuntu_bases b WHERE b.allocation_id=allocations.id AND b.release_requested_at_ms=?)
                  AND NOT EXISTS(SELECT 1 FROM capacity_pools p JOIN capacity_claims c ON c.pool_id=p.id WHERE p.parent_allocation_id=allocations.id AND c.state<>'released')`,
          params: [
            now,
            id,
            expected.generation,
            expected.controlVersion,
            expected.releaseRequestedAtMs,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE nodes SET admission='disabled',version=version+1,updated_at_ms=?
                WHERE id=(SELECT docker_node_id FROM hyperv_ubuntu_bases WHERE allocation_id=?)
                  AND admission<>'disabled' AND (SELECT desired_state FROM allocations WHERE id=?)='absent'`,
          params: [now, id, id],
        },
        {
          kind: "run",
          sql: "UPDATE operations SET state='cancelled',version=version+1,updated_at_ms=? WHERE allocation_id=? AND kind='allocation.provision' AND state='planned' AND (SELECT desired_state FROM allocations WHERE id=?)='absent'",
          params: [now, id, id],
        },
        {
          kind: "run",
          sql: `INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
                 SELECT ?,a.id,a.runtime_identity_id,o.connection_revision_id,a.image_artifact_id,a.generation,a.control_version,i.controller_epoch,
                        'allocation.cleanup','cleanup',a.id||':cleanup:'||a.generation||':'||a.control_version,'planned',
                        o.request_hash,json_object('executionMode','hyperv','purpose','infrastructure'),?,?,?,?
                   FROM allocations a JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' CROSS JOIN installations i
                  WHERE a.id=? AND a.desired_state='absent' AND i.singleton=1
                  ON CONFLICT(dedup_key) DO NOTHING`,
          params: [randomUUID(), now, expected.deadlineMs, now, now, id],
          expectChanges: 1,
        },
      ]);
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        return false;
      throw error;
    }
    return true;
  }
}

/**
 * Decodes a Hyper-V placement without interpreting provider or network policy.
 * @param row - Selected host, artifact and revision fields.
 * @returns Facts for the environment reservation.
 */
function decodeCandidate(row: Row): HyperVUbuntuCandidate {
  return {
    machineId: requiredText(row.machine_id),
    nodeVersion: requiredInteger(row.node_version),
    runtimeConfig: requiredJson(row.config_json),
    connectionRevisionId: requiredText(row.current_revision_id),
    poolId: requiredText(row.pool_id),
    artifactId: requiredText(row.artifact_id),
    artifactRef: requiredText(row.artifact_ref),
    contentDigest: requiredText(row.content_digest),
    requirements: requiredJson(row.requirements_json),
    access: requiredJson(row.access_recipe_json),
    guestOs: requiredText(row.guest_os),
    architecture: requiredText(row.architecture),
    environmentKind: requiredText(row.environment_kind),
    minimum: {
      cpuMillis: requiredInteger(row.minimum_cpu_millis),
      memoryMiB: requiredInteger(row.minimum_memory_mib),
      scratchMiB: requiredInteger(row.minimum_scratch_mib),
    },
    imageVersion: requiredInteger(row.image_version),
    networkRevisionId: requiredText(row.network_id),
    networkPolicy: requiredJson(row.network_policy),
    denyRevisionId: requiredText(row.deny_id),
  };
}

/**
 * Decodes the parent control state and observed occupancy of its children.
 * @param row - Parent and child-claim counts from one snapshot.
 * @returns Facts used to decide whether cleanup can start.
 */
function decodeDrainCandidate(row: Row): HyperVUbuntuDrainFacts {
  return {
    allocationId: requiredText(row.id),
    generation: requiredInteger(row.generation),
    controlVersion: requiredInteger(row.control_version),
    desiredState: decodeDesiredState(requiredText(row.desired_state)),
    releaseRequestedAtMs: nullableInteger(row.release_requested_at_ms),
    activeChildClaims: requiredInteger(row.active_child_claims),
  };
}

/**
 * Converts one SQLite join row into validated domain facts and view values.
 * @param row - Base, allocation, operation, claim and optional Docker child row.
 * @returns A typed record from one query snapshot.
 */
function decodeBase(row: Row): HyperVUbuntuBaseRecord {
  const guestValue: unknown = nullableJson(row.guest);
  const guest = HyperVUbuntuViewSchema.shape.guest.parse(guestValue);
  const dockerValue: unknown = nullableJson(row.docker);
  const docker = HyperVUbuntuViewSchema.shape.docker.parse(dockerValue);
  const rootClaim = HyperVUbuntuViewSchema.shape.rootClaim.parse(
    requiredJson(row.root_claim),
  );
  const cleanupStatus = decodeCleanupStatus(requiredText(row.cleanup_status));
  const desiredState = decodeDesiredState(requiredText(row.desired_state));
  const observedState = decodeObservedState(requiredText(row.observed_state));
  const provisionState = decodeProvisionState(
    requiredText(row.provision_state),
  );
  const releaseRequestedAtMs: number | null = nullableInteger(
    row.release_requested_at_ms,
  );
  const lifecycleFacts: HyperVUbuntuLifecycleFacts = {
    cleanupStatus,
    desiredState,
    releaseRequestedAtMs,
    observedState,
    provisionState,
    guestEngineId: guest?.engineId ?? null,
    observedAtMs: requiredInteger(row.observed_at_ms),
  };
  return {
    id: requiredText(row.allocation_id),
    requestHash: requiredText(row.request_hash),
    dockerRequestHash:
      row.docker_request_hash === null
        ? null
        : requiredText(row.docker_request_hash),
    generation: requiredInteger(row.generation),
    allocationVersion: requiredInteger(row.allocation_version),
    nodeId: requiredText(row.node_id),
    machineId: requiredText(row.machine_id),
    provisionOperationId: requiredText(row.provision_id),
    provisionDiagnostic:
      row.diagnostic === null ? null : requiredText(row.diagnostic),
    lifecycleFacts,
    rootClaim,
    rootPoolId: requiredText(row.root_pool_id),
    guest,
    docker,
  };
}

/**
 * Reads a required SQLite text value.
 * @param value - Raw persisted value.
 * @returns The non-empty text value.
 */
function requiredText(value: string | bigint | null | undefined): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("Invalid Hyper-V Ubuntu storage text");
  }
  return value;
}

/**
 * Reads a nonnegative safe SQLite integer.
 * @param value - Raw persisted value.
 * @returns The integer represented by the storage adapter.
 */
function requiredInteger(value: string | bigint | null | undefined): number {
  if (value === null || value === undefined) {
    throw new TypeError("Invalid Hyper-V Ubuntu storage integer");
  }
  const parsed: number =
    typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new TypeError("Invalid Hyper-V Ubuntu storage integer");
  }
  return parsed;
}

/**
 * Reads an optional SQLite integer without changing null into zero.
 * @param value - Raw persisted value.
 * @returns The integer or null when the column is null.
 */
function nullableInteger(
  value: string | bigint | null | undefined,
): number | null {
  return value === null ? null : requiredInteger(value);
}

/**
 * Parses a required persisted JSON document.
 * @param value - Raw JSON text from SQLite.
 * @returns Parsed JSON for validation by its contract schema.
 */
function requiredJson(value: string | bigint | null | undefined): unknown {
  return JSON.parse(requiredText(value)) as unknown;
}

/**
 * Parses an optional persisted JSON document.
 * @param value - Raw JSON text or SQL null.
 * @returns Parsed JSON or null.
 */
function nullableJson(value: string | bigint | null | undefined): unknown {
  return value === null ? null : requiredJson(value);
}

/**
 * Decodes the cleanup state covered by the allocation schema.
 * @param value - Persisted cleanup state.
 * @returns A known cleanup state.
 */
function decodeCleanupStatus(
  value: string,
): HyperVUbuntuLifecycleFacts["cleanupStatus"] {
  switch (value) {
    case "pending":
    case "running":
    case "blocked":
    case "complete":
      return value;
    default:
      throw new TypeError("Invalid Hyper-V Ubuntu cleanup status");
  }
}

/**
 * Decodes the control intent covered by the allocation schema.
 * @param value - Persisted desired state.
 * @returns A known desired state.
 */
function decodeDesiredState(
  value: string,
): HyperVUbuntuLifecycleFacts["desiredState"] {
  switch (value) {
    case "present":
    case "stopped":
    case "absent":
      return value;
    default:
      throw new TypeError("Invalid Hyper-V Ubuntu desired state");
  }
}

/**
 * Decodes the native state covered by the allocation schema.
 * @param value - Persisted observed state.
 * @returns A known observed state.
 */
function decodeObservedState(
  value: string,
): HyperVUbuntuLifecycleFacts["observedState"] {
  switch (value) {
    case "unknown":
    case "absent":
    case "creating":
    case "running":
    case "stopped":
    case "error":
      return value;
    default:
      throw new TypeError("Invalid Hyper-V Ubuntu observed state");
  }
}

/**
 * Decodes the operation state covered by the operations schema.
 * @param value - Persisted operation state.
 * @returns A known provision operation state.
 */
function decodeProvisionState(
  value: string,
): HyperVUbuntuLifecycleFacts["provisionState"] {
  switch (value) {
    case "planned":
    case "running":
    case "succeeded":
    case "failed":
    case "unknown":
    case "cancelled":
      return value;
    default:
      throw new TypeError("Invalid Hyper-V Ubuntu provision state");
  }
}
