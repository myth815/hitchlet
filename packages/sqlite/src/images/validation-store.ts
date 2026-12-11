import { hostAvailableSql } from "../inventory/host-power.js";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import { sqliteCurrentTimeMs } from "../execution/index.js";
import type { ImageValidationCleanupTransition } from "@hitchlet/contracts/internal";
import type { ValidationCompletionClaim } from "@hitchlet/execution-contract";
import { randomUUID } from "node:crypto";
import type {
  ImageValidationContext,
  ImageValidationStore,
  PersistImageValidationSchedule,
  ScheduleImageValidation,
  ValidationStorageProfile,
  ValidationNodeSnapshot,
  ValidationNetworkProfile,
  ValidationConsumer,
  ValidationDenyRevision,
  BlockedImageValidation,
} from "@hitchlet/images";
import {
  ImageValidationLifecycle,
  type ImageValidationTerminationReason,
  type ImageValidationTerminationState,
} from "@hitchlet/images";
import { prepareMachineAdmission } from "../tickets/machine-admission.js";
import type { Storage } from "../index.js";
import { hash, integer, parseJson, type Row } from "../admin-row-values.js";

export class SQLiteValidationStore implements ImageValidationStore {
  private readonly lifecycle: ImageValidationLifecycle =
    new ImageValidationLifecycle();

  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
  ) {}

  async loadContext(
    input: ScheduleImageValidation,
  ): Promise<ImageValidationContext> {
    const [consumer, network, target, deny] = await Promise.all([
      this.db.get<Row>(
        "SELECT authorization_json,version,status,role FROM consumers WHERE id=?",
        [input.requestedBy],
      ),
      this.db.get<Row>(
        "SELECT p.id,p.current_revision_id,p.version,p.status,r.policy_json FROM network_profiles p LEFT JOIN network_profile_revisions r ON r.id=p.current_revision_id WHERE p.id=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations pr WHERE pr.network_profile_revision_id=r.id)",
        [input.networkProfileId],
      ),
      this.db.get<Row>(
        `SELECT a.id,a.backend_kind,a.environment_kind,a.variant,a.artifact_ref,v.manifest_json,cr.evidence_json AS provider_evidence_json,n.config_json,a.image_version_id,a.architecture,a.guest_os,a.content_digest,a.minimum_cpu_millis,a.minimum_memory_mib,a.minimum_scratch_mib,a.requirements_json,a.access_recipe_json,v.image_id,v.status AS version_status,v.entity_version AS version_entity_version,n.id AS node_id,n.machine_id,n.pool_id,n.runtime_identity_id,ri.native_id AS native_runtime_namespace_id,n.provider_connection_id,n.admission,n.observed_health,n.observed_at_ms,n.version AS node_version,n.capabilities_json,m.architecture AS machine_arch,m.host_os AS machine_os,m.admission AS machine_admission,CASE WHEN ${hostAvailableSql("m")} THEN 'on' ELSE 'unknown' END AS observed_power,m.source AS machine_source,m.version AS machine_version,co.enabled AS connection_enabled,co.version AS connection_version,co.current_revision_id AS connection_revision_id,(SELECT installation_id FROM installations WHERE singleton=1) AS installation_id,p.version AS pool_version FROM image_artifacts a JOIN image_versions v ON v.id=a.image_version_id JOIN nodes n ON n.id=? JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=n.backend_kind JOIN machines m ON m.id=n.machine_id JOIN capacity_pools p ON p.id=n.pool_id JOIN provider_connections co ON co.id=n.provider_connection_id JOIN provider_connection_revisions cr ON cr.id=co.current_revision_id WHERE a.id=? AND a.image_version_id=? AND v.status IN ('draft','validating') AND a.backend_kind=n.backend_kind AND a.architecture=m.architecture AND co.current_revision_id IS NOT NULL AND (a.environment_kind<>'vm' OR NOT EXISTS(SELECT 1 FROM pools_with_vm_ancestor guest WHERE guest.id=p.id))`,
        [input.nodeId, input.imageArtifactId, input.versionId],
      ),
      this.db.get<Row>(
        "SELECT * FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1",
      ),
    ]);
    const mapConsumer = (
      row: Row | undefined,
    ): ValidationConsumer | undefined =>
      row
        ? {
            id: input.requestedBy,
            authorization: parseJson(String(row.authorization_json)),
            version: integer(row.version),
            status: String(row.status),
            role: String(row.role),
          }
        : undefined;
    const mapNetwork = (
      row: Row | undefined,
    ): ValidationNetworkProfile | undefined =>
      row
        ? {
            id: String(row.id),
            currentRevisionId:
              typeof row.current_revision_id === "string"
                ? row.current_revision_id
                : null,
            version: integer(row.version),
            status: String(row.status),
            policy: parseJson(String(row.policy_json)),
          }
        : undefined;
    const mapStorage = (
      row: Row | undefined,
    ): ValidationStorageProfile | undefined =>
      row
        ? {
            id: String(row.id),
            currentRevisionId:
              typeof row.current_revision_id === "string"
                ? row.current_revision_id
                : null,
            version: integer(row.version),
            status: String(row.status),
            protocol: String(row.kind),
            configuration: parseJson(String(row.config_json)),
            secretVersionRef:
              typeof row.secret_version_ref === "string"
                ? row.secret_version_ref
                : null,
          }
        : undefined;
    const mapTarget = (
      row: Row | undefined,
    ): ValidationNodeSnapshot | undefined =>
      row
        ? {
            artifactId: String(row.id),
            backendKind: String(row.backend_kind),
            environmentKind: String(row.environment_kind),
            variant: String(row.variant),
            artifactReference: String(row.artifact_ref),
            manifest: parseJson(String(row.manifest_json)),
            providerEvidence: parseJson(String(row.provider_evidence_json)),
            runtimeConfiguration: parseJson(String(row.config_json)),
            imageVersionId: String(row.image_version_id),
            imageId: String(row.image_id),
            imageVersionStatus: String(row.version_status),
            imageVersionEntityVersion: integer(row.version_entity_version),
            architecture: String(row.architecture),
            guestOs: String(row.guest_os),
            contentDigest: String(row.content_digest),
            minimumCpuMillis: integer(row.minimum_cpu_millis),
            minimumMemoryMiB: integer(row.minimum_memory_mib),
            minimumScratchMiB: integer(row.minimum_scratch_mib),
            requirements: parseJson(String(row.requirements_json)),
            accessRecipe: parseJson(String(row.access_recipe_json)),
            nodeId: String(row.node_id),
            machineId: String(row.machine_id),
            poolId: String(row.pool_id),
            runtimeIdentityId: String(row.runtime_identity_id),
            nativeRuntimeNamespaceId: String(row.native_runtime_namespace_id),
            providerConnectionId: String(row.provider_connection_id),
            connectionRevisionId: String(row.connection_revision_id),
            nodeAdmission: String(row.admission),
            nodeHealth: String(row.observed_health),
            nodeObservedAtMs:
              row.observed_at_ms === null ? null : integer(row.observed_at_ms),
            nodeVersion: integer(row.node_version),
            capabilities: parseJson(String(row.capabilities_json)),
            machineArchitecture: String(row.machine_arch),
            machineHostOs: String(row.machine_os),
            machineAdmission: String(row.machine_admission),
            machinePower: String(row.observed_power),
            machineSource: String(row.machine_source),
            machineVersion: integer(row.machine_version),
            connectionEnabled: integer(row.connection_enabled) === 1,
            connectionVersion: integer(row.connection_version),
            poolVersion: integer(row.pool_version),
            installationId: String(row.installation_id),
          }
        : undefined;
    const mapDeny = (
      row: Row | undefined,
    ): ValidationDenyRevision | undefined =>
      row
        ? {
            id: String(row.id),
            managementDenyRules: JSON.parse(
              String(row.management_deny_rules_json),
            ) as unknown,
          }
        : undefined;
    const storageProfiles = new Map<
      string,
      ValidationStorageProfile | undefined
    >();
    for (const request of input.storage) {
      if (storageProfiles.has(request.storageProfileId)) continue;
      storageProfiles.set(
        request.storageProfileId,
        mapStorage(
          await this.db.get<Row>(
            "SELECT p.id,p.current_revision_id,p.version,p.status,r.kind,r.config_json,r.secret_version_ref FROM storage_profiles p LEFT JOIN storage_profile_revisions r ON r.id=p.current_revision_id WHERE p.id=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations pr WHERE pr.storage_profile_revision_id=r.id)",
            [request.storageProfileId],
          ),
        ),
      );
    }
    return {
      consumer: mapConsumer(consumer),
      network: mapNetwork(network),
      storageProfiles,
      target: mapTarget(target),
      deny: mapDeny(deny),
    };
  }

  async frozenStorage(profileId: string, revisionId: string) {
    const row = await this.db.get<Row>(
      "SELECT p.id,r.id current_revision_id,p.version,p.status,r.kind,r.config_json,r.secret_version_ref FROM storage_profiles p JOIN storage_profile_revisions r ON r.profile_id=p.id WHERE p.id=? AND r.id=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations pr WHERE pr.storage_profile_revision_id=r.id)",
      [profileId, revisionId],
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      currentRevisionId: String(row.current_revision_id),
      version: integer(row.version),
      status: String(row.status),
      protocol: String(row.kind),
      configuration: parseJson(String(row.config_json)),
      secretVersionRef:
        typeof row.secret_version_ref === "string"
          ? row.secret_version_ref
          : null,
    };
  }

  async persistSchedule(input: PersistImageValidationSchedule) {
    const { request, context, bindings, contract, ids, now, deadlineMs } =
      input;
    const { consumer, network, target } = context;
    if (!consumer || !network || !target)
      throw new RangeError("Validation snapshot is incomplete");
    const resources = request.resources.request;
    const networkRevisionId = String(network.currentRevisionId);
    const storageFences = bindings
      .map(
        () =>
          " AND EXISTS(SELECT 1 FROM storage_profiles sp WHERE sp.id=? AND sp.status='active' AND sp.version=? AND EXISTS(SELECT 1 FROM storage_profile_revisions sr WHERE sr.profile_id=sp.id AND sr.id=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations pr WHERE pr.storage_profile_revision_id=sr.id)))",
      )
      .join("");
    const storageFenceParams = bindings.flatMap((binding) => [
      binding.storageProfileId,
      binding.profileVersion,
      binding.storageProfileRevisionId,
    ]);
    const grantFence: import("../protocol.js").Statement = {
      kind: "run",
      sql: `UPDATE network_profiles SET version=version WHERE id=? AND status='active' AND version=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations pr WHERE pr.network_profile_revision_id=?)${storageFences}`,
      params: [
        request.networkProfileId,
        Number(network.version),
        networkRevisionId,
        ...storageFenceParams,
      ],
      expectChanges: 1,
    };
    const statements: import("../protocol.js").Statement[] = input.retry
      ? [
          {
            kind: "run",
            sql: "UPDATE image_validations SET checks_json=json_object('scheduler','queued'),version=version+1,updated_at_ms=? WHERE id=? AND state='queued' AND deadline_ms>? AND NOT EXISTS(SELECT 1 FROM allocations WHERE image_validation_id=?)",
            params: [now, ids.validationId, now, ids.validationId],
            expectChanges: 1,
          },
        ]
      : [
          {
            kind: "run",
            sql: "INSERT INTO image_validations(id,image_artifact_id,node_id,requested_by_consumer_id,accepted_contract_json,scope_json,checks_json,deadline_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
            params: [
              ids.validationId,
              request.imageArtifactId,
              request.nodeId,
              request.requestedBy,
              JSON.stringify(contract),
              JSON.stringify({ purpose: "validation", internalOnly: true }),
              JSON.stringify(
                input.blockReason
                  ? { scheduler: "blocked", reason: input.blockReason }
                  : { scheduler: "queued" },
              ),
              deadlineMs,
              now,
              now,
            ],
          },
        ];
    if (!input.blockReason) {
      statements.push(
        {
          kind: "run",
          sql: `INSERT INTO allocations(id,purpose,image_validation_id,node_id,machine_id,runtime_identity_id,image_artifact_id,generation,desired_state,resource_contract_json,ownership_json,cleanup_status,created_at_ms,updated_at_ms) SELECT ?,'validation',?,?,?,?,?,1,'present',?,?,'pending',?,? FROM capacity_pools p WHERE p.id=? AND ?<=p.total_cpu_millis-p.system_cpu_millis-COALESCE((SELECT sum(cpu_millis) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state IN ('reserved','committed','quarantined')),0) AND ?<=p.total_memory_mib-p.system_memory_mib-COALESCE((SELECT sum(memory_mib) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state IN ('reserved','committed','quarantined')),0) AND ?<=p.total_scratch_mib-p.system_scratch_mib-COALESCE((SELECT sum(scratch_mib) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state IN ('reserved','committed','quarantined')),0) AND p.version=? AND EXISTS(SELECT 1 FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN provider_connections pc ON pc.id=n.provider_connection_id JOIN provider_connection_revisions cr ON cr.id=pc.current_revision_id JOIN image_artifacts a ON a.id=? JOIN image_versions v ON v.id=a.image_version_id JOIN consumers c ON c.id=? JOIN network_profiles np ON np.id=? WHERE n.id=? AND n.version=? AND n.admission='enabled' AND n.observed_health='healthy' AND n.observed_at_ms<=? AND n.observed_at_ms+${NODE_OBSERVATION_MAX_AGE_MS}>? AND n.capabilities_json=? AND m.source='local' AND m.admission='enabled' AND ${hostAvailableSql("m")} AND m.version=? AND pc.enabled=1 AND pc.version=? AND pc.current_revision_id=? AND cr.verified_runtime_identity_id=n.runtime_identity_id AND v.status IN ('draft','validating') AND v.entity_version=? AND c.status='active' AND c.role='admin' AND c.version=? AND c.authorization_json=? AND (json_extract(c.authorization_json,'$.imageIds')='all' OR EXISTS(SELECT 1 FROM json_each(c.authorization_json,'$.imageIds') WHERE value=v.image_id)) AND np.status='active' AND np.version=? AND EXISTS(SELECT 1 FROM network_profile_revisions nr WHERE nr.profile_id=np.id AND nr.id=?) AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations pr WHERE pr.network_profile_revision_id=?) AND NOT EXISTS(SELECT 1 FROM image_caches ev JOIN image_artifacts ea ON ea.id=ev.image_artifact_id WHERE ev.node_id=n.id AND ev.observed_state='evicting' AND ea.content_digest=a.content_digest)${storageFences})`,
          params: [
            ids.allocationId,
            ids.validationId,
            request.nodeId,
            String(target.machineId),
            String(target.runtimeIdentityId),
            request.imageArtifactId,
            JSON.stringify(request.resources),
            JSON.stringify({ validationId: ids.validationId }),
            now,
            now,
            String(target.poolId),
            resources.cpuMillis,
            resources.memoryMiB,
            resources.scratchMiB,
            Number(target.poolVersion),
            request.imageArtifactId,
            request.requestedBy,
            request.networkProfileId,
            request.nodeId,
            Number(target.nodeVersion),
            now,
            now,
            JSON.stringify(target.capabilities),
            Number(target.machineVersion),
            Number(target.connectionVersion),
            String(target.connectionRevisionId),
            Number(target.imageVersionEntityVersion),
            Number(consumer.version),
            JSON.stringify(consumer.authorization),
            Number(network.version),
            networkRevisionId,
            networkRevisionId,
            ...storageFenceParams,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "INSERT INTO capacity_claims(id,allocation_id,pool_id,cpu_millis,memory_mib,scratch_mib,state,created_at_ms) SELECT ?,?,?,?, ?,?,'reserved',? WHERE EXISTS(SELECT 1 FROM allocations WHERE id=?)",
          params: [
            ids.claimId,
            ids.allocationId,
            String(target.poolId),
            resources.cpuMillis,
            resources.memoryMiB,
            resources.scratchMiB,
            now,
            ids.allocationId,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "INSERT INTO operations(id,installation_id,allocation_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms,runtime_identity_id,connection_revision_id,image_artifact_id,node_id) SELECT ?,NULL,?,1,1,i.controller_epoch,'allocation.provision',?,?,'planned',?,?,?, ?,?,?,?, ?,?,NULL FROM installations i JOIN allocations a ON a.id=? JOIN capacity_claims c ON c.allocation_id=a.id WHERE i.singleton=1",
          params: [
            ids.operationId,
            ids.allocationId,
            ids.validationId,
            `validation:${ids.validationId}`,
            hash(JSON.stringify(contract)),
            JSON.stringify({
              executionMode: String(target.backendKind),
              purpose: "validation",
              executionSnapshot: {
                capabilities: target.capabilities,
                nodeVersion: Number(target.nodeVersion),
                config: target.runtimeConfiguration,
                providerEvidence: target.providerEvidence,
              },
              validationId: ids.validationId,
              allocationId: ids.allocationId,
              contract,
            }),
            now,
            deadlineMs,
            now,
            now,
            String(target.runtimeIdentityId),
            String(target.connectionRevisionId),
            request.imageArtifactId,
            ids.allocationId,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "UPDATE image_versions SET status='validating',entity_version=entity_version+1,updated_at_ms=? WHERE id=? AND status IN ('draft','validating') AND entity_version=? AND EXISTS(SELECT 1 FROM allocations WHERE id=?)",
          params: [
            now,
            String(target.imageVersionId),
            Number(target.imageVersionEntityVersion),
            ids.allocationId,
          ],
          expectChanges: 1,
        },
      );
    }
    statements.unshift(grantFence);
    let reservationConflict = false;
    try {
      if (!input.blockReason)
        statements.unshift(
          await prepareMachineAdmission(
            this.db,
            String(target.machineId),
            request.nodeId,
            resources,
            now,
          ),
        );
      await this.db.batchTransaction(statements);
    } catch (error) {
      if (
        input.blockReason ||
        !error ||
        typeof error !== "object" ||
        !("code" in error) ||
        error.code !== "STORAGE_CAS_FAILED"
      )
        throw error;
      reservationConflict = true;
      if (input.retry) return { reserved: false, reservationConflict };
      await this.db.batchTransaction([
        grantFence,
        {
          kind: "run",
          sql: "INSERT INTO image_validations(id,image_artifact_id,node_id,requested_by_consumer_id,accepted_contract_json,scope_json,checks_json,deadline_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
          params: [
            ids.validationId,
            request.imageArtifactId,
            request.nodeId,
            request.requestedBy,
            JSON.stringify(contract),
            JSON.stringify({ purpose: "validation", internalOnly: true }),
            JSON.stringify({
              scheduler: "blocked",
              reason: "admission_or_authorization_changed_before_reservation",
            }),
            deadlineMs,
            now,
            now,
          ],
        },
      ]);
    }
    const reserved =
      !input.blockReason &&
      !reservationConflict &&
      !!(await this.db.get<Row>(
        "SELECT id FROM capacity_claims WHERE allocation_id=? AND state='reserved'",
        [ids.allocationId],
      ));
    return { reserved, reservationConflict };
  }

  async markRunning(id: string, now: number) {
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE image_validations SET state='running',checks_json=json_set(checks_json,'$.scheduler','running'),version=version+1,updated_at_ms=? WHERE id=? AND state='queued' AND deadline_ms>max(?, ${sqliteCurrentTimeMs})`,
        params: [now, id, now],
      },
    ]);
  }

  async completeTest(input: {
    validationId: string;
    claim: ValidationCompletionClaim;
    token: string;
    receipt: import("@hitchlet/execution-contract").ReadyReceipt;
    objects: readonly import("@hitchlet/execution-contract").OwnedResource[];
    now: number;
  }) {
    const { validationId, claim, token, receipt, objects, now } = input;
    const intent = claim.intent;
    const contract = intent.contract;
    const testedEvidence = {
      source: "provider_execution",
      outcome: "passed",
      testedAtMs: now,
      fingerprint: hash(
        JSON.stringify({
          contract,
          executionSnapshot: intent.executionSnapshot,
        }),
      ),
      manifestHash: hash(
        JSON.stringify((contract as Record<string, unknown>).manifest),
      ),
      receipt,
      objects,
      executionSnapshot: intent.executionSnapshot,
    };
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `WITH validation_clock(now_ms) AS MATERIALIZED (
                SELECT max(?, ${sqliteCurrentTimeMs})
              )
              UPDATE operations SET state='succeeded',result_json=json_patch(json_remove(COALESCE(result_json,'{}'),'$.code','$.diagnostic','$.reason'),json(?)),owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
               WHERE id=? AND kind='allocation.provision' AND allocation_id=? AND control_version=? AND owner_token=? AND version=? AND state='running'
                 AND locked_until_ms>(SELECT now_ms FROM validation_clock) AND deadline_ms>(SELECT now_ms FROM validation_clock)
                 AND EXISTS(SELECT 1 FROM image_validations v CROSS JOIN validation_clock c WHERE v.id=? AND v.state='running' AND v.deadline_ms>c.now_ms AND json_type(v.checks_json,'$.testedEvidence') IS NULL)
                 AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(operations.result_json,'{}'),'$.createEffects') e WHERE json_extract(e.value,'$.state')='unknown')
                 AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
        params: [
          now,
          JSON.stringify(receipt),
          now,
          claim.id,
          claim.allocationId,
          claim.controlVersion,
          token,
          claim.version,
          validationId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE image_validations SET state='releasing',test_outcome='pending',cleanup_status='running',checks_json=json_set(checks_json,'$.scheduler','releasing','$.testedEvidence',json(?)),version=version+1,updated_at_ms=? WHERE id=? AND state='running' AND json_type(checks_json,'$.testedEvidence') IS NULL",
        params: [JSON.stringify(testedEvidence), now, validationId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET desired_state='absent',observed_state='running',manifest_complete=1,manifest_id=?,manifest_revision=1,actual_resources_json=?,cleanup_status='running',control_version=control_version+1,version=version+1,updated_at_ms=? WHERE id=? AND image_validation_id=? AND control_version=? AND desired_state='present' AND resolved_provision_contract_id IS NOT NULL",
        params: [
          receipt.manifestId,
          JSON.stringify({ receipt, objects }),
          now,
          claim.allocationId,
          validationId,
          claim.controlVersion,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE capacity_claims SET state='committed',version=version+1,updated_at_ms=? WHERE allocation_id=? AND state='reserved'",
        params: [now, claim.allocationId],
        expectChanges: 1,
      },
      this.cleanupIntent(validationId, now, "tested"),
    ]);
  }

  /**
   * Reads the latest Images decision after the runtime has verified allocation absence.
   * @param validationId - Validation that owned the returned allocation.
   * @returns The versioned transition to commit with physical absence and capacity release.
   */
  async prepareVerifiedCleanup(
    validationId: string,
  ): Promise<ImageValidationCleanupTransition> {
    const row = await this.db.get<{
      state: string;
      version: number | bigint;
      termination_reason: string | null;
      tested_outcome: string | null;
    }>(
      "SELECT state,version,json_extract(checks_json,'$.terminationReason') AS termination_reason,json_extract(checks_json,'$.testedEvidence.outcome') AS tested_outcome FROM image_validations WHERE id=?",
      [validationId],
    );
    if (!row)
      throw new Error(
        "Image validation for the returned allocation is unavailable",
      );
    return this.lifecycle.settleVerifiedCleanup({
      validationId,
      state: this.terminationState(row.state),
      version: integer(row.version),
      terminationReason: row.termination_reason,
      testedOutcome: row.tested_outcome,
    });
  }

  private cleanupIntent(
    id: string,
    now: number,
    reason: string,
  ): import("../protocol.js").Statement {
    return {
      kind: "run",
      sql: "INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms) SELECT ?,a.id,a.runtime_identity_id,o.connection_revision_id,a.image_artifact_id,a.generation,a.control_version,i.controller_epoch,'allocation.cleanup','cleanup',a.id||':cleanup:'||a.generation||':'||a.control_version,'planned',?,json_object('reason',?,'purpose','validation','executionMode',json_extract(o.intent_json,'$.executionMode')),?,?,?,? FROM allocations a JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' JOIN installations i ON i.singleton=1 WHERE a.image_validation_id=? AND a.desired_state='absent'",
      params: [
        randomUUID(),
        hash(`${id}:${reason}`),
        reason,
        now,
        now + 30_000,
        now,
        now,
        id,
      ],
      expectChanges: 1,
    };
  }

  async terminate(
    id: string,
    reason: ImageValidationTerminationReason,
    now = this.now(),
  ) {
    await this.db.batchTransaction(
      await this.terminationStatements(id, reason, now),
    );
  }

  async terminationStatements(
    id: string,
    reason: ImageValidationTerminationReason,
    now = this.now(),
  ): Promise<import("../protocol.js").Statement[]> {
    const row = await this.db.get<Row>(
      "SELECT v.*,a.id AS allocation_id FROM image_validations v LEFT JOIN allocations a ON a.image_validation_id=v.id WHERE v.id=?",
      [id],
    );
    if (!row) return [];
    const state: ImageValidationTerminationState = this.terminationState(
      row.state,
    );
    const allocationId: string | undefined =
      typeof row.allocation_id === "string" ? row.allocation_id : undefined;
    let decision = this.lifecycle.decideTermination(
      { validationId: id, reason, now },
      {
        state,
        version: integer(row.version),
        allocationId,
      },
    );
    if (decision.kind === "none") return [];
    if (decision.kind === "begin-allocation-cleanup") {
      const operation = await this.db.get<Row>(
        "SELECT id,controller_epoch,request_hash,result_json,attempt_count FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
        [decision.allocationId],
      );
      decision = this.lifecycle.withProvisionEvidence(decision, {
        operationId:
          typeof operation?.id === "string" ? operation.id : undefined,
        controllerEpoch: Number(operation?.controller_epoch),
        attemptCount: Number(operation?.attempt_count),
        requestHash:
          typeof operation?.request_hash === "string"
            ? operation.request_hash
            : undefined,
        lastResult:
          typeof operation?.result_json === "string"
            ? parseJson(operation.result_json)
            : null,
      });
    }
    if (decision.kind === "record-revocation-during-release")
      return [
        {
          kind: "run",
          sql: "UPDATE image_validations SET test_outcome='failed',checks_json=json_set(checks_json,'$.terminationReason',?),version=version+1,updated_at_ms=? WHERE id=? AND state='releasing' AND version=?",
          params: [
            decision.reason,
            decision.now,
            decision.validationId,
            decision.expectedVersion,
          ],
          expectChanges: 1,
        },
      ];
    if (decision.kind === "complete-without-allocation") {
      return [
        {
          kind: "run",
          sql: "UPDATE image_validations SET state=?,test_outcome='failed',cleanup_status='complete',report_id=id,finished_at_ms=?,checks_json=json_set(checks_json,'$.scheduler',?,'$.terminationReason',?,'$.cleanupEvidence',json(?)),version=version+1,updated_at_ms=? WHERE id=? AND version=? AND state='queued'",
          params: [
            decision.terminalState,
            decision.now,
            decision.schedulerState,
            decision.reason,
            JSON.stringify(decision.cleanupEvidence),
            decision.now,
            decision.validationId,
            decision.expectedVersion,
          ],
          expectChanges: 1,
        },
      ];
    }
    return [
      {
        kind: "run",
        sql: "UPDATE image_validations SET state='releasing',test_outcome='failed',cleanup_status='running',checks_json=json_set(checks_json,'$.scheduler',?,'$.terminationReason',?,'$.failureEvidence',json(?)),version=version+1,updated_at_ms=? WHERE id=? AND version=? AND state IN ('queued','running')",
        params: [
          decision.schedulerState,
          decision.reason,
          JSON.stringify(decision.failureEvidence),
          decision.now,
          decision.validationId,
          decision.expectedVersion,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET desired_state='absent',control_version=control_version+1,version=version+1,updated_at_ms=? WHERE image_validation_id=? AND desired_state='present'",
        params: [decision.now, decision.validationId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='cancelled',owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=? WHERE allocation_id=? AND kind='allocation.provision' AND state='planned'",
        params: [decision.now, decision.allocationId],
      },
      this.cleanupIntent(decision.validationId, decision.now, decision.reason),
    ];
  }

  private terminationState(value: unknown): ImageValidationTerminationState {
    switch (value) {
      case "queued":
      case "running":
      case "releasing":
      case "cancelled":
      case "failed":
      case "succeeded":
        return value;
      default:
        return "other";
    }
  }

  async expireDue(now: number) {
    const rows = await this.db.all<Row>(
      "SELECT id,deadline_ms FROM image_validations WHERE state IN ('queued','running') ORDER BY deadline_ms,id LIMIT 100",
    );
    const due = rows.filter((row) =>
      this.lifecycle.isDeadlineDue(integer(row.deadline_ms), now),
    );
    for (const row of due)
      await this.terminate(String(row.id), "deadline_exceeded", now);
    return due.length;
  }

  noteBlocked(id: string, now: number) {
    return this.db.run(
      "UPDATE image_validations SET checks_json=json_set(checks_json,'$.scheduler','blocked','$.reason','current_admission_or_authorization_unavailable'),version=version+1,updated_at_ms=? WHERE id=? AND state='queued'",
      [now, id],
    );
  }

  async frozenNetwork(
    revisionId: string,
  ): Promise<ValidationNetworkProfile | undefined> {
    const row = await this.db.get<Row>(
      "SELECT p.id,r.id AS current_revision_id,p.version,p.status,r.policy_json FROM network_profiles p JOIN network_profile_revisions r ON r.profile_id=p.id WHERE r.id=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations pr WHERE pr.network_profile_revision_id=r.id)",
      [revisionId],
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      currentRevisionId: String(row.current_revision_id),
      version: integer(row.version),
      status: String(row.status),
      policy: parseJson(String(row.policy_json)),
    };
  }

  async blockedRuns(): Promise<readonly BlockedImageValidation[]> {
    const rows = await this.db.all<Row>(
      "SELECT v.* FROM image_validations v WHERE v.state='queued' AND NOT EXISTS(SELECT 1 FROM allocations a WHERE a.image_validation_id=v.id) ORDER BY created_at_ms LIMIT 32",
    );
    return rows.map((row) => ({
      id: String(row.id),
      acceptedContract: parseJson(String(row.accepted_contract_json)),
      deadlineMs: integer(row.deadline_ms),
    }));
  }

  async getValidation(id: string) {
    const r = await this.db.get<Row>(
      "SELECT report_id,id,image_artifact_id,node_id,requested_by_consumer_id,accepted_contract_json,state,test_outcome,cleanup_status,scope_json,checks_json,deadline_ms,finished_at_ms,evidence_expires_at_ms,version,created_at_ms,updated_at_ms FROM image_validations WHERE id=?",
      [id],
    );
    if (!r) return undefined;
    return {
      id: String(r.id),
      imageArtifactId: String(r.image_artifact_id),
      nodeId: String(r.node_id),
      requestedByConsumerId: String(r.requested_by_consumer_id),
      reportId: typeof r.report_id === "string" ? r.report_id : null,
      acceptedContract: parseJson(String(r.accepted_contract_json)),
      state: String(r.state),
      testOutcome: String(r.test_outcome),
      cleanupStatus: String(r.cleanup_status),
      scope: parseJson(String(r.scope_json)),
      checks: parseJson(String(r.checks_json)),
      deadlineMs: integer(r.deadline_ms),
      finishedAtMs:
        r.finished_at_ms === null ? null : integer(r.finished_at_ms),
      evidenceExpiresAtMs:
        r.evidence_expires_at_ms === null
          ? null
          : integer(r.evidence_expires_at_ms),
      version: integer(r.version),
      createdAtMs: integer(r.created_at_ms),
      updatedAtMs: integer(r.updated_at_ms),
    };
  }
}
