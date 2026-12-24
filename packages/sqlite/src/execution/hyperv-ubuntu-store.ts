import { hostAvailableSql } from "../inventory/host-power.js";
import type { PlacedPlatformTicket } from "@hitchlet/contracts/ticket-admission";
import { randomUUID } from "node:crypto";
import {
  HyperVUbuntuViewSchema,
  type HyperVUbuntuRequest,
  type HitchletPlatformConsumer,
} from "@hitchlet/contracts/admin";
import type {
  BindHyperVUbuntuDocker,
  HyperVGuestDockerProof,
  HyperVUbuntuBaseRecord,
  HyperVUbuntuCandidate,
  HyperVUbuntuDrainDecision,
  HyperVUbuntuDrainFacts,
  HyperVUbuntuLifecycleFacts,
  HyperVUbuntuStore,
  HyperVUbuntuWriteOutcome,
  ReserveHyperVUbuntu,
} from "@hitchlet/environments";
import { leaseContractScopeFor } from "@hitchlet/tickets/contract";
import { SQLiteHitchletTicketLedger } from "../tickets/hitchlet-ticket-ledger.js";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import { childPoolClaimsReleasedSql } from "../tickets/branch-return-fence.js";
import { prepareMachineAdmission } from "../tickets/machine-admission.js";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { unboundedQueueDeadlineMs } from "../tickets/queue-deadline.js";

type Row = Record<string, string | bigint | null | undefined>;

/** Persists the platform-owned VM and its child pool in the existing resource ledger. */
export class SQLiteHyperVUbuntuStore implements HyperVUbuntuStore {
  private readonly contracts: SQLiteHitchletTicketLedger;

  constructor(private readonly db: Storage) {
    this.contracts = new SQLiteHitchletTicketLedger(db);
  }

  async base(id: string): Promise<HyperVUbuntuBaseRecord | undefined> {
    const row: Row | undefined = await this.db.get<Row>(
      `SELECT b.*,a.generation,a.version AS allocation_version,a.updated_at_ms AS observed_at_ms,
              a.node_id,a.machine_id,a.desired_state,a.observed_state,a.cleanup_status,a.ticket_id,l.id AS lease_id,
              p.id AS root_pool_id,pr.id AS provision_id,pr.state AS provision_state,
              COALESCE(json_extract(pr.result_json,'$.integrity.reason'),json_extract(pr.result_json,'$.diagnostic')) AS diagnostic,
              CASE WHEN json_extract(pr.result_json,'$.infrastructure.vmId') IS NOT NULL THEN
                json_object('vmId',json_extract(pr.result_json,'$.infrastructure.vmId'),
                  'guestSystemUuid',json_extract(pr.result_json,'$.infrastructure.guestSystemUuid'),
                  'engineId',json_extract(pr.result_json,'$.infrastructure.engineId'))
              END AS guest,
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
         LEFT JOIN leases l ON l.allocation_id=a.id AND l.generation=a.generation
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
          AND m.admission='enabled' AND ${hostAvailableSql("m")}
          AND v.status IN ('draft','validating','published')`,
      [input.imageVersionId, input.networkProfileId, input.nodeId, now, now],
    );
    return rows.map(decodeCandidate);
  }

  async reserve(input: ReserveHyperVUbuntu): Promise<HyperVUbuntuWriteOutcome> {
    const {
      id,
      nodeId,
      target,
      hash,
      accepted,
      resources,
      actorId,
      ticket,
      consumer,
      now,
    } = input;
    const {
      application,
      reservation,
      consumerId,
      queueDeadlineMs,
      provisionDeadlineMs,
    }: PlacedPlatformTicket = ticket;
    const ticketId: string = reservation.ticketId;
    const deadline: number = provisionDeadlineMs;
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
    return this.writePlacement(
      [
        admission,
        ...this.platformConsumerWrites(consumer, now),
        {
          kind: "run",
          sql: `INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,phase,request_json,request_hash,
                    accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,created_at_ms,
                    updated_at_ms,queue_deadline_ms,provision_deadline_ms,version)
              SELECT ?,c.id,?,?,?,?,?,?,?,?,?,?,?,?,?,?
                FROM consumers c WHERE c.id=? AND c.status='active' AND max(?,${sqliteCurrentTimeMs})<?`,
          params: [
            ticketId,
            application.image.versionId,
            target.networkRevisionId,
            reservation.to,
            JSON.stringify(application),
            hash,
            JSON.stringify(accepted),
            capacity.cpuMillis,
            capacity.memoryMiB,
            capacity.scratchMiB,
            now,
            now,
            queueDeadlineMs ?? unboundedQueueDeadlineMs,
            deadline,
            reservation.expectedVersion + 1,
            consumerId,
            now,
            deadline,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `INSERT INTO allocations(id,purpose,ticket_id,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,resource_contract_json,ownership_json,created_at_ms,updated_at_ms)
              SELECT ?,'tenant',?,n.machine_id,n.id,n.runtime_identity_id,av.id,1,'present',?,'{}',?,?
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
            ticketId,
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
          sql: `INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms,updated_at_ms)
              VALUES(?,?,?,'reserved',?,?,?,?,?)`,
          params: [
            randomUUID(),
            id,
            poolId,
            capacity.cpuMillis,
            capacity.memoryMiB,
            capacity.scratchMiB,
            now,
            now,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "INSERT INTO leases(id,ticket_id,allocation_id,generation,state,created_at_ms,updated_at_ms,claim_by_ms) VALUES(?,?,?,1,'pending',?,?,?)",
          params: [randomUUID(), ticketId, id, now, now, deadline],
          expectChanges: 1,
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
              purpose: "tenant",
              managedHyperVUbuntu: true,
            }),
            now,
            deadline,
            now,
            now,
            id,
          ],
          expectChanges: 1,
        },
      ],
      async (statements: readonly Statement[]): Promise<void> => {
        await this.contracts.issue(
          leaseContractScopeFor(
            ticketId,
            application,
            target.networkRevisionId,
          ),
          consumerId,
          statements,
        );
      },
    );
  }

  async bindDocker(
    input: BindHyperVUbuntuDocker,
  ): Promise<HyperVUbuntuWriteOutcome> {
    const {
      id,
      hash,
      name,
      proof,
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
    const prior = await this.unattachedGuestConnection(id, proof);
    const connectionId = prior?.connectionId ?? randomUUID();
    const revisionId = randomUUID();
    const registration = this.registerGuestDocker(
      connectionId,
      revisionId,
      id,
      proof,
      now,
      prior?.revisionId,
    );
    return this.writePlacement([
      {
        kind: "run",
        sql: `INSERT INTO capacity_pools(id,machine_id,parent_allocation_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms)
            SELECT ?,a.machine_id,a.id,?,?,?,?,?,?,?,? FROM allocations a
            JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
            JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' AND o.state='succeeded'
            WHERE a.id=? AND a.machine_id=? AND a.version=? AND a.desired_state='present' AND a.observed_state='running'
              AND b.release_requested_at_ms IS NULL AND b.docker_node_id IS NULL
              AND (a.ticket_id IS NULL OR EXISTS (
                SELECT 1 FROM leases l JOIN tickets t ON t.id=l.ticket_id
                 WHERE l.allocation_id=a.id AND l.generation=a.generation
                   AND t.phase='ready' AND l.state='active' AND l.claimed_at_ms IS NOT NULL
                   AND l.expires_at_ms>max(?,${sqliteCurrentTimeMs})
              ))
              AND NOT EXISTS(SELECT 1 FROM nodes registered JOIN runtime_identities r ON r.id=registered.runtime_identity_id
                             WHERE r.native_kind='docker_engine' AND r.native_id=?)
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
          now,
          guestEngineId,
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
      ...registration,
      {
        kind: "run",
        sql: `INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,config_json,created_at_ms,updated_at_ms)
              SELECT ?,?,?,'docker',pc.id,pc.runtime_identity_id,?,?,?,?
                FROM provider_connections pc JOIN runtime_identities ri ON ri.id=pc.runtime_identity_id
                JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.connection_id=pc.id
               WHERE pc.id=? AND pc.enabled=1 AND pc.backend_kind='docker' AND ri.native_kind='docker_engine'
                 AND ri.native_id=? AND pc.current_revision_id=?
                 AND (COALESCE(json_extract(r.config_json,'$.scope'),'')<>'hyperv-guest'
                      OR r.provider_endpoint_id=?)`,
        params: [
          node,
          machineId,
          name,
          pool,
          JSON.stringify({ providerEndpointId: id }),
          now,
          now,
          connectionId,
          guestEngineId,
          revisionId,
          id,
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
   * Finds an exact guest connection saved by a probe before the child was attached.
   * @param allocationId - Parent VM that owns the SSH scope.
   * @param proof - Same VM, generation and daemon from the current probe.
   * @returns The candidate connection and revision to verify inside the transaction.
   */
  private async unattachedGuestConnection(
    allocationId: string,
    proof: HyperVGuestDockerProof,
  ): Promise<{ connectionId: string; revisionId: string } | undefined> {
    return this.db.get<{ connectionId: string; revisionId: string }>(
      `SELECT pc.id AS connectionId,r.id AS revisionId
       FROM provider_connections pc JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.connection_id=pc.id
       JOIN runtime_identities i ON i.id=pc.runtime_identity_id AND i.id=r.verified_runtime_identity_id
       WHERE pc.enabled=1 AND i.native_kind='docker_engine' AND i.native_id=? AND r.provider_endpoint_id=?
         AND json_extract(r.config_json,'$.scope')='hyperv-guest'
         AND json_extract(r.config_json,'$.guestGeneration')=? AND json_extract(r.config_json,'$.guestVmId')=?
         AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.runtime_identity_id=i.id)`,
      [proof.evidence.engineId, allocationId, proof.generation, proof.vmId],
    );
  }

  /**
   * Prepares a native Engine registration for the same transaction as its child pool.
   * @param connectionId - New logical connection.
   * @param revisionId - First verified transport revision.
   * @param allocationId - Parent Ubuntu allocation.
   * @param proof - Authenticated guest delivery and daemon.
   * @param now - Controller write time.
   * @param previous - Active revision of a previously discovered but unattached Engine.
   * @returns Statements committed with the child or rolled back together.
   */
  private registerGuestDocker(
    connectionId: string,
    revisionId: string,
    allocationId: string,
    proof: HyperVGuestDockerProof,
    now: number,
    previous?: string,
  ): Statement[] {
    const revision = this.guestDockerRevision(
      connectionId,
      revisionId,
      allocationId,
      proof,
      now,
    );
    const activate = this.activateGuestRevision(
      connectionId,
      revisionId,
      previous ?? null,
      now,
    );
    if (previous) return [revision, activate];
    return [
      {
        kind: "run",
        sql: `INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms)
              VALUES(?,'docker','docker_engine',?,?) ON CONFLICT(backend_kind,native_kind,native_id) DO NOTHING`,
        params: [randomUUID(), proof.evidence.engineId, now],
      },
      {
        kind: "run",
        sql: `INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms)
              SELECT ?,'docker',i.id,?,? FROM runtime_identities i
              WHERE i.backend_kind='docker' AND i.native_kind='docker_engine' AND i.native_id=?
                AND NOT EXISTS (SELECT 1 FROM provider_connections existing WHERE existing.runtime_identity_id=i.id)`,
        params: [connectionId, now, now, proof.evidence.engineId],
        expectChanges: 1,
      },
      revision,
      activate,
    ];
  }

  /**
   * Builds a transport revision conditioned on the exact successful guest observation.
   * @param connectionId - Logical Docker Engine connection.
   * @param revisionId - New transport revision.
   * @param allocationId - Parent Ubuntu allocation.
   * @param proof - Fresh direct probe scoped to the parent.
   * @param now - Controller write time.
   * @returns Fenced insert for use in an attachment or switch transaction.
   */
  private guestDockerRevision(
    connectionId: string,
    revisionId: string,
    allocationId: string,
    proof: HyperVGuestDockerProof,
    now: number,
  ): Statement {
    return {
      kind: "run",
      sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,
              secret_version_ref,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
            SELECT ?,pc.id,(SELECT coalesce(max(revision),0)+1 FROM provider_connection_revisions r WHERE r.connection_id=pc.id),
              ?,?,?,?,i.id,?,?,?
            FROM provider_connections pc JOIN runtime_identities i ON i.id=pc.runtime_identity_id
            WHERE pc.id=? AND pc.enabled=1 AND i.native_kind='docker_engine' AND i.native_id=?
              AND EXISTS(SELECT 1 FROM allocations a JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
                JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
                WHERE a.id=? AND a.generation=? AND a.desired_state='present' AND a.observed_state='running'
                  AND b.release_requested_at_ms IS NULL AND o.id=? AND o.kind='allocation.provision' AND o.state='succeeded'
                  AND json_extract(o.result_json,'$.infrastructure.vmId')=?
                  AND json_extract(o.result_json,'$.infrastructure.engineId')=?
                  AND json_extract(o.result_json,'$.infrastructure.guestHost')=?
                  AND json_extract(o.intent_json,'$.runtimeConfig.runtimeProfile.infrastructureGuest.privateKeySecretRef')=?)`,
      params: [
        revisionId,
        `ssh://${proof.guestHost}:22`,
        allocationId,
        proof.secretVersionRef,
        JSON.stringify({
          transport: "ssh",
          scope: "hyperv-guest",
          guestGeneration: proof.generation,
          guestVmId: proof.vmId,
        }),
        now,
        JSON.stringify(proof.evidence),
        now,
        connectionId,
        proof.evidence.engineId,
        allocationId,
        proof.generation,
        proof.operationId,
        proof.vmId,
        proof.evidence.engineId,
        proof.guestHost,
        proof.secretVersionRef,
      ],
      expectChanges: 1,
    };
  }

  /**
   * Changes the active transport under the previously read connection revision.
   * @param connectionId - Logical connection being updated.
   * @param revisionId - New verified transport.
   * @param previous - Expected active transport, or null for a new connection.
   * @param now - Controller write time.
   * @returns Conditional update to activate the transport.
   */
  private activateGuestRevision(
    connectionId: string,
    revisionId: string,
    previous: string | null,
    now: number,
  ): Statement {
    return {
      kind: "run",
      sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=? AND current_revision_id IS ?",
      params: [revisionId, now, connectionId, previous],
      expectChanges: 1,
    };
  }

  /**
   * Persists the supplied Consumer profile with its first Ticket.
   * @param consumer - Initial Identity policy for the service Consumer.
   * @param now - Time of the platform application.
   * @returns Companion identity and policy writes.
   */
  private platformConsumerWrites(
    consumer: HitchletPlatformConsumer,
    now: number,
  ): Statement[] {
    const { id, profile, expiryPolicyName } = consumer;
    const { name, kind, role, authorization, quota } = profile;
    return [
      {
        kind: "run",
        sql: "INSERT INTO policies(id,name,kind,config_json,created_at_ms,updated_at_ms) VALUES(?,?,'lifecycle','{}',?,?) ON CONFLICT(id) DO NOTHING",
        params: [quota.defaultExpiryPolicyId, expiryPolicyName, now, now],
      },
      {
        kind: "run",
        sql: `INSERT INTO consumers(id,name,kind,role,policy_id,authorization_json,quota_json,created_at_ms,updated_at_ms)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
        params: [
          id,
          name,
          kind,
          role,
          quota.defaultExpiryPolicyId,
          JSON.stringify(authorization),
          JSON.stringify(quota),
          now,
          now,
        ],
      },
    ];
  }

  /**
   * Applies a placement CAS and its companion writes.
   * @param statements - Reservation or attachment writes under one lock.
   * @returns The placement outcome for the calling workflow.
   */
  private async writePlacement(
    statements: readonly Statement[],
    atomicWrite?: (statements: readonly Statement[]) => Promise<void>,
  ): Promise<HyperVUbuntuWriteOutcome> {
    try {
      if (atomicWrite) {
        await atomicWrite(statements);
      } else {
        await this.db.batchTransaction(statements);
      }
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
                  AND ${childPoolClaimsReleasedSql("allocations.id")}`,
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
                        o.request_hash,json_object('executionMode','hyperv','purpose',a.purpose),?,?,?,?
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
    ticketId: row.ticket_id === null ? null : requiredText(row.ticket_id),
    leaseId: row.lease_id === null ? null : requiredText(row.lease_id),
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
