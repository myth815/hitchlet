import { randomUUID } from "node:crypto";
import type { HyperVUbuntuRequest } from "@hitchlet/contracts/admin";
import type { ResourceContract } from "@hitchlet/contracts";
import { prepareMachineAdmission } from "../../../capacity/index.js";
import type { Storage } from "../../../persistence/index.js";

type Amounts = HyperVUbuntuRequest["capacity"];
type Row = Record<string, string | bigint | null>;

/** Persists the platform-owned VM and its child pool in the existing resource ledger. */
export class SQLiteHyperVUbuntuStore {
  constructor(private readonly db: Storage) {}

  base(id: string) {
    return this.db.get<Row>(
      `SELECT b.*,a.generation,a.node_id,a.machine_id,a.desired_state,a.observed_state,a.cleanup_status,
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
  }

  candidates(input: HyperVUbuntuRequest, now: number) {
    return this.db.all<Row>(
      `SELECT n.machine_id,n.version AS node_version,n.config_json,n.runtime_identity_id,
              pc.current_revision_id,p.id AS pool_id,av.id AS artifact_id,
              av.artifact_ref,av.content_digest,av.requirements_json,av.access_recipe_json,v.entity_version AS image_version,
              net.current_revision_id AS network_id,deny.id AS deny_id
         FROM nodes n JOIN machines m ON m.id=n.machine_id
         JOIN capacity_pools p ON p.id=n.pool_id AND p.parent_allocation_id IS NULL
         JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1
         JOIN image_artifacts av ON av.image_version_id=? AND av.backend_kind='hyperv'
         JOIN image_versions v ON v.id=av.image_version_id
         JOIN network_profiles net ON net.id=? AND net.status='active'
         JOIN network_profile_revisions nr ON nr.id=net.current_revision_id AND nr.profile_id=net.id
         JOIN platform_network_deny_revisions deny ON deny.id=(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1)
        WHERE n.id=? AND n.backend_kind='hyperv' AND n.admission='enabled'
          AND n.observed_health='healthy' AND n.observed_at_ms BETWEEN ?-120000 AND ?
          AND json_extract(n.config_json,'$.executionMode')='hyperv'
          AND m.host_os='windows' AND m.architecture='amd64' AND m.source='local'
          AND m.admission='enabled' AND m.observed_power='on'
          AND COALESCE(json_extract(nr.policy_json,'$.tartMode'),'trusted_nat')='trusted_nat'
          AND COALESCE(json_extract(nr.policy_json,'$.ipv6'),'disabled')='disabled'
          AND COALESCE(json_array_length(nr.policy_json,'$.allowedEgress'),0)=0
          AND COALESCE(json_array_length(nr.policy_json,'$.allowedIngressSourceCidrs'),0)=0
          AND v.status IN ('draft','validating','published')
          AND json_extract(av.requirements_json,'$.bootstrap.mechanism')='hyperv-platform-ubuntu-v1'
          AND av.guest_os='linux' AND av.architecture='amd64' AND av.environment_kind='vm'
          AND av.minimum_cpu_millis<=? AND av.minimum_memory_mib<=? AND av.minimum_scratch_mib<=?`,
      [
        input.imageVersionId,
        input.networkProfileId,
        input.nodeId,
        now,
        now,
        input.capacity.cpuMillis,
        input.capacity.memoryMiB,
        input.capacity.scratchMiB,
      ],
    );
  }

  async reserve(input: {
    id: string;
    nodeId: string;
    target: Row;
    hash: string;
    accepted: Readonly<Record<string, unknown>>;
    resources: ResourceContract;
    actorId: string;
    now: number;
  }): Promise<void> {
    const { id, nodeId, target, hash, accepted, resources, actorId, now } =
      input;
    const capacity = resources.request;
    const machineId = String(target.machine_id);
    const poolId = String(target.pool_id);
    const config = String(target.config_json);
    const admission = await prepareMachineAdmission(
      this.db,
      machineId,
      nodeId,
      capacity,
      now,
    );
    await this.db.batchTransaction([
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
          AND json_extract(av.requirements_json,'$.bootstrap.mechanism')='hyperv-platform-ubuntu-v1'
                 AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations rev WHERE rev.network_profile_revision_id=np.current_revision_id)
                 AND EXISTS(SELECT 1 FROM system_maintenance WHERE paused=0 AND disk_state='healthy' AND recovery_json IS NULL)`,
        params: [
          id,
          JSON.stringify(resources),
          now,
          now,
          String(target.artifact_id),
          String(target.network_id),
          nodeId,
          Number(target.node_version),
          poolId,
          String(target.current_revision_id),
          Number(target.image_version),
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
          String(target.current_revision_id),
          hash,
          JSON.stringify({
            executionMode: "hyperv",
            runtimeConfig: JSON.parse(config),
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

  dockerConnection(id: string) {
    return this.db.get<Row>(
      `SELECT pc.runtime_identity_id,pc.current_revision_id,ri.native_id,r.provider_endpoint_id,r.evidence_json
         FROM provider_connections pc JOIN runtime_identities ri ON ri.id=pc.runtime_identity_id
         JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=ri.id
        WHERE pc.id=? AND pc.enabled=1 AND pc.backend_kind='portainer' AND ri.native_kind='docker_engine'`,
      [id],
    );
  }

  async bindDocker(input: {
    id: string;
    hash: string;
    name: string;
    connectionId: string;
    connection: Row;
    machineId: string;
    guestEngineId: string;
    total: Amounts;
    reserve: Amounts;
    actorId: string;
    now: number;
  }): Promise<void> {
    const {
      id,
      hash,
      name,
      connectionId,
      connection,
      machineId,
      guestEngineId,
      total,
      reserve,
      actorId,
      now,
    } = input;
    const pool = randomUUID();
    const node = randomUUID();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO capacity_pools(id,machine_id,parent_allocation_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms)
            SELECT ?,a.machine_id,a.id,?,?,?,?,?,?,?,? FROM allocations a
            JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
            JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' AND o.state='succeeded'
            WHERE a.id=? AND a.machine_id=? AND a.desired_state='present' AND a.observed_state='running'
              AND b.release_requested_at_ms IS NULL AND b.docker_node_id IS NULL
              AND json_extract(o.result_json,'$.infrastructure.engineId')=?
              AND a.updated_at_ms BETWEEN ?-60000 AND ?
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
          guestEngineId,
          now,
          now,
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
          JSON.stringify({
            providerEndpointId: connection.provider_endpoint_id,
          }),
          now,
          now,
          connectionId,
          guestEngineId,
          String(connection.current_revision_id),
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

  async scheduleDrained(now: number): Promise<void> {
    const candidates = await this.db.all<{ id: string }>(
      `SELECT a.id FROM hyperv_ubuntu_bases b JOIN allocations a ON a.id=b.allocation_id
        WHERE b.release_requested_at_ms IS NOT NULL AND a.desired_state='present'
          AND NOT EXISTS(SELECT 1 FROM capacity_pools p JOIN capacity_claims c ON c.pool_id=p.id WHERE p.parent_allocation_id=a.id AND c.state<>'released')
        ORDER BY b.release_requested_at_ms,a.id LIMIT 16`,
    );
    for (const { id } of candidates) {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE allocations SET desired_state='absent',cleanup_status='running',control_version=control_version+1,version=version+1,updated_at_ms=?
                WHERE id=? AND desired_state='present'
                  AND NOT EXISTS(SELECT 1 FROM capacity_pools p JOIN capacity_claims c ON c.pool_id=p.id WHERE p.parent_allocation_id=allocations.id AND c.state<>'released')`,
          params: [now, id],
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
          params: [randomUUID(), now, now + 300_000, now, now, id],
        },
      ]);
    }
  }
}
