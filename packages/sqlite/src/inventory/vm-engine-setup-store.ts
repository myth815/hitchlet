import { createHash, randomUUID } from "node:crypto";
import {
  VmEngineProviderSchema,
  VmEngineAssetsSchema,
  type VmEngineAssets,
  VmEngineSetupReceiptSchema,
  type VmEngineSetupReceipt,
  type VmEngineSetupView,
  type PreparedVmRuntime,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
  HyperVRuntimeFacts,
  TartRuntimeFacts,
} from "@hitchlet/contracts/internal";
import type {
  VmEngineBinding,
  VmEngineSetupClaim,
  VmEngineSetupDue,
  VmEngineSetupStore,
} from "@hitchlet/inventory";
import { StorageError, type Storage } from "../index.js";
import { plannedPowerOperation } from "../maintenance/power-operation.js";

const kind = "host_vm_engine_setup";
const key = "vm-engine-setup:";
const enrolled = `JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL AND e.host_identity IS NOT NULL
  LEFT JOIN host_retirements h ON h.machine_id=m.id`;
const provider = `CASE
  WHEN m.host_os='windows' AND m.architecture='amd64' THEN 'hyperv'
  WHEN m.host_os='macos' AND m.architecture='arm64' THEN 'tart'
  END`;

// Keep archived connections and nodes attached to their original ledger. Only
// a verified managed namespace with no outstanding work can get a new writer.
const retiredManagedRuntime = `
  NOT EXISTS (
    SELECT 1 FROM provider_connections prior
    WHERE prior.runtime_identity_id=i.id AND (
      prior.enabled=1 OR NOT EXISTS (
        SELECT 1 FROM provider_connection_revisions original
        JOIN host_retirements h ON h.enrollment_id=original.provider_endpoint_id
        JOIN operations setup ON setup.machine_id=h.machine_id AND setup.kind='host_vm_engine_setup'
        WHERE original.id=prior.current_revision_id
          AND original.verified_runtime_identity_id=i.id
          AND original.endpoint_ref='device://'||h.enrollment_id
          AND json_extract(original.config_json,'$.transport')='device'
          AND h.mode='normal' AND h.retired_at_ms IS NOT NULL AND h.credentials_removed_at_ms IS NOT NULL
          AND json_extract(setup.intent_json,'$.enrollmentId')=h.enrollment_id
          AND json_extract(setup.intent_json,'$.managedRuntimeId')=i.id
          AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.provider_connection_id=prior.id AND n.machine_id<>h.machine_id)
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM allocations a WHERE a.runtime_identity_id=i.id AND (
      a.cleanup_status<>'complete'
      OR EXISTS(SELECT 1 FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state<>'released')
      OR EXISTS(SELECT 1 FROM managed_resources item WHERE item.allocation_id=a.id AND item.observed_state<>'absent')
      OR EXISTS(SELECT 1 FROM leases l WHERE l.allocation_id=a.id AND l.state IN ('pending','active','revoking'))
    )
  )`;

/** Owns durable installation attempts for VM engines on registered physical hosts. */
export class SQLiteVmEngineSetupStore implements VmEngineSetupStore {
  constructor(private readonly db: Storage) {}

  async read(machineId: string): Promise<VmEngineSetupView> {
    const row = await this.db.get<{
      provider: string | null;
      receipt: string | null;
    }>(
      `SELECT ${provider} AS provider,o.result_json AS receipt FROM machines m ${enrolled}
       LEFT JOIN operations o ON o.dedup_key=?
       WHERE m.id=? AND m.source='local' AND h.machine_id IS NULL`,
      [key + machineId, machineId],
    );
    return {
      provider: row?.provider
        ? VmEngineProviderSchema.parse(row.provider)
        : null,
      operation: row?.receipt
        ? VmEngineSetupReceiptSchema.parse(JSON.parse(row.receipt))
        : null,
    };
  }

  async start(
    machineId: string,
    actor: string,
    now: number,
    selected: NonNullable<VmEngineSetupView["provider"]>,
    assets?: VmEngineAssets,
    restartIfRequired = false,
  ): Promise<VmEngineSetupReceipt | null> {
    const receipt: VmEngineSetupReceipt = {
      id: randomUUID(),
      provider: selected,
      phase: "waiting_for_device",
      ownership: null,
      nodeId: null,
      issue: null,
    };
    await this.db.run(
      `INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,request_hash,
        intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms)
       SELECT ?,m.id,m.machine_epoch,i.controller_epoch,?,'setup-vm-engine',?,?,
        json_object('actor',?,'enrollmentId',e.id,'hostIdentity',e.host_identity,'runtimeIdentityId',?,'assets',json(?),
          'restartBoot',CASE WHEN ? AND m.usage_mode='dedicated' THEN e.device_boot_id END),?,?,?,?
       FROM machines m ${enrolled} JOIN installations i ON i.singleton=1
       WHERE m.id=? AND m.source='local' AND h.machine_id IS NULL AND ${provider}=?
       AND NOT EXISTS(SELECT 1 FROM operations retire JOIN nodes n ON n.id=retire.node_id
         WHERE n.machine_id=m.id AND n.backend_kind=(${provider}) AND retire.kind='node.engine_retire'
           AND retire.state IN('planned','running') AND json_extract(retire.intent_json,'$.action')='uninstall')
       ON CONFLICT(dedup_key) DO UPDATE SET state='planned',next_check_at_ms=excluded.next_check_at_ms,
        updated_at_ms=excluded.updated_at_ms,version=operations.version+1,
        intent_json=json_set(CASE WHEN json_extract(operations.result_json,'$.phase')='retired' OR
          (json_type(excluded.intent_json,'$.assets')='object' AND (
            json_type(operations.intent_json,'$.assets') IS NULL OR
            json_type(operations.intent_json,'$.assets')='null' OR
            json_extract(operations.result_json,'$.issue') IN ('artifact_unavailable','installer_unavailable','runtime_setup_failed')
          )) THEN
          json_set(operations.intent_json,'$.assets',json_extract(excluded.intent_json,'$.assets')) ELSE operations.intent_json END,
          '$.restartBoot',json_extract(excluded.intent_json,'$.restartBoot')),
        result_json=json_set(operations.result_json,'$.phase','waiting_for_device','$.issue',NULL)
       WHERE (operations.state='failed' OR (operations.state='succeeded' AND json_extract(operations.result_json,'$.nodeId') IS NULL)) AND json_extract(operations.intent_json,'$.enrollmentId')=json_extract(excluded.intent_json,'$.enrollmentId')`,
      [
        receipt.id,
        kind,
        key + machineId,
        createHash("sha256").update(selected).digest("hex"),
        actor,
        randomUUID(),
        JSON.stringify(assets ?? null),
        restartIfRequired && selected === "hyperv" ? 1 : 0,
        JSON.stringify(receipt),
        now,
        now,
        now,
        machineId,
        selected,
      ],
    );
    const saved = (await this.read(machineId)).operation;
    if (saved?.provider !== selected) throw new ApplicationError("conflict");
    return saved;
  }

  async due(now: number): Promise<readonly VmEngineSetupDue[]> {
    const rows = await this.db.all<{ id: string }>(
      `SELECT o.id FROM operations o JOIN installations i ON i.singleton=1 WHERE o.kind=?
       AND o.next_check_at_ms<=? AND (o.state='planned' OR (o.state='running' AND
         (o.locked_until_ms<=? OR o.controller_epoch<i.controller_epoch)))
       ORDER BY o.next_check_at_ms,o.id LIMIT 15`,
      [kind, now, now],
    );
    return rows.map(({ id }) => ({ id }));
  }

  async claim(
    id: string,
    owner: string,
    now: number,
  ): Promise<VmEngineSetupClaim | undefined> {
    const row = await this.db.get<{
      receipt: string;
      enrollmentId: string | null;
      machineId: string;
      hostIdentity: string;
      actor: string;
      installationId: string;
      runtimeIdentityId: string;
      assets: string | null;
    }>(
      `UPDATE operations SET state='running',owner_token=?,locked_until_ms=?,
       controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
       WHERE id=? AND kind=? AND next_check_at_ms<=? AND (state='planned' OR (state='running' AND
        (locked_until_ms<=? OR controller_epoch<(SELECT controller_epoch FROM installations WHERE singleton=1))))
       RETURNING result_json AS receipt,machine_id AS machineId,json_extract(intent_json,'$.actor') AS actor,
        json_extract(intent_json,'$.hostIdentity') AS hostIdentity,
        json_extract(intent_json,'$.runtimeIdentityId') AS runtimeIdentityId,
        json_extract(intent_json,'$.assets') AS assets,
        (SELECT installation_id FROM installations WHERE singleton=1) AS installationId,
        (SELECT e.id FROM host_enrollments e JOIN machines m ON m.id=e.machine_id
         WHERE m.id=operations.machine_id AND e.id=json_extract(operations.intent_json,'$.enrollmentId')
           AND e.host_identity=json_extract(operations.intent_json,'$.hostIdentity')
           AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=m.id)) AS enrollmentId`,
      [owner, now + 300_000, id, kind, now, now],
    );
    if (!row) return;
    const receipt = VmEngineSetupReceiptSchema.parse(JSON.parse(row.receipt));
    const assets = row.assets
      ? VmEngineAssetsSchema.parse(JSON.parse(row.assets))
      : undefined;
    return {
      receipt,
      enrollmentId: row.enrollmentId,
      machineId: row.machineId,
      hostIdentity: row.hostIdentity,
      actor: row.actor,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
      assets,
    };
  }

  async pinAssets(
    id: string,
    owner: string,
    assets: VmEngineAssets,
  ): Promise<boolean> {
    const saved = await this.db.run(
      `UPDATE operations SET intent_json=json_set(intent_json,'$.assets',json(?))
        WHERE id=? AND kind=? AND state='running' AND owner_token=?
          AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
          AND json_type(intent_json,'$.assets') IS NOT 'object'`,
      [JSON.stringify(assets), id, kind, owner],
    );
    return saved.changes === 1n;
  }

  readBinding(
    backend: VmEngineSetupReceipt["provider"],
    runtime: PreparedVmRuntime,
  ): Promise<VmEngineBinding | undefined> {
    return this.db
      .get<{
        runtimeIdentityId: string;
        nodeId: string | null;
        machineId: string | null;
        connectionId: string;
        enabled: bigint;
        retired: bigint;
        endpoint: string;
      }>(
        `SELECT ri.id AS runtimeIdentityId,n.id AS nodeId,n.machine_id AS machineId,
         c.id AS connectionId,c.enabled,r.endpoint_ref AS endpoint,
         EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||n.id AND o.state='succeeded') AS retired
       FROM runtime_identities ri JOIN provider_connections c ON c.runtime_identity_id=ri.id
       JOIN provider_connection_revisions r ON r.id=c.current_revision_id
       LEFT JOIN nodes n ON n.provider_connection_id=c.id AND n.runtime_identity_id=ri.id
       WHERE ri.backend_kind=? AND ri.native_id=?
       ORDER BY c.enabled DESC,c.rowid DESC LIMIT 1`,
        [backend, runtime.nativeRuntimeNamespaceId],
      )
      .then((row) =>
        row
          ? {
              runtimeIdentityId: row.runtimeIdentityId,
              nodeId: row.nodeId,
              machineId: row.machineId,
              connectionId: row.connectionId,
              enabled: Number(row.enabled) === 1,
              retired: Number(row.retired) === 1,
              endpoint: row.endpoint,
            }
          : undefined,
      );
  }

  async bindRuntime(
    task: VmEngineSetupClaim,
    owner: string,
    runtime: PreparedVmRuntime,
    facts: HyperVRuntimeFacts | TartRuntimeFacts,
    now: number,
  ): Promise<VmEngineBinding | undefined> {
    const {
      machineId,
      enrollmentId,
      receipt: { provider: backend },
    } = task;
    const canCreate =
      !runtime.managedByDevice ||
      task.runtimeIdentityId === runtime.runtimeIdentityId;
    const connectionId = randomUUID(),
      revisionId = randomUUID();
    const endpoint = "device://" + enrollmentId;
    await this.db
      .batchTransaction([
        {
          kind: "run",
          sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,
          config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,r.revision+1,?,e.id,json_object('transport','device'),ri.id,?,?,?
          FROM provider_connections c JOIN provider_connection_revisions r ON r.id=c.current_revision_id
          JOIN runtime_identities ri ON ri.id=c.runtime_identity_id
          JOIN nodes n ON n.provider_connection_id=c.id AND n.runtime_identity_id=ri.id
          JOIN operations o ON o.dedup_key='engine-retirement:'||n.id AND o.state='succeeded'
          JOIN host_enrollments e ON e.machine_id=n.machine_id AND e.id=? AND e.host_identity IS NOT NULL
          JOIN installations installation ON installation.installation_id=?
          WHERE c.enabled=0 AND r.endpoint_ref=? AND n.machine_id=? AND ri.id=? AND ri.backend_kind=? AND ri.native_id=?
            AND NOT EXISTS(SELECT 1 FROM host_retirements WHERE machine_id=e.machine_id)
            AND NOT EXISTS(SELECT 1 FROM provider_connections active WHERE active.runtime_identity_id=ri.id AND active.enabled=1)`,
          params: [
            revisionId,
            endpoint,
            now,
            JSON.stringify(facts),
            now,
            enrollmentId,
            runtime.installationId,
            endpoint,
            machineId,
            runtime.runtimeIdentityId,
            backend,
            runtime.nativeRuntimeNamespaceId,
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
          WHERE dedup_key='engine-retirement:'||node_id AND state='succeeded'
            AND node_id IN(SELECT n.id FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id
                         WHERE c.current_revision_id=?)`,
          params: [revisionId],
        },
        {
          kind: "run",
          sql: `INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms)
          SELECT ?,?,?,?,? WHERE ?=1 ON CONFLICT DO NOTHING`,
          params: [
            runtime.runtimeIdentityId,
            backend,
            backend + "_host",
            runtime.nativeRuntimeNamespaceId,
            now,
            canCreate ? 1 : 0,
          ],
        },
        {
          kind: "run",
          sql: `INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms)
          SELECT ?,i.backend_kind,i.id,?,? FROM runtime_identities i
          JOIN host_enrollments e ON e.id=? AND e.machine_id=? AND e.host_identity IS NOT NULL
          JOIN installations installation ON installation.installation_id=?
          WHERE i.id=? AND i.backend_kind=? AND i.native_id=?
            AND NOT EXISTS(SELECT 1 FROM host_retirements WHERE machine_id=e.machine_id)
            AND ((
              ?=1 AND NOT EXISTS(SELECT 1 FROM provider_connections known WHERE known.runtime_identity_id=i.id)
            ) OR (
              ?=1 AND EXISTS(SELECT 1 FROM provider_connections prior WHERE prior.runtime_identity_id=i.id)
              AND ${retiredManagedRuntime}
            ))`,
          params: [
            connectionId,
            now,
            now,
            enrollmentId,
            machineId,
            runtime.installationId,
            runtime.runtimeIdentityId,
            backend,
            runtime.nativeRuntimeNamespaceId,
            canCreate ? 1 : 0,
            runtime.managedByDevice ? 1 : 0,
          ],
        },
        {
          kind: "run",
          sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,
          config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,1,'device://'||?,?,json_object('transport','device'),c.runtime_identity_id,?,?,?
            FROM provider_connections c WHERE c.id=?`,
          params: [
            revisionId,
            enrollmentId,
            enrollmentId,
            now,
            JSON.stringify(facts),
            now,
            connectionId,
          ],
        },
        {
          kind: "run",
          sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=?",
          params: [revisionId, now, connectionId],
        },
        {
          kind: "run",
          sql: `UPDATE operations SET intent_json=json_set(intent_json,'$.runtimeIdentityId',?,'$.managedRuntimeId',?)
          WHERE id=? AND machine_id=? AND kind=? AND state='running' AND owner_token=?
            AND json_extract(intent_json,'$.runtimeIdentityId')=?
            AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1 AND installation_id=?)
            AND EXISTS(
              SELECT 1 FROM provider_connections c
              JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.verified_runtime_identity_id=c.runtime_identity_id
              JOIN runtime_identities i ON i.id=c.runtime_identity_id
              JOIN host_enrollments e ON e.id=r.provider_endpoint_id AND e.machine_id=operations.machine_id
              WHERE c.enabled=1 AND c.backend_kind=? AND i.id=? AND i.native_id=?
                AND r.endpoint_ref='device://'||e.id AND e.id=json_extract(operations.intent_json,'$.enrollmentId')
                AND e.host_identity=json_extract(operations.intent_json,'$.hostIdentity') AND e.device_credential_hash IS NOT NULL
                AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=e.machine_id)
            )`,
          params: [
            runtime.runtimeIdentityId,
            runtime.managedByDevice ? runtime.runtimeIdentityId : null,
            task.receipt.id,
            machineId,
            kind,
            owner,
            task.runtimeIdentityId,
            runtime.installationId,
            backend,
            runtime.runtimeIdentityId,
            runtime.nativeRuntimeNamespaceId,
          ],
          expectChanges: 1,
        },
      ])
      .catch((error: unknown) => {
        if (
          error instanceof StorageError &&
          error.code === "STORAGE_CAS_FAILED"
        )
          throw new ApplicationError("conflict");
        throw error;
      });
    return this.readBinding(backend, runtime);
  }

  async markManaged(
    nodeId: string,
    enrollmentId: string,
    now: number,
  ): Promise<void> {
    await this.db.run(
      `INSERT INTO engine_installations(runtime_identity_id,enrollment_id,installed_at_ms)
        SELECT n.runtime_identity_id,e.id,? FROM nodes n JOIN host_enrollments e ON e.machine_id=n.machine_id
        JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1
        JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.endpoint_ref='device://'||e.id
        WHERE n.id=? AND e.id=? AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=n.machine_id)
        ON CONFLICT DO NOTHING`,
      [now, nodeId, enrollmentId],
    );
  }

  async finish(
    receipt: VmEngineSetupReceipt,
    owner: string,
    now: number,
  ): Promise<void> {
    const status =
      receipt.phase === "ready"
        ? "succeeded"
        : receipt.phase === "failed"
          ? "failed"
          : "planned";
    const sql = `UPDATE operations SET state=?,owner_token=NULL,locked_until_ms=NULL,result_json=?,version=version+1,
       updated_at_ms=?,next_check_at_ms=? WHERE id=? AND owner_token=?
        AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`;
    const params = [
      status,
      JSON.stringify(receipt),
      now,
      now + 8_000,
      receipt.id,
      owner,
    ];
    if (
      receipt.provider !== "hyperv" ||
      receipt.phase !== "restart_required" ||
      receipt.ownership !== "managed"
    ) {
      await this.db.run(sql, params);
      return;
    }

    // Freeze the reboot to the original installation boot. A shared host, an
    // implicit VM request or a pre-upgrade operation has no restart authorization.
    const target = await this.db.get<{
      id: string;
      epoch: bigint;
      boot: string;
    }>(
      `SELECT m.id, m.machine_epoch AS epoch, e.device_boot_id AS boot
       FROM operations o JOIN machines m ON m.id=o.machine_id AND m.machine_epoch=o.machine_epoch
       JOIN host_enrollments e ON e.machine_id=m.id AND e.id=json_extract(o.intent_json,'$.enrollmentId')
       WHERE o.id=? AND o.owner_token=? AND m.usage_mode='dedicated'
         AND e.device_boot_id=json_extract(o.intent_json,'$.restartBoot')
         AND json_extract(o.result_json,'$.phase')<>'restart_required'`,
      [receipt.id, owner],
    );
    if (!target) {
      await this.db.run(sql, params);
      return;
    }
    // Commit the receipt and the normal power operation together. Only the
    // power worker sends the command and reconciles a missing acknowledgement.
    await this.db.batchTransaction([
      { kind: "run", sql, params, expectChanges: 1 },
      plannedPowerOperation(
        randomUUID(),
        { id: target.id, epoch: Number(target.epoch), now },
        {
          action: "restart",
          origin: "vm_setup",
          boot: target.boot,
          vmSetupId: receipt.id,
        },
      ),
    ]);
  }
}
