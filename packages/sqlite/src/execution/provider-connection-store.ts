import { debitRecoveredHostCapacity } from "./recovered-host-capacity.js";
import {
  adoptVmDeviceStatements,
  availableVmAdoptionDevice,
  availableVmAdoptionTarget,
  vmAdoptionWitnessesSql,
  vmDeviceAdoptionCandidateSql,
  vmWitnessesStillCurrent,
} from "./vm-device-adoption.js";
import { vmRecoveryTargetSql, vmRecoveryWitnessesSql } from "./recovered-vm.js";
import {
  ProviderConnectionViewSchema,
  type DirectDockerEvidence,
  type SshEngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import type {
  ProviderConnectionStore,
  ProviderConnectionView,
  ProviderDiscoveryOperation,
  ProviderDiscoveryStart,
  ProviderDiscoveryTarget,
  VmDeviceAdoption,
  VmDeviceBindings,
} from "@hitchlet/inventory";
import type {
  DockerConnectionActivations,
  DockerConnectionRevision,
} from "@hitchlet/runtime-client";
import { SQLiteInstallationStore } from "../index.js";
import { randomUUID } from "node:crypto";
import type { Storage } from "../index.js";
import { StorageError } from "../index.js";
import type {
  HyperVRuntimeFacts,
  TartRuntimeFacts,
} from "@hitchlet/contracts/internal";
import {
  hash,
  integer,
  nullableString,
  parseJson,
  projectEvidence,
  projectTartEvidence,
  projectHyperVEvidence,
  type Row,
} from "../admin-row-values.js";

const retiredVmEngine = `EXISTS(SELECT 1 FROM operations retired
  WHERE retired.dedup_key='engine-retirement:'||n.id AND retired.state='succeeded')`;

const vmDeviceTargetSql = `
  FROM provider_connections c
  JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
    AND r.verified_runtime_identity_id=c.runtime_identity_id
  JOIN runtime_identities ri ON ri.id=c.runtime_identity_id
  JOIN installations i ON i.singleton=1
  JOIN machines m ON m.id=?
  LEFT JOIN host_enrollments e ON e.machine_id=m.id
  LEFT JOIN nodes n ON n.provider_connection_id=c.id AND n.machine_id=m.id
    AND n.runtime_identity_id=c.runtime_identity_id
  WHERE (c.enabled=1 OR ${retiredVmEngine})
    AND ((c.backend_kind='tart' AND m.host_os='macos') OR (c.backend_kind='hyperv' AND m.host_os='windows'))
    AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=m.id)
    AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.provider_connection_id=c.id AND n.machine_id<>m.id)
`;

type VmDeviceConnectionView = Awaited<
  ReturnType<VmDeviceBindings["listVmDeviceConnections"]>
>[number];
type VmRecoveryConnectionView = Awaited<
  ReturnType<VmDeviceBindings["vmRecoveryConnections"]>
>[number];
type VmAdoptionDeviceView = Awaited<
  ReturnType<VmDeviceBindings["listVmAdoptionDevices"]>
>[number];
type VmDeviceCandidateView = NonNullable<
  Awaited<ReturnType<VmDeviceBindings["vmDeviceCandidate"]>>
>;
type VmDeviceAdoptionCandidateView = NonNullable<
  Awaited<ReturnType<VmDeviceBindings["vmDeviceAdoptionCandidate"]>>
>;
type VmRecoveryCandidateView = NonNullable<
  Awaited<ReturnType<VmDeviceBindings["vmRecoveryCandidate"]>>
>;
type VmDeviceRevisionView = NonNullable<
  Awaited<ReturnType<VmDeviceBindings["vmDeviceRevision"]>>
>;
type VmBindingWitnessView = Awaited<
  ReturnType<VmDeviceBindings["vmBindingWitnesses"]>
>[number];

export class SQLiteProviderConnectionStore
  implements
    ProviderConnectionStore,
    DockerConnectionActivations,
    VmDeviceBindings
{
  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
  ) {}
  async listConnections(): Promise<readonly ProviderConnectionView[]> {
    // The M0 seed is a synthetic execution binding, not Docker identity evidence.
    // Exclude only that exact marker; malformed real connections still fail the strict public schema.
    const rows = await this.db.all<Row>(
      "SELECT c.id,c.backend_kind,c.runtime_identity_id,c.current_revision_id,c.enabled,c.version,r.revision,r.endpoint_ref,r.provider_endpoint_id,r.verified_at_ms,r.evidence_json FROM provider_connections c LEFT JOIN provider_connection_revisions r ON r.id=c.current_revision_id WHERE NOT COALESCE(r.endpoint_ref='simulator://local' AND r.provider_endpoint_id='simulator' AND json_extract(r.evidence_json,'$.executionMode')='simulator',0) AND (c.backend_kind<>'docker' OR json_extract(r.config_json,'$.transport') IN ('ssh','device')) ORDER BY c.created_at_ms",
    );
    return rows.map((r) =>
      ProviderConnectionViewSchema.parse({
        id: String(r.id),
        backendKind: String(r.backend_kind),
        runtimeIdentityId: String(r.runtime_identity_id),
        currentRevisionId: nullableString(r.current_revision_id),
        enabled: Number(r.enabled) === 1,
        version: integer(r.version),
        revision: r.revision === null ? null : integer(r.revision),
        endpointUrl: nullableString(r.endpoint_ref),
        environmentId: nullableString(r.provider_endpoint_id),
        verifiedAtMs:
          r.verified_at_ms === null ? null : integer(r.verified_at_ms),
        evidence:
          r.evidence_json === null
            ? null
            : String(r.backend_kind) === "tart"
              ? projectTartEvidence(String(r.evidence_json))
              : String(r.backend_kind) === "hyperv"
                ? projectHyperVEvidence(String(r.evidence_json))
                : projectEvidence(String(r.evidence_json)),
      }),
    );
  }
  private discoveryRow(operationId: string) {
    return this.db.get<Row>(
      "SELECT id,state,intent_json,result_json,created_at_ms,updated_at_ms FROM operations WHERE id=? AND kind='provider.discover' AND json_extract(intent_json,'$.type') IN ('tart.discovery','hyperv.discovery')",
      [operationId],
    );
  }

  async findDiscovery(
    operationId: string,
  ): Promise<ProviderDiscoveryOperation | undefined> {
    const row = await this.discoveryRow(operationId);
    if (!row) return undefined;
    return {
      operationId: String(row.id),
      state: discoveryState(row.state),
      intent: JSON.parse(String(row.intent_json)) as unknown,
      result:
        row.result_json === null
          ? null
          : (JSON.parse(String(row.result_json)) as unknown),
      createdAtMs: integer(row.created_at_ms),
      updatedAtMs: integer(row.updated_at_ms),
    };
  }

  async beginDiscovery(
    operationId: string,
    target: ProviderDiscoveryTarget,
    backend: "tart" | "hyperv",
  ): Promise<ProviderDiscoveryStart> {
    const installation = await new SQLiteInstallationStore(this.db).read();
    if (!installation) throw new Error("Installation is not initialized");
    const existing = await this.discoveryRow(operationId);
    const saved = existing?.intent_json
      ? parseJson(String(existing.intent_json))
      : undefined;
    const connectionId =
        typeof saved?.connectionId === "string"
          ? saved.connectionId
          : randomUUID(),
      revisionId =
        typeof saved?.revisionId === "string" ? saved.revisionId : randomUUID(),
      intent = {
        type: `${backend}.discovery`,
        runtimeIdentityId: target.runtimeIdentityId,
        runtimeProfile: target.runtimeProfile,
        connectionId,
        revisionId,
      },
      time = this.now();
    await this.db.run(
      "INSERT INTO operations(id,installation_id,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,'provider.discover',?,?,'planned',?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
      [
        operationId,
        String(installation.installationId),
        Number(installation.controllerEpoch),
        operationId,
        `provider.discover:${operationId}`,
        hash(JSON.stringify(intent)),
        JSON.stringify(intent),
        time,
        time + 120_000,
        time,
        time,
      ],
    );
    const op = await this.discoveryRow(operationId);
    if (!op || typeof op.intent_json !== "string")
      throw new RangeError("Tart discovery operation not found");
    const persisted = parseJson(String(op.intent_json));
    if (
      persisted.type !== `${backend}.discovery` ||
      persisted.runtimeIdentityId !== target.runtimeIdentityId ||
      JSON.stringify(persisted.runtimeProfile) !==
        JSON.stringify(target.runtimeProfile)
    )
      throw new RangeError("Tart discovery retry must use its stored target");
    if (op.state === "succeeded" && typeof op.result_json === "string")
      return {
        complete: true,
        installationId: String(installation.installationId),
        connectionId: String(persisted.connectionId),
        revisionId: String(persisted.revisionId),
      };
    await this.db.run(
      "UPDATE operations SET state='running',attempt_count=attempt_count+1,version=version+1,updated_at_ms=? WHERE id=? AND state IN ('planned','running','unknown')",
      [this.now(), operationId],
    );
    return {
      complete: false,
      installationId: String(installation.installationId),
      connectionId: String(persisted.connectionId),
      revisionId: String(persisted.revisionId),
    };
  }

  async completeDiscovery(
    operationId: string,
    target: ProviderDiscoveryTarget,
    connectionId: string,
    revisionId: string,
    facts: TartRuntimeFacts | HyperVRuntimeFacts,
    backend: "tart" | "hyperv",
  ): Promise<void> {
    const runtime = await this.db.get<Row>(
      "SELECT id FROM runtime_identities WHERE backend_kind=? AND native_kind=? AND native_id=?",
      [backend, backend + "_host", facts.nativeRuntimeNamespaceId],
    );
    const existing = await this.db.get<Row>(
      "SELECT id FROM provider_connections WHERE runtime_identity_id=? ORDER BY enabled DESC,rowid DESC LIMIT 1",
      [runtime?.id ?? ""],
    );
    if (existing) {
      const result = {
        duplicateRuntime: true,
        connectionId: String(existing.id),
        nativeRuntimeNamespaceId: facts.nativeRuntimeNamespaceId,
      };
      await this.db.run(
        "UPDATE operations SET state='succeeded',result_json=?,version=version+1,updated_at_ms=? WHERE id=? AND state='running'",
        [JSON.stringify(result), this.now(), operationId],
      );
      return;
    }
    const time = this.now(),
      profile = target.runtimeProfile,
      agent = profile.runtimeAgent as Record<string, unknown>,
      result = {
        duplicateRuntime: false,
        runtimeIdentityId: target.runtimeIdentityId,
        connectionId,
        connectionRevisionId: revisionId,
        nativeRuntimeNamespaceId: facts.nativeRuntimeNamespaceId,
        facts,
      };
    await this.db.batchTransaction([
      ...(!runtime
        ? [
            {
              kind: "run" as const,
              sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,?,?,?,?)",
              params: [
                target.runtimeIdentityId,
                backend,
                backend + "_host",
                facts.nativeRuntimeNamespaceId,
                time,
              ],
            },
          ]
        : []),
      {
        kind: "run",
        sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?)",
        params: [connectionId, backend, target.runtimeIdentityId, time, time],
      },
      {
        kind: "run",
        sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,?,?,NULL,?,?,?,?,?)",
        params: [
          revisionId,
          connectionId,
          String(agent.baseUrl),
          String(agent.id),
          JSON.stringify(profile),
          target.runtimeIdentityId,
          time,
          JSON.stringify(facts),
          time,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=? AND runtime_identity_id=? AND current_revision_id IS NULL",
        params: [revisionId, time, connectionId, target.runtimeIdentityId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='succeeded',result_json=?,version=version+1,updated_at_ms=? WHERE id=? AND state='running'",
        params: [JSON.stringify(result), time, operationId],
        expectChanges: 1,
      },
    ]);
  }
  /** Lists existing VM connections that belong to the selected enrolled machine. */
  public async listVmDeviceConnections(
    machineId: string,
  ): Promise<readonly VmDeviceConnectionView[]> {
    const rows = await this.db.all<{
      connectionId: string;
      name: string;
      backendKind: "tart" | "hyperv";
      activeEndpoint: string;
      enrollmentId: string | null;
      retired: bigint;
      adoptable: bigint;
    }>(
      `SELECT c.id AS connectionId,n.name,c.backend_kind AS backendKind,
          r.endpoint_ref AS activeEndpoint,e.id AS enrollmentId,c.enabled=0 AS retired,
          (r.endpoint_ref NOT LIKE 'device://%' AND ${availableVmAdoptionTarget}) AS adoptable
        ${vmDeviceTargetSql} AND n.id IS NOT NULL
          AND ((e.host_identity IS NOT NULL AND e.device_credential_hash IS NOT NULL) OR ${availableVmAdoptionTarget})
        ORDER BY n.name,c.id`,
      [machineId],
    );
    return rows.map((row) => ({
      connectionId: row.connectionId,
      name: row.name,
      backendKind: row.backendKind,
      activeEndpoint: row.activeEndpoint,
      enrollmentId: row.enrollmentId,
      retired: Number(row.retired) === 1,
      adoptable: Number(row.adoptable) === 1,
    }));
  }

  /** Resolve the native VM Runtime and the enrolled device proposed for its transport. */
  public async vmDeviceCandidate(
    connectionId: string,
    machineId: string,
  ): Promise<VmDeviceCandidateView | undefined> {
    const row = await this.db.get<{
      backend: "tart" | "hyperv";
      enrollmentId: string;
      installationId: string;
      runtimeIdentityId: string;
      namespaceId: string;
      revisionId: string;
      activeEndpoint: string;
      retired: bigint;
    }>(
      `SELECT c.backend_kind AS backend,e.id AS enrollmentId,i.installation_id AS installationId,
          c.runtime_identity_id AS runtimeIdentityId,ri.native_id AS namespaceId,
          r.id AS revisionId,r.endpoint_ref AS activeEndpoint,c.enabled=0 AS retired
        ${vmDeviceTargetSql} AND c.id=? AND e.host_identity IS NOT NULL AND e.device_credential_hash IS NOT NULL`,
      [machineId, connectionId],
    );
    return (
      row && {
        backend: row.backend,
        enrollmentId: row.enrollmentId,
        installationId: row.installationId,
        runtimeIdentityId: row.runtimeIdentityId,
        namespaceId: row.namespaceId,
        revisionId: row.revisionId,
        activeEndpoint: row.activeEndpoint,
        retired: Number(row.retired) === 1,
      }
    );
  }

  /** Lists devices that can be bound without moving an existing workload or retiring an authorization. */
  public listVmAdoptionDevices(
    machineId: string,
  ): Promise<readonly VmAdoptionDeviceView[]> {
    return this.db.all<{
      enrollmentId: string;
      name: string;
      machineId: string;
    }>(
      `SELECT device.id AS enrollmentId,source.name,source.id AS machineId
      FROM machines m
      JOIN machines source ON source.host_os=m.host_os AND source.architecture=m.architecture
      JOIN host_enrollments device ON device.machine_id=source.id
      WHERE m.id=? AND ${availableVmAdoptionDevice} ORDER BY source.name,source.id`,
      [machineId],
    );
  }

  public vmDeviceAdoptionCandidate(
    connectionId: string,
    machineId: string,
    enrollmentId: string,
  ): Promise<VmDeviceAdoptionCandidateView | undefined> {
    return this.db.get<{
      backend: "tart" | "hyperv";
      enrollmentId: string;
      sourceMachineId: string;
      installationId: string;
      runtimeIdentityId: string;
      namespaceId: string;
      revisionId: string;
      activeEndpoint: string;
    }>(
      `SELECT c.backend_kind AS backend,device.id AS enrollmentId,source.id AS sourceMachineId,
          i.installation_id AS installationId,c.runtime_identity_id AS runtimeIdentityId,
          ri.native_id AS namespaceId,r.id AS revisionId,r.endpoint_ref AS activeEndpoint
        ${vmDeviceAdoptionCandidateSql}`,
      [machineId, enrollmentId, connectionId],
    );
  }

  /** Lists force-retired runtimes that the newly enrolled machine can recover. */
  public vmRecoveryConnections(
    machineId: string,
  ): Promise<readonly VmRecoveryConnectionView[]> {
    return this.db.all<{
      connectionId: string;
      name: string;
      backendKind: "tart" | "hyperv";
      activeEndpoint: string;
      enrollmentId: string;
    }>(
      `SELECT retired.connection_id AS connectionId,previous.name||' · '||retired.name AS name,
          retired.execution_mode AS backendKind,retired.endpoint_ref AS activeEndpoint,device.id AS enrollmentId
        ${vmRecoveryTargetSql} ORDER BY previous.name,retired.name,retired.connection_id`,
      [machineId],
    );
  }

  public vmRecoveryCandidate(
    connectionId: string,
    machineId: string,
  ): Promise<VmRecoveryCandidateView | undefined> {
    return this.db.get<{
      backend: "tart" | "hyperv";
      enrollmentId: string;
      installationId: string;
      runtimeIdentityId: string;
      namespaceId: string;
      revisionId: string;
      activeEndpoint: string;
    }>(
      `SELECT retired.execution_mode AS backend,device.id AS enrollmentId,
          i.installation_id AS installationId,retired.runtime_identity_id AS runtimeIdentityId,
          runtime.native_id AS namespaceId,retired.revision_id AS revisionId,retired.endpoint_ref AS activeEndpoint
        ${vmRecoveryTargetSql} AND retired.connection_id=?`,
      [machineId, connectionId],
    );
  }

  /** Appends a cleanup transport without reopening the original connection or moving its allocations. */
  public async activateVmRecoveryRevision(
    input: Parameters<VmDeviceBindings["activateVmRecoveryRevision"]>[0],
  ): Promise<string> {
    const {
      connectionId,
      machineId,
      originalRevision,
      enrollmentId,
      facts,
      witnesses,
      consumerId,
      requestId,
    } = input;
    const revisionId = randomUUID();
    const now = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,
            config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,prior.connection_id,prior.revision+1,'device://'||target.enrollment_id,target.enrollment_id,
            prior.config_json,prior.verified_runtime_identity_id,?,?,?
          FROM provider_connection_revisions prior
          JOIN (
            SELECT retired.revision_id,device.id AS enrollment_id ${vmRecoveryTargetSql}
              AND retired.connection_id=? AND retired.revision_id=? AND device.id=? AND runtime.native_id=?
          ) target ON target.revision_id=prior.id
          WHERE 1=1 ${vmWitnessesStillCurrent(vmRecoveryWitnessesSql)}`,
        params: [
          revisionId,
          now,
          JSON.stringify(facts),
          now,
          machineId,
          connectionId,
          originalRevision,
          enrollmentId,
          facts.nativeRuntimeNamespaceId,
          connectionId,
          JSON.stringify(witnesses),
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=? AND current_revision_id=? AND enabled=0",
        params: [revisionId, now, connectionId, originalRevision],
        expectChanges: 1,
      },
      debitRecoveredHostCapacity(enrollmentId, now, revisionId),
      {
        kind: "run",
        sql: `INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json)
          VALUES('consumer',?,'host.vm_device_cleanup_bound','provider_connection',?,?,?,json_object('machineId',?,'revisionId',?))`,
        params: [
          consumerId,
          connectionId,
          requestId,
          now,
          machineId,
          revisionId,
        ],
      },
    ]);
    return revisionId;
  }

  /** The frozen identities used to verify adoption or recovery on the new channel. */
  public async vmBindingWitnesses(
    connectionId: string,
    recovery = false,
  ): Promise<readonly VmBindingWitnessView[]> {
    const rows = await this.db.all<{
      allocationId: string;
      operationId: string | null;
      connectionRevisionId: string | null;
      nativeId: string | null;
      purpose: "tenant" | "validation" | "infrastructure";
      generation: bigint;
      controlVersion: bigint;
      controllerEpoch: bigint;
    }>(recovery ? vmRecoveryWitnessesSql : vmAdoptionWitnessesSql, [
      connectionId,
    ]);
    return rows.map((row) => ({
      allocationId: row.allocationId,
      operationId: row.operationId,
      connectionRevisionId: row.connectionRevisionId,
      nativeId: row.nativeId,
      purpose: row.purpose,
      generation: Number(row.generation),
      controlVersion: Number(row.controlVersion),
      controllerEpoch: Number(row.controllerEpoch),
    }));
  }

  /** Switch transports by appending a revision to the same verified VM connection. */
  public async activateVmDeviceRevision(
    connectionId: string,
    originalRevision: string,
    enrollmentId: string,
    facts: { nativeRuntimeNamespaceId: string },
    adoption?: VmDeviceAdoption,
  ): Promise<string> {
    const revisionId = randomUUID();
    const now = this.now();
    await this.db.batchTransaction([
      ...(adoption
        ? [
            ...adoptVmDeviceStatements(
              adoption,
              connectionId,
              originalRevision,
              enrollmentId,
              now,
            ),
            debitRecoveredHostCapacity(enrollmentId, now),
          ]
        : []),
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,
          config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,prior.revision+1,'device://'||e.id,e.id,prior.config_json,ri.id,?,?,?
          FROM provider_connections c
          JOIN provider_connection_revisions prior ON prior.id=c.current_revision_id AND prior.connection_id=c.id
            AND prior.verified_runtime_identity_id=c.runtime_identity_id
          JOIN runtime_identities ri ON ri.id=c.runtime_identity_id AND ri.native_id=?
          JOIN host_enrollments e ON e.id=? AND e.device_credential_hash IS NOT NULL AND e.host_identity IS NOT NULL
          JOIN machines m ON m.id=e.machine_id
          WHERE c.id=? AND c.current_revision_id=? AND (c.enabled=1 OR EXISTS(
            SELECT 1 FROM nodes n WHERE n.provider_connection_id=c.id AND n.machine_id=m.id AND ${retiredVmEngine}))
            AND ((c.backend_kind='tart' AND m.host_os='macos') OR (c.backend_kind='hyperv' AND m.host_os='windows'))
            AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.enrollment_id=e.id)
            AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.provider_connection_id=c.id AND n.machine_id<>m.id)`,
        params: [
          revisionId,
          now,
          JSON.stringify(facts),
          now,
          facts.nativeRuntimeNamespaceId,
          enrollmentId,
          connectionId,
          originalRevision,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET enabled=1,current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=? AND current_revision_id=?",
        params: [revisionId, now, connectionId, originalRevision],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `UPDATE operations SET dedup_key=dedup_key||':'||id
          WHERE state='succeeded' AND dedup_key='engine-retirement:'||node_id
            AND node_id IN(SELECT id FROM nodes WHERE provider_connection_id=?)`,
        params: [connectionId],
      },
    ]);
    return revisionId;
  }

  /** Read the verified device transport of an original or current VM revision. */
  public async vmDeviceRevision(
    revisionId: string,
    backend: "tart" | "hyperv",
  ): Promise<VmDeviceRevisionView | undefined> {
    const row = await this.db.get<{
      enrollmentId: string;
      namespaceId: string;
      cleanupOnly: bigint;
      revisionId: string;
    }>(
      `SELECT active.provider_endpoint_id AS enrollmentId,ri.native_id AS namespaceId,
          c.enabled=0 AS cleanupOnly,active.id AS revisionId
        FROM provider_connection_revisions frozen
        JOIN provider_connections c ON c.id=frozen.connection_id AND c.backend_kind=?
          AND c.runtime_identity_id=frozen.verified_runtime_identity_id
        JOIN runtime_identities ri ON ri.id=c.runtime_identity_id
        JOIN provider_connection_revisions active ON active.id=c.current_revision_id
          AND active.connection_id=c.id AND active.verified_runtime_identity_id=c.runtime_identity_id
        WHERE frozen.id=? AND active.endpoint_ref='device://'||active.provider_endpoint_id`,
      [backend, revisionId],
    );
    return (
      row && {
        enrollmentId: row.enrollmentId,
        namespaceId: row.namespaceId,
        cleanupOnly: Number(row.cleanupOnly) === 1,
        revisionId: row.revisionId,
      }
    );
  }

  /**
   * Records a verified SSH connection for a newly discovered Engine.
   * @param target - Enrollment from which the socket was reached.
   * @param secretRef - Existing enrollment credential reference.
   * @param evidence - Readback from the host's local daemon.
   * @remarks Direct and proxied Docker requests share one runtime identity and connection.
   */
  public async connectDockerOverSsh(
    target: SshEngineDeploymentTarget,
    secretRef: string,
    evidence: DirectDockerEvidence,
  ): Promise<void> {
    const runtimeId: string = randomUUID();
    const connectionId: string = randomUUID();
    const revisionId: string = randomUUID();
    const time: number = this.now();
    const host: string = target.attachment.host.includes(":")
      ? "[" + target.attachment.host + "]"
      : target.attachment.host;
    const endpoint: string = new URL(`ssh://${host}:${target.attachment.port}`)
      .href;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms)
          SELECT ?,'docker','docker_engine',?,? FROM host_enrollments e
          WHERE e.id=? AND e.machine_id=? AND e.host_identity=?
            AND json_extract(e.attachment_json,'$.host')=? AND json_extract(e.attachment_json,'$.port')=?
            AND json_extract(e.attachment_json,'$.hostKey')=?
          ON CONFLICT(backend_kind,native_kind,native_id) DO NOTHING`,
        params: [
          runtimeId,
          evidence.engineId,
          time,
          target.enrollmentId,
          target.machineId,
          target.attachment.identity,
          target.attachment.host,
          target.attachment.port,
          target.attachment.hostKey,
        ],
      },
      {
        kind: "run",
        sql: `INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms)
          SELECT ?,'docker',r.id,?,? FROM runtime_identities r JOIN host_enrollments e
          WHERE r.backend_kind='docker' AND r.native_kind='docker_engine' AND r.native_id=?
            AND e.id=? AND e.machine_id=? AND e.host_identity=?
            AND json_extract(e.attachment_json,'$.host')=? AND json_extract(e.attachment_json,'$.port')=?
            AND json_extract(e.attachment_json,'$.hostKey')=?
            AND NOT EXISTS (
              SELECT 1 FROM provider_connections c
              WHERE c.runtime_identity_id=r.id AND (
                c.enabled=1 OR NOT EXISTS (
                  SELECT 1 FROM provider_connection_revisions old_revision
                  JOIN host_retirements retired ON retired.enrollment_id=old_revision.provider_endpoint_id
                  WHERE old_revision.id=c.current_revision_id AND retired.retired_at_ms IS NOT NULL
                    AND retired.host_identity=e.host_identity
                )
              )
            )`,
        params: [
          connectionId,
          time,
          time,
          evidence.engineId,
          target.enrollmentId,
          target.machineId,
          target.attachment.identity,
          target.attachment.host,
          target.attachment.port,
          target.attachment.hostKey,
        ],
      },
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,
            config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,1,?,?,?,?,c.runtime_identity_id,?,?,? FROM provider_connections c WHERE c.id=?`,
        params: [
          revisionId,
          endpoint,
          target.enrollmentId,
          secretRef,
          JSON.stringify({ transport: "ssh", attachment: target.attachment }),
          time,
          JSON.stringify(evidence),
          time,
          connectionId,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?, version=version+1, updated_at_ms=? WHERE id=?",
        params: [revisionId, time, connectionId],
      },
    ]);
  }

  /** Binds the exact verified Engine to the enrolled service and leaves admission to qualification. */
  public async connectDockerOverDevice(
    enrollmentId: string,
    machineId: string,
    evidence: DirectDockerEvidence,
    managed = false,
  ): Promise<void> {
    if (evidence.transport !== "device")
      throw new Error("Expected device transport evidence");
    const runtimeId = randomUUID(),
      connectionId = randomUUID(),
      revisionId = randomUUID();
    const now = this.now();
    const enrolled = `e.id=? AND e.machine_id=? AND e.host_identity IS NOT NULL
      AND e.device_credential_hash IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.enrollment_id=e.id)`;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,
          config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,prior.revision+1,'device://'||e.id,e.id,json_object('transport','device'),i.id,?,?,?
          FROM host_enrollments e JOIN nodes n ON n.machine_id=e.machine_id
          JOIN runtime_identities i ON i.id=n.runtime_identity_id AND i.backend_kind='docker'
          JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=0
          JOIN provider_connection_revisions prior ON prior.id=c.current_revision_id AND prior.verified_runtime_identity_id=i.id
          JOIN operations retired ON retired.dedup_key='engine-retirement:'||n.id AND retired.state='succeeded'
          WHERE ${enrolled} AND i.native_id=?
            AND NOT EXISTS(SELECT 1 FROM provider_connections active WHERE active.runtime_identity_id=i.id AND active.enabled=1)`,
        params: [
          revisionId,
          now,
          JSON.stringify(evidence),
          now,
          enrollmentId,
          machineId,
          evidence.engineId,
        ],
      },
      {
        kind: "run",
        sql: `UPDATE provider_connections SET enabled=1,current_revision_id=?,version=version+1,updated_at_ms=?
          WHERE enabled=0 AND id=(SELECT connection_id FROM provider_connection_revisions WHERE id=?)`,
        params: [revisionId, now, revisionId],
      },
      {
        kind: "run",
        sql: `UPDATE operations SET dedup_key=dedup_key||':'||id
          WHERE kind='node.engine_retire' AND state='succeeded' AND dedup_key='engine-retirement:'||node_id
          AND node_id IN(SELECT n.id FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id
                         WHERE c.current_revision_id=?)`,
        params: [revisionId],
      },
      {
        kind: "run",
        sql: `INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms)
          SELECT ?,'docker','docker_engine',?,? FROM host_enrollments e WHERE ${enrolled}
          ON CONFLICT(backend_kind,native_kind,native_id) DO NOTHING`,
        params: [runtimeId, evidence.engineId, now, enrollmentId, machineId],
      },
      {
        kind: "run",
        sql: `INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms)
          SELECT ?,'docker',i.id,?,? FROM runtime_identities i CROSS JOIN host_enrollments e
          WHERE i.backend_kind='docker' AND i.native_kind='docker_engine' AND i.native_id=?
            AND ${enrolled}
            AND NOT EXISTS(
              SELECT 1 FROM provider_connections c WHERE c.runtime_identity_id=i.id AND (
                c.enabled=1 OR NOT EXISTS (
                  SELECT 1 FROM provider_connection_revisions historical
                  JOIN host_retirements retired ON retired.enrollment_id=historical.provider_endpoint_id
                  WHERE historical.id=c.current_revision_id AND retired.retired_at_ms IS NOT NULL
                    AND json_extract(historical.config_json,'$.transport')='device'
                    AND (retired.mode='force' OR NOT EXISTS(SELECT 1 FROM allocations a
                      WHERE a.machine_id=retired.machine_id AND a.runtime_identity_id=i.id
                        AND a.cleanup_status<>'complete'))
                )
              )
            )`,
        params: [
          connectionId,
          now,
          now,
          evidence.engineId,
          enrollmentId,
          machineId,
        ],
      },
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,
          config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,1,?,?,?,c.runtime_identity_id,?,?,? FROM provider_connections c WHERE c.id=?`,
        params: [
          revisionId,
          "device://" + enrollmentId,
          enrollmentId,
          JSON.stringify({ transport: "device" }),
          now,
          JSON.stringify(evidence),
          now,
          connectionId,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=?",
        params: [revisionId, now, connectionId],
      },
      debitRecoveredHostCapacity(enrollmentId, now, revisionId),
      {
        kind: "run",
        sql: `INSERT INTO engine_installations(runtime_identity_id,enrollment_id,installed_at_ms)
          SELECT c.runtime_identity_id,e.id,?
          FROM provider_connections c
          JOIN runtime_identities i ON i.id=c.runtime_identity_id
          JOIN provider_connection_revisions r ON r.id=c.current_revision_id
             AND r.connection_id=c.id AND r.verified_runtime_identity_id=i.id
          JOIN host_enrollments e ON e.id=r.provider_endpoint_id
          WHERE ?=1 AND c.enabled=1 AND c.backend_kind='docker'
             AND i.native_id=? AND json_extract(r.config_json,'$.transport')='device'
             AND ${enrolled}
          ON CONFLICT(runtime_identity_id,enrollment_id) DO NOTHING`,
        params: [
          now,
          managed ? 1 : 0,
          evidence.engineId,
          enrollmentId,
          machineId,
        ],
      },
    ]);
  }

  /**
   * Persists freshly verified SSH credentials for the same frozen Docker Engine.
   * @param previousRevisionId - Active immutable binding verified by the caller.
   * @param secretRef - Encrypted key reference supplied for this revision.
   * @param evidence - Docker probe through the replacement SSH credential.
   * @returns Activated references suitable for the offline recovery plan.
   */
  public async activateDockerSshRevision(
    previousRevisionId: string,
    secretRef: string,
    evidence: DirectDockerEvidence,
  ): Promise<DockerConnectionRevision> {
    const revisionId = randomUUID();
    const time = this.now();
    const current = await this.db.get<{ connectionId: string }>(
      "SELECT connection_id AS connectionId FROM provider_connection_revisions WHERE id=?",
      [previousRevisionId],
    );
    if (!current) throw new Error("Docker SSH revision no longer exists");
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,
          config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,(SELECT max(revision)+1 FROM provider_connection_revisions WHERE connection_id=c.id),
            r.endpoint_ref,r.provider_endpoint_id,?,r.config_json,c.runtime_identity_id,?,?,?
            FROM provider_connections c JOIN provider_connection_revisions r ON r.id=c.current_revision_id
            JOIN runtime_identities i ON i.id=c.runtime_identity_id
           WHERE r.id=? AND r.connection_id=c.id AND r.verified_runtime_identity_id=i.id
             AND json_extract(r.config_json,'$.transport')='ssh' AND i.native_id=? AND r.secret_version_ref<>?
             AND EXISTS(SELECT 1 FROM system_maintenance
                        WHERE singleton=1 AND json_extract(recovery_json,'$.stage')='controls_required')`,
        params: [
          revisionId,
          secretRef,
          time,
          JSON.stringify(evidence),
          time,
          previousRevisionId,
          evidence.engineId,
          secretRef,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=? AND current_revision_id=?",
        params: [revisionId, time, current.connectionId, previousRevisionId],
        expectChanges: 1,
      },
    ]);
    return { connectionId: current.connectionId, revisionId };
  }

  async markDiscoveryUnknown(
    operationId: string,
    reasonCode: string,
  ): Promise<void> {
    await this.db.run(
      "UPDATE operations SET state='unknown',result_json=?,next_check_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND state='running'",
      [
        JSON.stringify({ code: reasonCode }),
        this.now() + 5000,
        this.now(),
        operationId,
      ],
    );
  }
}

function discoveryState(value: unknown): ProviderDiscoveryOperation["state"] {
  if (
    value === "planned" ||
    value === "running" ||
    value === "unknown" ||
    value === "succeeded"
  ) {
    return value;
  }
  throw new TypeError("Invalid provider discovery state");
}
