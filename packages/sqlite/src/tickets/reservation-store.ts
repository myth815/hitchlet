import type { WorkspaceAdmission } from "@hitchlet/contracts/ticket-admission";
import { supportsContainerEntrypoint } from "@hitchlet/contracts/internal";
import { reserveProjectWorkspace } from "../project-workspace-store.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  projectTransport,
  projectTransportGuard,
  reserveManagedNetwork,
  SQLiteManagedNetworks,
} from "../managed-network-store.js";
import { consumerUsage } from "./consumer-usage.js";
import {
  readEnvironmentDisks,
  requiresEnvironmentBinding,
  toolDiskPlacementBlocker,
  type EnvironmentDisks,
  type EnvironmentPlacementBinding,
  type EnvironmentReservation,
} from "@hitchlet/scheduling";
import { wakeAttemptMs } from "@hitchlet/scheduling/queue";
import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { unboundedQueueDeadlineMs } from "./queue-deadline.js";
import { StorageError, type Storage } from "../index.js";
import { createHash, randomUUID } from "node:crypto";
import {
  loadMachineAdmission,
  evaluatedMachineAdmissionFence,
  type MachineAdmissionSnapshot,
} from "./machine-admission.js";
import {
  evaluateMachineAdmission,
  type MachineAdmissionContext,
} from "@hitchlet/capacity";
import type {
  AcquireReceipt,
  AdmissionCommitCommand,
  AdmissionCommitOutcome,
  AdmissionPersistence,
  ConsumerAdmissionFacts,
  DirectoryAdmissionFact,
  EnvironmentChoice,
  EnvironmentDirectorySelection,
  ImageAdmissionFacts,
  NetworkAdmission,
  NetworkAdmissionFacts,
  NetworkDenyAdmissionFacts,
  StorageAdmissionFacts,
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
import {
  leaseContractScopeFor,
  type LeaseContractScope,
} from "@hitchlet/tickets/contract";
import {
  AcquireDecisionSchema,
  type TicketDelegationIntent,
  type VmToolDisk,
} from "@hitchlet/contracts";
import { delegatedAuthorityUntilSql } from "./delegation-authority.js";
import type { AdmissionLimit } from "@hitchlet/contracts/application-errors";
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

import {
  activeTicketAvailable,
  frozenProfilesAvailable,
} from "./placement-conditions.js";
import { engineStorageConfigured } from "../inventory/engine-storage-sql.js";
const imageCacheAvailable =
  "NOT EXISTS(SELECT 1 FROM image_caches ev JOIN image_artifacts ea ON ea.id=ev.image_artifact_id JOIN image_artifacts target ON target.id=? AND target.content_digest=ea.content_digest WHERE ev.node_id=? AND ev.observed_state='evicting')";

/** Storage and Capacity supply their own guarded writes for the existing Ticket transactions. */
export interface EnvironmentReservationWrites {
  /** Pins the entire authorized selection before the queued Ticket can be observed. */
  pin(
    ticketId: string,
    consumerId: string,
    disks: EnvironmentDisks,
  ): readonly Statement[];
  /** Binds newly allocated versions and slots or rechecks saved residency and claims under the write lock. */
  reserve(
    reservation: PlacementReservation,
    disks: EnvironmentDisks | undefined,
    binding: EnvironmentPlacementBinding,
  ): readonly Statement[] | Promise<readonly Statement[]>;
}

function observedToolDiskBlocker(
  snapshot: MachineAdmissionSnapshot,
  nodeId: string,
  disk: VmToolDisk | undefined,
): string | null {
  if (!disk) return null;
  const node = snapshot.data.nodes.find((candidate) => candidate.id === nodeId);
  return toolDiskPlacementBlocker(
    disk,
    node?.config.executionMode === "hyperv"
      ? node.capabilities.toolDiskCache
      : undefined,
  );
}

interface ReservationWrite {
  readonly managed: boolean;
  readonly projectTransport: PlacementCandidateFacts["projectTransport"];
  readonly toolDisk: VmToolDisk | undefined;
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
    readonly maxActiveTickets: number | null;
    readonly cpuMillis: number;
    readonly memoryMiB: number;
    readonly scratchMiB: number;
  };
  readonly now: number;
  readonly deadline: number | null;
  readonly environment?: EnvironmentPlacementBinding;
  readonly environmentStatements: readonly Statement[];
}

/** Frozen application values used by the SQLite issue transaction. */
interface QueuedTicketWrite {
  readonly issued: IssuedTicket;
  readonly consumerId: string;
  readonly receiptOwnerId: string;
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
  readonly maxQueued: number | null;
  readonly storageRows: readonly {
    profileId: string;
    revisionId: string;
    path: string;
    mount: string;
    mode: string;
  }[];
  readonly storageGrantIds: readonly string[];
  readonly managedNetwork?: NetworkAdmission;
  readonly workspace?: WorkspaceAdmission;
  readonly environmentStatements: readonly Statement[];
  readonly key: string;
}

/** Foundation ledger writes paired with the respective physical transaction. */
interface ReservationContractWriter {
  issue(
    scope: LeaseContractScope,
    consumerId: string,
    statements: readonly Statement[],
    canDelegate?: boolean,
  ): Promise<void>;
  issueChild(
    scope: LeaseContractScope,
    consumerId: string,
    grant: TicketDelegationIntent,
    statements: readonly Statement[],
    canDelegate: boolean,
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
    private readonly environments?: EnvironmentReservationWrites,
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
    const { consumerId, receiptOwnerId, key, requestHash, issued } = command;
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
    if (
      requiresEnvironmentBinding(contract, command.frozenSelection) &&
      !this.environments
    )
      throw new ApplicationError("environment_unsupported");
    const disks =
      command.frozenSelection.environmentDisks === undefined
        ? undefined
        : readEnvironmentDisks(command.frozenSelection.environmentDisks);
    const environmentStatements = disks
      ? this.environments?.pin(ticketId, consumerId, disks)
      : [];
    if (
      disks &&
      (!environmentStatements?.length ||
        disks.system.imageVersionId !== versionId)
    )
      throw new ApplicationError("environment_unsupported");
    const queued: QueuedTicketWrite = {
      issued,
      consumerId,
      receiptOwnerId,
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
      queueDeadline: command.queueDeadlineMs ?? unboundedQueueDeadlineMs,
      quotaJson: JSON.stringify(quotaSnapshot),
      consumerVersion,
      maxQueued,
      storageRows: storageGrants,
      storageGrantIds: storageGrants.map((selection) => selection.grantId),
      ...(prepared.managedNetwork
        ? { managedNetwork: prepared.managedNetwork }
        : {}),
      ...(prepared.workspace ? { workspace: prepared.workspace } : {}),
      environmentStatements: environmentStatements ?? [],
      key,
    };
    const scope: LeaseContractScope = leaseContractScopeFor(
      ticketId,
      contract,
      prepared.networkRevisionId,
    );
    const delegation: TicketDelegationIntent | undefined = command.delegation;
    const issue: (statements: readonly Statement[]) => Promise<void> =
      delegation === undefined
        ? (statements: readonly Statement[]): Promise<void> =>
            this.contracts.issue(
              scope,
              consumerId,
              statements,
              command.delegable === true,
            )
        : (statements: readonly Statement[]): Promise<void> =>
            this.contracts.issueChild(
              scope,
              consumerId,
              delegation,
              statements,
              command.delegable === true,
            );
    try {
      await this.createQueuedTicket(queued, issue);
      return { kind: "created", ticketId };
    } catch (error: unknown) {
      if (
        error instanceof StorageError &&
        error.code === "STORAGE_WORKER_FAILED"
      )
        throw error;
      const won = await this.idempotency(receiptOwnerId, key);
      if (won) return { kind: "receipt", receipt: projectReceipt(won) };
      let consumerActive: boolean | undefined;
      if (
        error instanceof StorageError &&
        error.code === "STORAGE_CAS_FAILED"
      ) {
        const currentConsumer: Row | undefined =
          await this.readConsumer(consumerId);
        consumerActive = currentConsumer?.status === "active";
        // The original transaction may have lost a race with the last return.
        // Only classify after checking the winning idempotency receipt above.
        const plan = prepared.managedNetwork;
        if (consumerActive && plan && !plan.create) {
          const network = await new SQLiteManagedNetworks(this.storage).get(
            plan.networkId,
            consumerId,
          );
          if (!network || network.state !== "open")
            throw new ApplicationError("not_found");
        }
      }
      const currentQueue: Row | undefined =
        consumerActive === false || maxQueued === null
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
      "SELECT request_hash,ticket_id,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.acquire' AND idempotency_key=?",
      [consumerId, key],
    );
  }
  public async rejectApplication(
    consumerId: string,
    key: string,
    hash: string,
    code: string,
    now: number,
    admissionLimit?: AdmissionLimit,
    executionReason?: string,
  ): Promise<AcquireReceipt> {
    AcquireDecisionSchema.parse({
      outcome: "rejected",
      requestHash: hash,
      code,
      ...(admissionLimit === undefined ? {} : { admissionLimit }),
      ...(executionReason === undefined ? {} : { executionReason }),
    });
    // The same PK is inserted by createQueuedTicket inside its Ticket transaction.
    // A rejection that wins here prevents an in-flight same-key Ticket commit.
    await this.storage.run(
      "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,response_status,safe_response_json,created_at_ms,retain_until_ms) VALUES(?,'tickets.acquire',?,?,NULL,?,?,?) ON CONFLICT(consumer_id,route_scope,idempotency_key) DO NOTHING",
      [
        consumerId,
        key,
        hash,
        JSON.stringify({
          operationOutcome: "rejected",
          code,
          ...(admissionLimit === undefined ? {} : { admissionLimit }),
          ...(executionReason === undefined ? {} : { executionReason }),
        }),
        now,
        now + 180 * 86400000,
      ],
    );
    const result = await this.idempotency(consumerId, key);
    if (!result) throw new Error("Acquire rejection receipt unavailable");
    return projectReceipt(result);
  }

  public async withdrawAcquire(
    consumerId: string,
    key: string,
    requestHash: string,
    now: number,
  ): Promise<AcquireReceipt> {
    // The same PK as acceptance: whichever write commits first decides the original key.
    await this.storage.run(
      "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,response_status,safe_response_json,created_at_ms,retain_until_ms) VALUES(?,'tickets.acquire',?,?,200,?,?,?) ON CONFLICT(consumer_id,route_scope,idempotency_key) DO NOTHING",
      [
        consumerId,
        key,
        requestHash,
        JSON.stringify({
          operationOutcome: "closed",
          reason: "withdrawn",
          ticketId: null,
          closedAtMs: now,
        }),
        now,
        Number.MAX_SAFE_INTEGER,
      ],
    );
    const result = await this.idempotency(consumerId, key);
    if (!result) throw new Error("Acquire withdrawal receipt unavailable");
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

  public async environmentChoices(
    scope: EnvironmentDirectorySelection,
  ): Promise<readonly EnvironmentChoice[]> {
    if (scope.imageIds?.length === 0 || scope.nodeIds?.length === 0) return [];
    const where = [
      scope.environment.mode === "image" ? "v.id=?" : "a.guest_os=?",
      ...(scope.imageIds
        ? [`i.id IN (${scope.imageIds.map(() => "?").join(",")})`]
        : []),
      ...(scope.nodeIds
        ? [`n.id IN (${scope.nodeIds.map(() => "?").join(",")})`]
        : []),
    ].join(" AND ");
    const rows = await this.storage.all<Row>(
      `SELECT v.id AS version_id, a.environment_kind, a.guest_os,
         a.minimum_cpu_millis,a.minimum_memory_mib,a.minimum_scratch_mib,a.access_recipe_json,a.requirements_json,
         MAX(EXISTS(SELECT 1 FROM image_caches c WHERE c.node_id=n.id
           AND c.image_artifact_id=a.id AND c.desired_state='present' AND c.observed_state='ready'
           AND c.digest_verified_at_ms IS NOT NULL)) AS cached
       FROM image_artifacts a JOIN image_versions v ON v.id=a.image_version_id
       JOIN images i ON i.id=v.image_id
       JOIN nodes n ON n.backend_kind=a.backend_kind
       JOIN machines m ON m.id=n.machine_id AND m.architecture=a.architecture
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
       WHERE v.status='published' AND i.status='active' AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?)
         AND n.admission IN ('enabled','draining') AND m.admission IN ('enabled','draining') AND m.source='local'
         AND COALESCE(json_extract(a.requirements_json,'$.bootstrap.mechanism'),'')<>'hyperv-platform-ubuntu-v1'
         AND ${engineStorageConfigured("n", "ri")} AND ${where}
       GROUP BY a.id ORDER BY cached DESC,v.created_at_ms DESC,a.id`,
      [
        scope.consumerId,
        scope.environment.mode === "image"
          ? scope.environment.versionId
          : scope.environment.os,
        ...(scope.imageIds ?? []),
        ...(scope.nodeIds ?? []),
      ],
    );
    return rows.flatMap((row): EnvironmentChoice[] => {
      const kind = row.environment_kind;
      const os = row.guest_os;
      const recipe = readObject(
        parseJson(row.access_recipe_json, "image access recipe"),
      );
      if (
        (kind !== "container" && kind !== "vm") ||
        (os !== "linux" && os !== "windows" && os !== "macos")
      )
        return [];
      const protocols = Array.isArray(recipe.accessProtocols)
        ? recipe.accessProtocols
        : [];
      const access =
        recipe.protocol ??
        protocols.find(
          (entry) =>
            entry === "ssh" ||
            entry === "rdp" ||
            entry === "vnc" ||
            entry === "none",
        ) ??
        (supportsContainerEntrypoint(
          parseJson(row.requirements_json, "image requirements"),
          recipe,
        )
          ? "none"
          : "ssh");
      return [
        {
          versionId: String(row.version_id),
          kind,
          os,
          minimum: {
            cpuMillis: Number(row.minimum_cpu_millis),
            memoryMiB: Number(row.minimum_memory_mib),
            scratchMiB: Number(row.minimum_scratch_mib),
          },
          access:
            access === "rdp" || access === "vnc" || access === "none"
              ? access
              : "ssh",
          cached: Number(row.cached) === 1,
        },
      ];
    });
  }

  public async defaultNetworkProfile(
    authorizedIds?: readonly string[],
  ): Promise<string | undefined> {
    if (authorizedIds?.length === 0) return undefined;
    const row = await this.storage.get<Row>(
      `SELECT p.id FROM network_profiles p JOIN network_profile_revisions r ON r.id=p.current_revision_id
       WHERE p.status='active'
       ${authorizedIds ? `AND p.id IN (${authorizedIds.map(() => "?").join(",")})` : ""}
       AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations revoked WHERE revoked.network_profile_revision_id=r.id)
       ORDER BY p.created_at_ms,p.id LIMIT 1`,
      authorizedIds ?? [],
    );
    return typeof row?.id === "string" ? row.id : undefined;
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
    platform?: Pick<EnvironmentChoice, "kind" | "os">,
  ): Promise<readonly DirectoryAdmissionFact[]> {
    const rows: Row[] = await this.storage.all<Row>(
      `SELECT n.id,n.machine_id,n.backend_kind,m.site_id,a.architecture,m.architecture AS node_architecture,ri.engine_storage_json,
       json_type(a.requirements_json,'$.containerGroup')='object' AS container_group FROM nodes n JOIN runtime_identities ri ON ri.id=n.runtime_identity_id JOIN machines m ON m.id=n.machine_id JOIN image_artifacts a ON a.image_version_id=? AND a.backend_kind=n.backend_kind AND COALESCE(json_extract(a.requirements_json,'$.bootstrap.mechanism'),'')<>'hyperv-platform-ubuntu-v1' WHERE n.admission IN ('enabled','draining') AND m.admission IN ('enabled','draining') AND m.source='local' AND ${engineStorageConfigured("n", "ri")} ${nodeIds ? `AND n.id IN (${nodeIds.map(() => "?").join(",")})` : ""}
      ${platform ? "AND a.environment_kind=? AND a.guest_os=?" : ""}`,
      [
        versionId,
        ...(nodeIds ?? []),
        ...(platform ? [platform.kind, platform.os] : []),
      ],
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
  async refreshSimulatorFixtureObservation(
    installationId: string,
    now: number,
  ): Promise<void> {
    const observedAt = new Date(now).toISOString();
    const expiresAt = new Date(now + 3600000).toISOString();
    await this.storage.run(
      `UPDATE nodes SET observed_at_ms=?,capabilities_json=json_set(capabilities_json,'$.observedAt',?,'$.expiresAt',?),version=version+1,updated_at_ms=?
      WHERE id IN (
        SELECT n.id FROM nodes n
        JOIN machines m ON m.id=n.machine_id
        JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id
        JOIN provider_connection_revisions pcr ON pcr.id=pc.current_revision_id AND pcr.verified_runtime_identity_id=n.runtime_identity_id
        JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
        WHERE m.source='local' AND n.backend_kind='docker' AND n.observed_health='healthy'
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
        sql: "INSERT INTO tickets(id,consumer_id,phase,image_version_id,network_profile_revision_id,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,client_ref,version,created_at_ms,updated_at_ms,queue_deadline_ms,scheduling_reason_json) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT count(*) FROM tickets WHERE consumer_id=? AND phase=?) < ?, 1) AND EXISTS(SELECT 1 FROM consumers c WHERE c.id=? AND c.version=? AND c.status='active' AND c.quota_json=?) AND EXISTS(SELECT 1 FROM image_versions v JOIN images i ON i.id=v.image_id WHERE v.id=? AND v.status='published' AND i.status='active' AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?)) AND EXISTS(SELECT 1 FROM network_profiles p WHERE p.id=? AND p.current_revision_id=? AND p.status='active') AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=?) AND ?=(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AND NOT EXISTS(SELECT 1 FROM json_each(?, '$.engineStorage') s WHERE NOT EXISTS(SELECT 1 FROM nodes n JOIN runtime_identities ri ON ri.id=n.runtime_identity_id WHERE n.id=s.key AND json_extract(ri.engine_storage_json,'$.revisionId')=json_extract(s.value,'$.revisionId')))",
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
          input.frozenJson,
        ],
        expectChanges: 1,
      },
      ...(input.managedNetwork
        ? reserveManagedNetwork(ticketId, input.managedNetwork, input.now)
        : []),
      ...(input.workspace
        ? [reserveProjectWorkspace(ticketId, input.workspace)]
        : []),
      ...input.environmentStatements,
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
          input.receiptOwnerId,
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
         AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807)>?
       ORDER BY coalesce((SELECT max(e.rowid) FROM events e
                          JOIN tickets r ON r.id=e.aggregate_id
                          WHERE r.consumer_id=t.consumer_id
                            AND e.aggregate_type='ticket' AND e.event_type='ticket.reserved'),0),
                t.created_at_ms,t.id`,
      [now, now],
    );
    return rows.map(projectQueuedPlacement);
  }

  public async schedulingCandidates(
    query: PlacementSearch,
  ): Promise<readonly PlacementCandidateFacts[]> {
    const candidates: Row[] = await this.storage.all<Row>(
      `SELECT n.id AS node_id,n.version AS node_version,n.machine_id,n.runtime_identity_id,n.backend_kind,n.pool_id,n.capabilities_json,n.config_json,n.observed_at_ms,m.version AS machine_version,m.site_id,m.labels_json AS machine_labels,m.admission AS machine_admission,m.power_lifecycle,m.power_stop_reason,m.energy_settings_json,
      CASE WHEN json_extract(m.energy_settings_json,'$.wol.mode')='auto' THEN (SELECT json_extract(e.snapshot_json,'$.wolInterfaces')
      FROM host_enrollments e WHERE e.machine_id=m.id AND e.device_credential_hash IS NOT NULL) END AS wol_interfaces,
      EXISTS(WITH RECURSIVE ancestors(id) AS (
        SELECT n.pool_id UNION SELECT parent.pool_id FROM ancestors a JOIN capacity_pools child ON child.id=a.id
        JOIN allocations backing ON backing.id=child.parent_allocation_id JOIN nodes parent ON parent.id=backing.node_id
      ) SELECT 1 FROM ancestors a JOIN capacity_pools pool ON pool.id=a.id JOIN machines host ON host.id=pool.machine_id WHERE json_extract(host.energy_settings_json,'$.preference')='standby') AS standby,
      p.version AS pool_version,p.parent_allocation_id,p.total_cpu_millis,p.total_memory_mib,p.total_scratch_mib,p.system_cpu_millis,p.system_memory_mib,p.system_scratch_mib,a.id AS artifact_id,a.architecture,a.guest_os,a.environment_kind,a.requirements_json,a.minimum_cpu_millis,a.minimum_memory_mib,a.minimum_scratch_mib,a.access_recipe_json,pcr.id AS connection_revision_id,
      EXISTS(SELECT 1 FROM image_caches cache WHERE cache.node_id=n.id
        AND cache.image_artifact_id=a.id AND cache.desired_state='present'
        AND cache.observed_state='ready' AND cache.digest_verified_at_ms IS NOT NULL) AS image_cached
      FROM nodes n JOIN machines m ON m.id=n.machine_id LEFT JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1 AND pc.runtime_identity_id=n.runtime_identity_id LEFT JOIN provider_connection_revisions pcr ON pcr.id=pc.current_revision_id AND pcr.verified_runtime_identity_id=n.runtime_identity_id JOIN capacity_pools p ON p.id=n.pool_id LEFT JOIN image_artifacts a ON a.image_version_id=? AND a.backend_kind=n.backend_kind AND COALESCE(json_extract(a.requirements_json,'$.bootstrap.mechanism'),'')<>'hyperv-platform-ubuntu-v1' AND a.environment_kind=? AND (? IS NULL OR a.guest_os=?)
      ${query.projectId && query.kind === "container" ? "AND a.architecture=m.architecture" : ""}
      AND a.architecture IN (${query.architectures.map(() => "?").join(",")}) WHERE m.source='local' AND n.backend_kind IN (${query.providers.map(() => "?").join(",")}) AND m.site_id IN (${query.siteIds.map(() => "?").join(",")}) AND n.id IN (${query.nodeIds.map(() => "?").join(",")}) AND m.id IN (${query.machineIds.map(() => "?").join(",")})
      AND (?<>'vm' OR NOT EXISTS(SELECT 1 FROM pools_with_vm_ancestor guest WHERE guest.id=p.id))
      ORDER BY image_cached DESC,n.id,a.architecture`,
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
        query.kind,
      ],
    );
    const transport = query.projectId
      ? await projectTransport(this.storage, query.projectId)
      : undefined;
    return candidates.map((row) => ({
      ...projectCandidate(row),
      ...(transport && { projectTransport: transport }),
    }));
  }

  public forSchedulingPass(now: number): PlacementDirectory {
    const machines = new Map<string, Promise<MachineAdmissionContext>>();
    const selections = new Map<
      string,
      Promise<readonly PlacementCandidateFacts[]>
    >();
    return {
      schedulingCandidates: (query) => {
        const key = stable(query);
        let candidates = selections.get(key);
        if (candidates === undefined) {
          candidates = this.schedulingCandidates(query);
          selections.set(key, candidates);
        }
        return candidates;
      },
      machineAdmission: (candidate, at, requested) => {
        if (at !== now) return this.machineAdmission(candidate, at, requested);
        let context = machines.get(candidate.machineId);
        if (context === undefined) {
          context = loadMachineAdmission(
            this.storage,
            candidate.machineId,
            now,
          ).then((snapshot) => snapshot.context);
          machines.set(candidate.machineId, context);
        }
        return context.then((facts) =>
          evaluateMachineAdmission(facts, at, candidate.nodeId, requested),
        );
      },
    };
  }

  public async machineAdmission(
    candidate: Pick<PlacementCandidateFacts, "machineId" | "nodeId">,
    now: number,
    requested: ReservationWrite["requested"],
    toolDisk?: VmToolDisk,
  ): Promise<PlacementAdmission> {
    const snapshot = await loadMachineAdmission(
      this.storage,
      candidate.machineId,
      now,
    );
    const admission = evaluateMachineAdmission(
      snapshot.context,
      now,
      candidate.nodeId,
      requested,
    );
    const blocker = observedToolDiskBlocker(
      snapshot,
      candidate.nodeId,
      toolDisk,
    );
    return blocker
      ? { reasonCodes: [...admission.reasonCodes, blocker] }
      : admission;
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
        maxActiveTickets:
          quota.maxActiveTickets === null
            ? null
            : validateQuotaInteger(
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
  public async reservationBlockers(
    input: PlacementReservationCheck,
  ): Promise<string[]> {
    const row = await this.storage.get<Row>(
      `SELECT NOT ${activeTicketAvailable()} AS consumer_active_quota_exceeded,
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

  public async requestWake(
    ticket: QueuedTicketPlacement,
    candidate: PlacementCandidateFacts,
    check: PlacementReservationCheck,
    quota: PlacementQuota,
    now: number,
  ): Promise<boolean> {
    const id = randomUUID();
    const intent = JSON.stringify({
      action: "wake",
      origin: "demand",
      ticketId: ticket.ticketId,
      nodeId: candidate.nodeId,
    });
    const eligible = `FROM machines m JOIN nodes n ON n.machine_id=m.id JOIN tickets t ON t.id=?
      JOIN consumers c ON c.id=t.consumer_id JOIN system_maintenance s ON s.singleton=1
      WHERE m.id=? AND m.version=? AND n.id=? AND n.version=? AND t.version=? AND t.phase='queued'
      AND t.queue_deadline_ms>max(?,${sqliteCurrentTimeMs}) AND c.version=? AND c.quota_json=? AND c.status='active'
      AND m.admission='enabled' AND n.admission='enabled' AND m.power_review_id IS NULL AND m.power_stop_reason='energy'
      AND m.power_lifecycle IN ('off_expected','off_confirmed','waking')
      AND s.paused=0 AND s.disk_state='healthy' AND s.recovery_json IS NULL
      AND NOT EXISTS(SELECT 1 FROM holds WHERE machine_id=m.id AND kind IN ('maintenance','recovery') AND released_at_ms IS NULL AND (expires_at_ms IS NULL OR expires_at_ms>?))
      AND NOT EXISTS(SELECT 1 FROM host_retirements WHERE machine_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM operations failed WHERE failed.machine_id=m.id AND failed.kind='environment.power'
        AND failed.state='failed' AND json_extract(failed.intent_json,'$.action')='wake'
        AND (json_extract(failed.intent_json,'$.ticketId')=t.id OR EXISTS(SELECT 1 FROM json_each(failed.result_json,'$.waiting') WHERE value=t.id)))
      AND ${activeTicketAvailable()} AND ${consumerUsage("cpu_millis")}+?<=? AND ${consumerUsage("memory_mib")}+?<=? AND ${consumerUsage("scratch_mib")}+?<=?`;
    const params = [
      ticket.ticketId,
      candidate.machineId,
      candidate.machineVersion,
      candidate.nodeId,
      candidate.nodeVersion,
      ticket.version,
      now,
      quota.version,
      quota.fence,
      now,
      check.consumerId,
      check.consumerLimits.maxActiveTickets,
      check.consumerId,
      check.requested.cpuMillis,
      check.consumerLimits.cpuMillis,
      check.consumerId,
      check.requested.memoryMiB,
      check.consumerLimits.memoryMiB,
      check.consumerId,
      check.requested.scratchMiB,
      check.consumerLimits.scratchMiB,
    ];
    if (this.storage.writeFailure?.()) return false;
    // The unique target index coalesces simultaneous waiters. Joining cannot extend the action deadline.
    const row = await this.storage.get<{ id: string }>(
      `INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
      SELECT ?,m.id,m.machine_epoch,(SELECT controller_epoch FROM installations WHERE singleton=1),'environment.power','wake',?,'planned',?,?,json_object('waiting',json_array(t.id),'targets',json_object(t.id,n.id)),?,min(t.queue_deadline_ms,?+${wakeAttemptMs}),?,? ${eligible}
      ON CONFLICT(machine_id) WHERE kind='environment.power' AND state IN ('planned','running','unknown')
      DO UPDATE SET result_json=json_set(CASE WHEN EXISTS(SELECT 1 FROM json_each(operations.result_json,'$.waiting') WHERE value=?) THEN operations.result_json
      ELSE json_insert(operations.result_json,'$.waiting[#]',?) END,'$.targets.'||?,?) WHERE operations.step_key='wake' AND json_extract(operations.intent_json,'$.origin')='demand' AND operations.deadline_ms>?
      RETURNING id`,
      [
        id,
        "wake:" + id,
        createHash("sha256").update(intent).digest("hex"),
        intent,
        now,
        now,
        now,
        now,
        ...params,
        ticket.ticketId,
        ticket.ticketId,
        ticket.ticketId,
        candidate.nodeId,
        now,
      ],
    );
    return Boolean(row);
  }

  public async reservePlacement(
    reservation: EnvironmentReservation,
  ): Promise<PlacementReservationOutcome> {
    const { check, ticket, transition, candidate, quota, now, environment } =
      reservation;
    const disks =
      ticket.frozenSelection.environmentDisks === undefined
        ? undefined
        : readEnvironmentDisks(ticket.frozenSelection.environmentDisks);
    const needsBinding = requiresEnvironmentBinding(
      ticket.contract,
      ticket.frozenSelection,
    );
    if (
      (needsBinding || environment) &&
      !validEnvironmentBinding(reservation, disks)
    )
      return { kind: "changed", reasons: ["environment_placement_unverified"] };
    const environmentStatements = environment
      ? await this.environments?.reserve(reservation, disks, environment)
      : [];
    if (environment && !environmentStatements?.length)
      return { kind: "changed", reasons: ["environment_placement_unverified"] };
    const write: ReservationWrite = {
      ...check,
      managed: ticket.contract.managedNetwork !== undefined,
      projectTransport: candidate.projectTransport,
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
      toolDisk: ticket.contract.resources.toolDisk,
      ...(environment ? { environment } : {}),
      environmentStatements: environmentStatements ?? [],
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
      return await this.reserve(write, begin);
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
        write.toolDisk,
      );
      const blockers: string[] = await this.reservationBlockers(check);
      if (environment && !blockers.length && !admission.reasonCodes.length)
        blockers.push("environment_reservation_changed");
      return {
        kind: "changed",
        reasons: [...admission.reasonCodes, ...blockers],
      };
    }
  }

  private async reserve(
    input: ReservationWrite,
    write: (statements: readonly Statement[]) => Promise<void>,
  ): Promise<PlacementReservationOutcome> {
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
    const snapshot = await loadMachineAdmission(
      this.storage,
      input.machineId,
      input.now,
    );
    const blocker = observedToolDiskBlocker(
      snapshot,
      input.nodeId,
      input.toolDisk,
    );
    if (blocker) return { kind: "changed", reasons: [blocker] };
    const admissionFence = evaluatedMachineAdmissionFence(
      snapshot,
      input.nodeId,
      input.requested,
      input.now,
    );
    const statements: readonly Statement[] = [
      admissionFence,
      ...(input.managed
        ? projectTransportGuard(
            input.ticketId,
            input.nodeId,
            input.projectTransport,
          )
        : []),
      {
        kind: "run",
        // This allocation CAS runs inside the same IMMEDIATE transaction as Foundation and all reservation writes.
        sql:
          `WITH reservation_clock(now_ms) AS MATERIALIZED (SELECT max(?,${sqliteCurrentTimeMs}))
           INSERT INTO allocations(id,purpose,ticket_id,machine_id,node_id,runtime_identity_id,resolved_provision_contract_id,image_artifact_id,generation,control_version,desired_state,observed_state,cleanup_status,resource_contract_json,ownership_json,version,created_at_ms,updated_at_ms)
           SELECT ?, 'tenant', ?, ?, ?, ?, NULL, ?, ?,1,'present','unknown','pending',?,'{}',1,?,?
           WHERE EXISTS(SELECT 1 FROM tickets t CROSS JOIN reservation_clock c
             WHERE t.id=? AND t.phase=? AND t.version=? AND t.queue_deadline_ms>c.now_ms
             AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807)>c.now_ms AND json_extract(t.request_json,'$.locality')='local_only' AND EXISTS(SELECT 1 FROM consumers c WHERE c.id=t.consumer_id AND c.version=? AND c.quota_json=?) AND ` +
          frozenProfilesAvailable +
          ") AND EXISTS(SELECT 1 FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN capacity_pools p ON p.id=n.pool_id WHERE n.id=? AND n.version=? AND m.id=? AND m.version=? AND m.source='local' AND m.admission='enabled' AND n.admission='enabled' AND p.version=? AND p.id=? AND " +
          capCheck +
          `) AND ${activeTicketAvailable()} AND ${consumerUsage("cpu_millis")} + ? <= ? AND ${consumerUsage("memory_mib")} + ? <= ? AND ${consumerUsage("scratch_mib")} + ? <= ? AND ${imageCacheAvailable}`,
        params: [
          input.now,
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
            ...(input.environment
              ? {
                  environment:
                    input.environment.kind === "execution"
                      ? {
                          kind: "execution",
                          checkpointId: input.environment.checkpointId,
                          nativeId: input.environment.nativeId,
                          runtimeIdentityId:
                            input.environment.runtimeIdentityId,
                        }
                      : { kind: "disk" },
                }
              : {}),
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
      ...input.environmentStatements,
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
    return { kind: "reserved" };
  }
}

/** Checks that the candidate can only bind the execution identity in the frozen selection. */
function validEnvironmentBinding(
  reservation: EnvironmentReservation,
  disks: EnvironmentDisks | undefined,
): boolean {
  const { candidate, environment, ticket } = reservation;
  if (!environment?.fence.trim()) return false;
  if (disks && disks.system.imageVersionId !== ticket.imageVersionId)
    return false;
  if (environment.kind === "disk") return disks?.restoreExecution !== "require";
  return (
    disks?.restoreExecution !== "off" &&
    disks?.execution?.checkpointId === environment.checkpointId &&
    disks?.execution?.nativeId === environment.nativeId &&
    disks.execution.runtimeIdentityId === environment.runtimeIdentityId &&
    candidate.runtimeIdentityId === environment.runtimeIdentityId
  );
}
