import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { StorageError, type Storage } from "../index.js";
import { createHash } from "node:crypto";
import {
  loadMachineAdmission,
  prepareMachineAdmission,
} from "./machine-admission.js";
import { evaluateMachineAdmission } from "@hitchlet/capacity";
import type {
  AcquireReceipt,
  AdmissionCommitCommand,
  AdmissionCommitOutcome,
  AdmissionPersistence,
  ConsumerAdmissionFacts,
  DirectoryAdmissionFact,
  ImageAdmissionFacts,
  NetworkAdmissionFacts,
  NetworkDenyAdmissionFacts,
  StorageAdmissionFacts,
  BindProvisionContractInput,
  PlacementAdmission,
  PlacementCandidateFacts,
  PlacementDirectory,
  PlacementQuota,
  PlacementReservation,
  PlacementReservationCheck,
  PlacementReservationOutcome,
  PlacementSearch,
  QueuedTicketPlacement,
  TicketPlacementAssessment,
  TicketPlacementPersistence,
} from "@hitchlet/contracts/ticket-admission";
import type { IssuedTicket } from "@hitchlet/contracts/ticket-lifecycle";
import {
  LeaseContractEvidenceKind,
  type LeaseContractEvidence,
} from "@hitchlet/contracts/ticket-return";
import type { LeaseContractScope } from "@hitchlet/tickets/contract";
import type { ReadRow as Row } from "../read-projection.js";
import {
  parseJson,
  projectCandidate,
  projectDirectoryEntry,
  projectQueuedPlacement,
  projectReceipt,
  readObject,
  stable,
  validateQuotaInteger,
} from "./reservation-projection.js";

// These predicates serve both the snapshot explanation and the authoritative atomic reservation.
const activeCount =
  "(SELECT count(*) FROM tickets WHERE consumer_id=? AND phase IN ('reserved','provisioning','ready','releasing'))";
const consumerUsage = (column: string) =>
  `(SELECT coalesce(sum(c.${column}),0) FROM capacity_claims c JOIN allocations a ON a.id=c.allocation_id JOIN tickets t ON t.id=a.ticket_id WHERE t.consumer_id=? AND a.purpose='tenant' AND c.state<>'released')`;
const frozenProfilesAvailable =
  "NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id)";
const imageCacheAvailable =
  "NOT EXISTS(SELECT 1 FROM image_caches ev JOIN image_artifacts ea ON ea.id=ev.image_artifact_id JOIN image_artifacts target ON target.id=? AND target.content_digest=ea.content_digest WHERE ev.node_id=? AND ev.observed_state='evicting')";

export interface ReservationWrite {
  readonly allocationId: string;
  readonly claimId: string;
  readonly leaseId: string;
  readonly ticketId: string;
  readonly consumerId: string;
  readonly consumerVersion: number;
  readonly quotaJson: string;
  readonly nodeId: string;
  readonly nodeVersion: number;
  readonly machineId: string;
  readonly machineVersion: number;
  readonly runtimeIdentityId: string;
  readonly connectionRevisionId: string;
  readonly executionMode: PlacementCandidateFacts["executionMode"];
  readonly runtimeConfigJson: string;
  readonly operationId: string;
  readonly installationId: string | null;
  readonly controllerEpoch: number;
  readonly artifactId: string;
  readonly poolId: string;
  readonly poolVersion: number;
  readonly transition: PlacementReservation["transition"];
  readonly generation: number;
  readonly resourceContractJson: string;
  readonly requested: {
    readonly cpuMillis: number;
    readonly memoryMiB: number;
    readonly scratchMiB: number;
  };
  readonly consumerLimits: {
    readonly maxActiveTickets: number;
    readonly cpuMillis: number;
    readonly memoryMiB: number;
    readonly scratchMiB: number;
  };
  readonly now: number;
  readonly deadline: number;
}

/** Frozen application values used by the SQLite issue transaction. */
interface QueuedTicketWrite {
  readonly issued: IssuedTicket;
  readonly consumerId: string;
  readonly versionId: string;
  readonly networkRevisionId: string;
  readonly networkProfileId: string;
  readonly denyRevisionId: string;
  readonly acceptedJson: string;
  readonly requestHash: string;
  readonly frozenJson: string;
  readonly cpuMillis: number;
  readonly memoryMiB: number;
  readonly scratchMiB: number;
  readonly clientRef: string | null;
  readonly now: number;
  readonly queueDeadline: number;
  readonly quotaJson: string;
  readonly consumerVersion: number;
  readonly maxQueued: number;
  readonly storageRows: readonly {
    profileId: string;
    revisionId: string;
    path: string;
    mount: string;
    mode: string;
  }[];
  readonly storageGrantIds: readonly string[];
  readonly key: string;
}

/** Foundation ledger writes paired with the respective physical transaction. */
interface ReservationContractWriter {
  issue(
    scope: LeaseContractScope,
    consumerId: string,
    statements: readonly Statement[],
  ): Promise<void>;
  begin(
    reference: LeaseContractEvidence,
    expectedTicketVersion: number,
    statements: readonly Statement[],
  ): Promise<void>;
}

/** SQLite business projections and atomic physical plus Foundation ledger writes. */
export class SQLiteTicketStore
  implements
    AdmissionPersistence,
    PlacementDirectory,
    TicketPlacementPersistence
{
  public constructor(
    private readonly storage: Storage,
    private readonly contracts: ReservationContractWriter,
  ) {}

  public async admissionReceipt(
    consumerId: string,
    key: string,
  ): Promise<AcquireReceipt | undefined> {
    const row: Row | undefined = await this.idempotency(consumerId, key);
    return row ? projectReceipt(row) : undefined;
  }

  public async admit(
    command: AdmissionCommitCommand,
  ): Promise<AdmissionCommitOutcome> {
    const { consumerId, key, requestHash, issued } = command;
    const { ticketId } = issued;
    const { prepared } = command;
    const {
      consumerVersion,
      maxQueued,
      quotaSnapshot,
      networkProfileId,
      denyRevisionId,
      storageGrants,
    } = prepared.commitFacts;
    const { contract, versionId } = prepared;
    const now = prepared.observedAtMs;
    const queued: QueuedTicketWrite = {
      issued,
      consumerId,
      versionId,
      networkRevisionId: prepared.networkRevisionId,
      networkProfileId,
      denyRevisionId,
      acceptedJson: stable(contract),
      requestHash,
      frozenJson: stable(command.frozenSelection),
      cpuMillis: contract.resources.request.cpuMillis,
      memoryMiB: contract.resources.request.memoryMiB,
      scratchMiB: contract.resources.request.scratchMiB,
      clientRef: contract.clientRef ?? null,
      now,
      queueDeadline: command.queueDeadlineMs,
      quotaJson: JSON.stringify(quotaSnapshot),
      consumerVersion,
      maxQueued,
      storageRows: storageGrants,
      storageGrantIds: storageGrants.map((selection) => selection.grantId),
      key,
    };
    const issue: (statements: readonly Statement[]) => Promise<void> =
      this.contracts.issue.bind(
        this.contracts,
        {
          ticketId,
          cpuMillis: queued.cpuMillis,
          memoryMiB: queued.memoryMiB,
          scratchMiB: queued.scratchMiB,
        },
        consumerId,
      );
    try {
      await this.createQueuedTicket(queued, issue);
      return { kind: "created", ticketId };
    } catch (error: unknown) {
      const won = await this.idempotency(consumerId, key);
      if (won) return { kind: "receipt", receipt: projectReceipt(won) };
      let consumerActive: boolean | undefined;
      if (
        error instanceof StorageError &&
        error.code === "STORAGE_CAS_FAILED"
      ) {
        const currentConsumer: Row | undefined =
          await this.readConsumer(consumerId);
        consumerActive = currentConsumer?.status === "active";
      }
      const currentQueue: Row | undefined =
        consumerActive === false
          ? undefined
          : await this.queuedCount(consumerId);
      return {
        kind: "write_failed",
        error,
        consumerActive,
        queuedCount:
          currentQueue === undefined ? undefined : Number(currentQueue.count),
      };
    }
  }

  private idempotency(
    consumerId: string,
    key: string,
  ): Promise<Row | undefined> {
    return this.storage.get<Row>(
      "SELECT request_hash,ticket_id,response_status,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.acquire' AND idempotency_key=?",
      [consumerId, key],
    );
  }
  public async rejectApplication(
    consumerId: string,
    key: string,
    hash: string,
    code: string,
    status: number,
    now: number,
  ): Promise<AcquireReceipt> {
    // The same PK is inserted by createQueuedTicket inside its Ticket transaction.
    // A rejection that wins here prevents an in-flight same-key Ticket commit.
    await this.storage.run(
      "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,response_status,safe_response_json,created_at_ms,retain_until_ms) VALUES(?,'tickets.acquire',?,?,?,?,?,?) ON CONFLICT(consumer_id,route_scope,idempotency_key) DO NOTHING",
      [
        consumerId,
        key,
        hash,
        status,
        JSON.stringify({ operationOutcome: "rejected", code }),
        now,
        now + 180 * 86400000,
      ],
    );
    const result = await this.idempotency(consumerId, key);
    if (!result) throw new Error("Acquire rejection receipt unavailable");
    return projectReceipt(result);
  }

  public async consumer(
    consumerId: string,
  ): Promise<ConsumerAdmissionFacts | undefined> {
    const row: Row | undefined = await this.readConsumer(consumerId);
    if (!row) return undefined;
    return {
      active: row.status === "active",
      authorization: parseJson(
        row.authorization_json,
        "consumer authorization",
      ),
      quota: parseJson(row.quota_json, "consumer quota"),
      version: Number(row.version),
    };
  }

  private readConsumer(consumerId: string): Promise<Row | undefined> {
    return this.storage.get<Row>(
      "SELECT authorization_json,quota_json,status,version FROM consumers WHERE id=?",
      [consumerId],
    );
  }
  private queuedCount(consumerId: string): Promise<Row | undefined> {
    return this.storage.get<Row>(
      "SELECT count(*) AS count FROM tickets WHERE consumer_id=? AND phase='queued'",
      [consumerId],
    );
  }
  public async imageAlias(
    imageId: string,
    alias: string,
  ): Promise<string | undefined> {
    const row: Row | undefined = await this.storage.get<Row>(
      "SELECT a.image_version_id FROM image_aliases a JOIN image_versions v ON v.id=a.image_version_id WHERE a.image_id=? AND a.alias=? AND v.status='published'",
      [imageId, alias],
    );
    return row ? String(row.image_version_id) : undefined;
  }

  public async imageVersion(
    versionId: string,
  ): Promise<ImageAdmissionFacts | undefined> {
    const row: Row | undefined = await this.storage.get<Row>(
      "SELECT v.image_id,v.status,v.manifest_json,i.status AS image_status,i.owner_consumer_id FROM image_versions v JOIN images i ON i.id=v.image_id WHERE v.id=?",
      [versionId],
    );
    return row === undefined
      ? undefined
      : {
          imageId: String(row.image_id),
          status: String(row.status),
          imageStatus: String(row.image_status),
          ownerConsumerId:
            typeof row.owner_consumer_id === "string"
              ? row.owner_consumer_id
              : null,
        };
  }

  public async networkRevision(
    profileId: string,
  ): Promise<NetworkAdmissionFacts | undefined> {
    const row: Row | undefined = await this.storage.get<Row>(
      "SELECT p.current_revision_id,r.id,r.policy_json FROM network_profiles p JOIN network_profile_revisions r ON r.id=p.current_revision_id AND r.profile_id=p.id WHERE p.id=? AND p.status='active'",
      [profileId],
    );
    return !row?.id
      ? undefined
      : {
          revisionId: String(row.id),
          policy: parseJson(row.policy_json, "network policy"),
        };
  }

  public async storageRevision(
    profileId: string,
  ): Promise<StorageAdmissionFacts | undefined> {
    const row: Row | undefined = await this.storage.get<Row>(
      "SELECT p.current_revision_id,r.config_json,r.kind,r.secret_version_ref FROM storage_profiles p JOIN storage_profile_revisions r ON r.id=p.current_revision_id AND r.profile_id=p.id WHERE p.id=? AND p.status='active'",
      [profileId],
    );
    return !row?.current_revision_id
      ? undefined
      : {
          revisionId: String(row.current_revision_id),
          protocol: String(row.kind),
          configuration: parseJson(row.config_json, "storage configuration"),
          secretVersionRef:
            typeof row.secret_version_ref === "string"
              ? row.secret_version_ref
              : null,
        };
  }

  public async authorizedDirectory(
    versionId: string,
    nodeIds?: readonly string[],
  ): Promise<readonly DirectoryAdmissionFact[]> {
    const rows: Row[] = await this.storage.all<Row>(
      `SELECT n.id,n.machine_id,n.backend_kind,m.site_id,a.architecture FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN image_artifacts a ON a.image_version_id=? AND a.backend_kind=n.backend_kind AND COALESCE(json_extract(a.requirements_json,'$.bootstrap.mechanism'),'')<>'hyperv-platform-ubuntu-v1' WHERE n.admission IN ('enabled','draining') AND m.admission IN ('enabled','draining') AND m.source='local' ${nodeIds ? `AND n.id IN (${nodeIds.map(() => "?").join(",")})` : ""}`,
      [versionId, ...(nodeIds ?? [])],
    );
    return rows.map(projectDirectoryEntry);
  }

  public async lifecyclePolicy(policyId?: string): Promise<string | undefined> {
    const row: Row | undefined = policyId
      ? await this.storage.get<Row>(
          "SELECT id,config_json FROM policies WHERE id=? AND kind='lifecycle'",
          [policyId],
        )
      : await this.storage.get<Row>(
          "SELECT id,config_json FROM policies WHERE kind='lifecycle' ORDER BY id LIMIT 1",
        );
    return typeof row?.id === "string" ? row.id : undefined;
  }

  public async networkDenyBaseline(): Promise<
    NetworkDenyAdmissionFacts | undefined
  > {
    const row: Row | undefined = await this.storage.get<Row>(
      "SELECT id,management_deny_rules_json FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1",
    );
    return !row?.id
      ? undefined
      : {
          revisionId: String(row.id),
          rules: parseJson(
            row.management_deny_rules_json,
            "management deny rules",
          ),
        };
  }
  refreshSimulatorFixtureObservation(
    installationId: string,
    now: number,
  ): Promise<unknown> {
    const observedAt = new Date(now).toISOString();
    const expiresAt = new Date(now + 3600000).toISOString();
    return this.storage.run(
      `UPDATE nodes SET observed_at_ms=?,capabilities_json=json_set(capabilities_json,'$.observedAt',?,'$.expiresAt',?),version=version+1,updated_at_ms=?
      WHERE id IN (
        SELECT n.id FROM nodes n
        JOIN machines m ON m.id=n.machine_id
        JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id
        JOIN provider_connection_revisions pcr ON pcr.id=pc.current_revision_id AND pcr.verified_runtime_identity_id=n.runtime_identity_id
        JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
        WHERE m.source='local' AND n.backend_kind='portainer' AND n.observed_health='healthy'
          AND json_extract(n.config_json,'$.executionMode')='simulator'
          AND json_extract(n.config_json,'$.simulatorFixtureInstallationId')=?
          AND json_extract(n.capabilities_json,'$.providerVersion')='simulator'
          AND pcr.endpoint_ref='simulator://local'
          AND json_extract(pcr.evidence_json,'$.executionMode')='simulator'
          AND ri.native_id='hitchlet-simulator'
          AND (n.observed_at_ms+30000<=? OR json_extract(n.capabilities_json,'$.expiresAt')<=?)
      )`,
      [now, observedAt, expiresAt, now, installationId, now, observedAt],
    );
  }
  private async createQueuedTicket(
    input: QueuedTicketWrite,
    write: (statements: readonly Statement[]) => Promise<void>,
  ): Promise<void> {
    const { ticketId, phase, version } = input.issued;
    const statements: readonly Statement[] = [
      {
        kind: "run",
        sql: "INSERT INTO tickets(id,consumer_id,phase,image_version_id,network_profile_revision_id,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,client_ref,version,created_at_ms,updated_at_ms,queue_deadline_ms,scheduling_reason_json) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM tickets WHERE consumer_id=? AND phase=?) < ? AND EXISTS(SELECT 1 FROM consumers c WHERE c.id=? AND c.version=? AND c.status='active' AND c.quota_json=?) AND EXISTS(SELECT 1 FROM image_versions v JOIN images i ON i.id=v.image_id WHERE v.id=? AND v.status='published' AND i.status='active' AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?)) AND EXISTS(SELECT 1 FROM network_profiles p WHERE p.id=? AND p.current_revision_id=? AND p.status='active') AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=?) AND ?=(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1)",
        params: [
          ticketId,
          input.consumerId,
          phase,
          input.versionId,
          input.networkRevisionId,
          input.acceptedJson,
          input.requestHash,
          input.frozenJson,
          input.cpuMillis,
          input.memoryMiB,
          input.scratchMiB,
          input.clientRef,
          version,
          input.now,
          input.now,
          input.queueDeadline,
          JSON.stringify({ code: "awaiting_scheduler" }),
          input.consumerId,
          phase,
          input.maxQueued,
          input.consumerId,
          input.consumerVersion,
          input.quotaJson,
          input.versionId,
          input.consumerId,
          input.networkProfileId,
          input.networkRevisionId,
          input.networkRevisionId,
          input.denyRevisionId,
        ],
        expectChanges: 1,
      },
      ...input.storageRows.map((row, i) => {
        const grantId = input.storageGrantIds[i];
        if (!grantId) throw new Error("Missing frozen storage grant id");
        return {
          kind: "run" as const,
          sql: "INSERT INTO ticket_storage_grants(id,ticket_id,storage_profile_revision_id,authorized_subpath,mount_path,mode,created_at_ms) SELECT ?,?,r.id,?,?,?,? FROM storage_profiles p JOIN storage_profile_revisions r ON r.id=p.current_revision_id AND r.profile_id=p.id WHERE p.id=? AND p.status='active' AND r.id=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations rev WHERE rev.storage_profile_revision_id=r.id)",
          params: [
            grantId,
            ticketId,
            row.path,
            row.mount,
            row.mode,
            input.now,
            row.profileId,
            row.revisionId,
          ],
          expectChanges: 1,
        };
      }),
      {
        kind: "run",
        sql: "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,ticket_id,response_status,safe_response_json,created_at_ms,retain_until_ms) VALUES(?,'tickets.acquire',?,?,?,202,?,?,?)",
        params: [
          input.consumerId,
          input.key,
          input.requestHash,
          ticketId,
          JSON.stringify({ ticketId, phase }),
          input.now,
          input.now + 180 * 86400000,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) VALUES('ticket',?,?,'ticket.queued',?,?,?)",
        params: [
          ticketId,
          version,
          input.consumerId,
          input.now,
          JSON.stringify({ phase }),
        ],
      },
    ];
    await write(statements);
  }
  public async queuedTickets(
    now: number,
  ): Promise<readonly QueuedTicketPlacement[]> {
    const rows: Row[] = await this.storage.all<Row>(
      `SELECT t.* FROM tickets t WHERE t.phase='queued' AND t.queue_deadline_ms>?
       ORDER BY coalesce((SELECT max(e.rowid) FROM events e
                          JOIN tickets r ON r.id=e.aggregate_id
                          WHERE r.consumer_id=t.consumer_id
                            AND e.aggregate_type='ticket' AND e.event_type='ticket.reserved'),0),
                t.created_at_ms,t.id`,
      [now],
    );
    return rows.map(projectQueuedPlacement);
  }

  public async schedulingCandidates(
    query: PlacementSearch,
  ): Promise<readonly PlacementCandidateFacts[]> {
    const candidates: Row[] = await this.storage.all<Row>(
      `SELECT n.id AS node_id,n.version AS node_version,n.machine_id,n.runtime_identity_id,n.backend_kind,n.pool_id,n.capabilities_json,n.config_json,n.observed_at_ms,m.version AS machine_version,m.site_id,m.labels_json AS machine_labels,m.admission AS machine_admission,m.observed_power,m.power_lifecycle,m.power_cycle_id,m.power_transition_id,m.shutdown_operation_id,m.accepted_shutdown_receipt_id,m.out_of_band_evidence_id,m.wake_not_before_ms,m.shutdown_accepted_at_ms,m.power_transition_deadline_ms,m.wake_attempt_count,m.updated_at_ms AS machine_updated_at_ms,m.desired_power,m.capabilities_json AS machine_capabilities,power_policy.config_json AS power_policy_json,p.version AS pool_version,p.parent_allocation_id,p.total_cpu_millis,p.total_memory_mib,p.total_scratch_mib,p.system_cpu_millis,p.system_memory_mib,p.system_scratch_mib,a.id AS artifact_id,a.architecture,a.guest_os,a.environment_kind,a.requirements_json,a.minimum_cpu_millis,a.minimum_memory_mib,a.minimum_scratch_mib,a.access_recipe_json,pcr.id AS connection_revision_id,EXISTS(SELECT 1 FROM operations o JOIN agent_commands c ON c.operation_id=o.id AND c.kind='machine.shutdown' JOIN agents ag ON ag.id=c.agent_id AND ag.machine_id=m.id JOIN agent_receipts r ON r.command_id=c.id AND r.agent_id=c.agent_id WHERE o.id=m.shutdown_operation_id AND o.machine_id=m.id AND o.kind='machine.shutdown' AND o.state IN ('running','succeeded') AND r.id=m.accepted_shutdown_receipt_id AND r.phase='accepted' AND r.observed_at_ms>=m.shutdown_accepted_at_ms AND r.received_at_ms<=m.power_transition_deadline_ms) AS shutdown_evidence
      FROM nodes n JOIN machines m ON m.id=n.machine_id LEFT JOIN policies power_policy ON power_policy.id=m.policy_id AND power_policy.kind='machine' LEFT JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1 AND pc.runtime_identity_id=n.runtime_identity_id LEFT JOIN provider_connection_revisions pcr ON pcr.id=pc.current_revision_id AND pcr.verified_runtime_identity_id=n.runtime_identity_id JOIN capacity_pools p ON p.id=n.pool_id LEFT JOIN image_artifacts a ON a.image_version_id=? AND a.backend_kind=n.backend_kind AND COALESCE(json_extract(a.requirements_json,'$.bootstrap.mechanism'),'')<>'hyperv-platform-ubuntu-v1' AND a.environment_kind=? AND (? IS NULL OR a.guest_os=?) AND a.architecture IN (${query.architectures.map(() => "?").join(",")}) WHERE m.source='local' AND n.backend_kind IN (${query.providers.map(() => "?").join(",")}) AND m.site_id IN (${query.siteIds.map(() => "?").join(",")}) AND n.id IN (${query.nodeIds.map(() => "?").join(",")}) AND m.id IN (${query.machineIds.map(() => "?").join(",")}) ORDER BY n.id,a.architecture`,
      [
        query.imageVersion,
        query.kind,
        query.guestOs ?? null,
        query.guestOs ?? null,
        ...query.architectures,
        ...query.providers,
        ...query.siteIds,
        ...query.nodeIds,
        ...query.machineIds,
      ],
    );
    return candidates.map(projectCandidate);
  }

  public async machineAdmission(
    candidate: Pick<PlacementCandidateFacts, "machineId" | "nodeId">,
    now: number,
    requested: ReservationWrite["requested"],
  ): Promise<PlacementAdmission> {
    const snapshot = await loadMachineAdmission(
      this.storage,
      candidate.machineId,
      now,
    );
    return evaluateMachineAdmission(
      snapshot.context,
      now,
      candidate.nodeId,
      requested,
    );
  }
  public async consumerQuota(
    consumerId: string,
  ): Promise<PlacementQuota | undefined> {
    const row: Row | undefined = await this.storage.get<Row>(
      "SELECT quota_json,version,status FROM consumers WHERE id=?",
      [consumerId],
    );
    if (typeof row?.quota_json !== "string") return undefined;
    const quota: Record<string, unknown> = readObject(
      parseJson(row.quota_json, "consumer quota"),
    );
    const maximum: Record<string, unknown> = readObject(quota.maxResources);
    return {
      version: Number(row.version),
      fence: row.quota_json,
      limits: {
        maxActiveTickets: validateQuotaInteger(
          quota.maxActiveTickets,
          "maxActiveTickets",
          0,
        ),
        cpuMillis: validateQuotaInteger(
          maximum.cpuMillis,
          "maxResources.cpuMillis",
          1,
        ),
        memoryMiB: validateQuotaInteger(
          maximum.memoryMiB,
          "maxResources.memoryMiB",
          1,
        ),
        scratchMiB: validateQuotaInteger(
          maximum.scratchMiB,
          "maxResources.scratchMiB",
          0,
        ),
      },
    };
  }

  public async setSchedulingReason(
    ticketId: string,
    ticketVersion: number,
    now: number,
    assessment: TicketPlacementAssessment,
  ): Promise<void> {
    await this.storage.run(
      `UPDATE tickets SET scheduling_reason_json=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND phase='queued' AND queue_deadline_ms>max(?,${sqliteCurrentTimeMs})`,
      [
        JSON.stringify({ ...assessment, checkedAtMs: now }),
        now,
        ticketId,
        ticketVersion,
        now,
      ],
    );
  }
  public async bindProvisionContract(
    input: BindProvisionContractInput,
    now: number,
  ): Promise<void> {
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE allocations SET resolved_provision_contract_id=?,version=version+1,updated_at_ms=? WHERE id=? AND generation=? AND control_version=? AND resolved_provision_contract_id IS NULL AND EXISTS(SELECT 1 FROM tickets t WHERE t.id=allocations.ticket_id AND t.phase IN ('reserved','provisioning') AND t.version=? AND json_extract(t.accepted_contract_json,'$.selectionHash')=? AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id)) AND EXISTS(SELECT 1 FROM nodes n JOIN machines m ON m.id=n.machine_id WHERE n.id=allocations.node_id AND n.version=? AND n.observed_health='healthy' AND n.observed_at_ms+120000>? AND m.observed_power='on') AND EXISTS(SELECT 1 FROM resolved_provision_contracts c WHERE c.id=? AND c.node_id=allocations.node_id AND c.selection_hash=? AND c.selection_hash=json_extract((SELECT accepted_contract_json FROM tickets WHERE id=allocations.ticket_id),'$.selectionHash'))",
        params: [
          input.contractId,
          now,
          input.allocationId,
          input.generation,
          input.controlVersion,
          input.ticketVersion,
          input.selectionHash,
          input.nodeVersion,
          now,
          input.contractId,
          input.selectionHash,
        ],
        expectChanges: 1,
      },
    ]);
  }
  public async reservationBlockers(
    input: PlacementReservationCheck,
  ): Promise<string[]> {
    const row = await this.storage.get<Row>(
      `SELECT ${activeCount} >= ? AS consumer_active_quota_exceeded,
       ${consumerUsage("cpu_millis")} + ? > ? OR ${consumerUsage("memory_mib")} + ? > ? OR ${consumerUsage("scratch_mib")} + ? > ? AS consumer_resource_quota_exceeded,
       NOT (${frozenProfilesAvailable}) AS profile_grant_revoked,
       NOT (${imageCacheAvailable}) AS image_cache_evicting
       FROM tickets t WHERE t.id=?`,
      [
        input.consumerId,
        input.consumerLimits.maxActiveTickets,
        input.consumerId,
        input.requested.cpuMillis,
        input.consumerLimits.cpuMillis,
        input.consumerId,
        input.requested.memoryMiB,
        input.consumerLimits.memoryMiB,
        input.consumerId,
        input.requested.scratchMiB,
        input.consumerLimits.scratchMiB,
        input.artifactId,
        input.nodeId,
        input.ticketId,
      ],
    );
    return row
      ? Object.entries(row)
          .filter(([, blocked]) => Number(blocked) === 1)
          .map(([code]) => code)
      : ["reservation_conflict"];
  }

  public async reservePlacement(
    reservation: PlacementReservation,
  ): Promise<PlacementReservationOutcome> {
    const { check, ticket, transition, candidate, quota, now } = reservation;
    const write: ReservationWrite = {
      ...check,
      ticketId: transition.ticketId,
      allocationId: reservation.allocationId,
      claimId: reservation.claimId,
      leaseId: reservation.leaseId,
      operationId: reservation.operationId,
      installationId: reservation.installationId,
      controllerEpoch: reservation.controllerEpoch,
      deadline: reservation.deadline,
      consumerVersion: quota.version,
      quotaJson: quota.fence,
      nodeVersion: candidate.nodeVersion,
      machineId: candidate.machineId,
      machineVersion: candidate.machineVersion,
      runtimeIdentityId: candidate.runtimeIdentityId,
      connectionRevisionId: String(candidate.connectionRevisionId),
      executionMode: candidate.executionMode,
      runtimeConfigJson: candidate.executionConfigurationFence,
      poolId: candidate.poolId,
      poolVersion: candidate.poolVersion,
      transition,
      generation: 1,
      resourceContractJson: stable(ticket.contract.resources),
      now,
    };
    const begin: (statements: readonly Statement[]) => Promise<void> =
      this.contracts.begin.bind(
        this.contracts,
        {
          kind: LeaseContractEvidenceKind.Provision,
          ticketId: transition.ticketId,
          allocationId: write.allocationId,
          leaseId: write.leaseId,
          generation: write.generation,
          controlVersion: 1,
          operationId: write.operationId,
        },
        transition.expectedVersion,
      );
    try {
      await this.reserve(write, begin);
      return { kind: "reserved" };
    } catch (error: unknown) {
      if (
        !(error instanceof StorageError) ||
        error.code !== "STORAGE_CAS_FAILED"
      )
        throw error;
      const admission: PlacementAdmission = await this.machineAdmission(
        candidate,
        now,
        check.requested,
      );
      const blockers: string[] = await this.reservationBlockers(check);
      return {
        kind: "changed",
        reasons: [...admission.reasonCodes, ...blockers],
      };
    }
  }

  private async reserve(
    input: ReservationWrite,
    write: (statements: readonly Statement[]) => Promise<void>,
  ): Promise<void> {
    const capCheck =
      "((SELECT coalesce(sum(cpu_millis),0) FROM capacity_claims WHERE pool_id=? AND state<>'released') + ?) <= p.total_cpu_millis-p.system_cpu_millis AND ((SELECT coalesce(sum(memory_mib),0) FROM capacity_claims WHERE pool_id=? AND state<>'released') + ?) <= p.total_memory_mib-p.system_memory_mib AND ((SELECT coalesce(sum(scratch_mib),0) FROM capacity_claims WHERE pool_id=? AND state<>'released') + ?) <= p.total_scratch_mib-p.system_scratch_mib";
    const request = input.requested;
    const limits = input.consumerLimits;
    const guardParams = [
      input.poolId,
      request.cpuMillis,
      input.poolId,
      request.memoryMiB,
      input.poolId,
      request.scratchMiB,
      input.consumerId,
      limits.maxActiveTickets,
      input.consumerId,
      request.cpuMillis,
      limits.cpuMillis,
      input.consumerId,
      request.memoryMiB,
      limits.memoryMiB,
      input.consumerId,
      request.scratchMiB,
      limits.scratchMiB,
    ];
    const humanUseFence = await prepareMachineAdmission(
      this.storage,
      input.machineId,
      input.nodeId,
      input.requested,
      input.now,
    );
    const statements: readonly Statement[] = [
      humanUseFence,
      {
        kind: "run",
        // This allocation CAS runs inside the same IMMEDIATE transaction as Foundation and all reservation writes.
        sql:
          `INSERT INTO allocations(id,purpose,ticket_id,machine_id,node_id,runtime_identity_id,resolved_provision_contract_id,image_artifact_id,generation,control_version,desired_state,observed_state,cleanup_status,resource_contract_json,ownership_json,version,created_at_ms,updated_at_ms) SELECT ?, 'tenant', ?, ?, ?, ?, NULL, ?, ?,1,'present','unknown','pending',?,'{}',1,?,? WHERE EXISTS(SELECT 1 FROM tickets t WHERE t.id=? AND t.phase=? AND t.version=? AND t.queue_deadline_ms>max(?,${sqliteCurrentTimeMs}) AND json_extract(t.request_json,'$.locality')='local_only' AND EXISTS(SELECT 1 FROM consumers c WHERE c.id=t.consumer_id AND c.version=? AND c.quota_json=?) AND ` +
          frozenProfilesAvailable +
          ") AND EXISTS(SELECT 1 FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN capacity_pools p ON p.id=n.pool_id WHERE n.id=? AND n.version=? AND m.id=? AND m.version=? AND m.source='local' AND m.admission='enabled' AND n.admission='enabled' AND p.version=? AND p.id=? AND (p.parent_allocation_id IS NULL OR EXISTS(SELECT 1 FROM allocations pa JOIN image_artifacts pai ON pai.id=pa.image_artifact_id WHERE pa.id=p.parent_allocation_id AND pa.machine_id=m.id AND pa.purpose='infrastructure' AND pai.environment_kind='vm' AND pa.desired_state='present' AND pa.observed_state='running' AND pa.cleanup_status IN ('pending','running') AND p.total_cpu_millis<=(SELECT coalesce(sum(c.cpu_millis),0) FROM capacity_claims c WHERE c.allocation_id=pa.id AND c.state='committed') AND p.total_memory_mib<=(SELECT coalesce(sum(c.memory_mib),0) FROM capacity_claims c WHERE c.allocation_id=pa.id AND c.state='committed') AND p.total_scratch_mib<=(SELECT coalesce(sum(c.scratch_mib),0) FROM capacity_claims c WHERE c.allocation_id=pa.id AND c.state='committed'))) AND " +
          capCheck +
          `) AND ${activeCount} < ? AND ${consumerUsage("cpu_millis")} + ? <= ? AND ${consumerUsage("memory_mib")} + ? <= ? AND ${consumerUsage("scratch_mib")} + ? <= ? AND ${imageCacheAvailable}`,
        params: [
          input.allocationId,
          input.ticketId,
          input.machineId,
          input.nodeId,
          input.runtimeIdentityId,
          input.artifactId,
          input.generation,
          input.resourceContractJson,
          input.now,
          input.now,
          input.ticketId,
          input.transition.from,
          input.transition.expectedVersion,
          input.now,
          input.consumerVersion,
          input.quotaJson,
          input.nodeId,
          input.nodeVersion,
          input.machineId,
          input.machineVersion,
          input.poolVersion,
          input.poolId,
          ...guardParams,
          input.artifactId,
          input.nodeId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO leases(id,ticket_id,allocation_id,generation,state,created_at_ms,updated_at_ms,claim_by_ms) VALUES(?,?,?,?,'pending',?,?,?)",
        params: [
          input.leaseId,
          input.ticketId,
          input.allocationId,
          input.generation,
          input.now,
          input.now,
          input.deadline,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,1,?,'allocation.provision','provision',?,'planned',?,?,?, ?,?,?)",
        params: [
          input.operationId,
          input.allocationId,
          input.runtimeIdentityId,
          input.connectionRevisionId,
          input.artifactId,
          input.generation,
          input.controllerEpoch,
          `${input.allocationId}:provision:${input.generation}:1`,
          createHash("sha256")
            .update(
              `${input.allocationId}:${input.ticketId}:${input.generation}`,
            )
            .digest("hex"),
          JSON.stringify({
            ticketId: input.ticketId,
            purpose: "tenant",
            executionMode: input.executionMode,
            runtimeConfig: JSON.parse(input.runtimeConfigJson),
          }),
          input.now,
          input.deadline,
          input.now,
          input.now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO capacity_claims(id,allocation_id,pool_id,component,state,cpu_millis,memory_mib,scratch_mib,version,created_at_ms,updated_at_ms) VALUES(?,?,?,'combined','reserved',?,?,?,?,?,?)",
        params: [
          input.claimId,
          input.allocationId,
          input.poolId,
          request.cpuMillis,
          request.memoryMiB,
          request.scratchMiB,
          1,
          input.now,
          input.now,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE tickets SET phase=?,version=version+1,updated_at_ms=?,provision_deadline_ms=?,scheduling_reason_json=NULL WHERE id=? AND version=? AND phase=?",
        params: [
          input.transition.to,
          input.now,
          input.deadline,
          input.transition.ticketId,
          input.transition.expectedVersion,
          input.transition.from,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE capacity_pools SET version=version+1,updated_at_ms=? WHERE id=? AND version=?",
        params: [input.now, input.poolId, input.poolVersion],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE nodes SET version=version+1,updated_at_ms=? WHERE id=? AND version=?",
        params: [input.now, input.nodeId, input.nodeVersion],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) VALUES('ticket',?,?,'ticket.reserved',?,?,?)",
        params: [
          input.ticketId,
          input.transition.expectedVersion + 1,
          input.consumerId,
          input.now,
          JSON.stringify({ nodeId: input.nodeId }),
        ],
      },
    ];
    await write(statements);
  }
}
