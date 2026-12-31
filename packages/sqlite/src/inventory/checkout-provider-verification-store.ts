import type {
  CheckoutProviderVerificationChallenge,
  CheckoutProviderEvidenceCustody,
  CheckoutProviderVerificationStore,
  CheckoutProviderVerificationTarget,
} from "@hitchlet/inventory";
import {
  ProviderRegistrationSchema,
  type ProviderRegistration,
} from "@hitchlet/contracts/internal";
import { StorageError, type Storage } from "../index.js";

interface TargetRow {
  readonly installation_id: string;
  readonly controller_epoch: bigint;
  readonly node_id: string;
  readonly machine_id: string;
  readonly node_version: bigint;
  readonly runtime_identity_id: string;
  readonly native_id: string;
  readonly connection_id: string;
  readonly connection_revision_id: string;
  readonly backend_kind: CheckoutProviderVerificationTarget["backendKind"];
  readonly config_json: string;
  readonly capabilities_json: string;
  readonly engine_storage_json: string | null;
}

/** Persists a Controller-owned native verification against the same observable inventory generation. */
export class SQLiteCheckoutProviderVerificationStore
  implements CheckoutProviderVerificationStore
{
  constructor(
    private readonly db: Storage,
    private readonly now: () => number = Date.now,
  ) {}

  async target(
    nodeId: string,
  ): Promise<CheckoutProviderVerificationTarget | undefined> {
    const row = await this.db.get<TargetRow>(
      `SELECT i.installation_id,i.controller_epoch,n.id AS node_id,n.machine_id,n.version AS node_version,
        n.runtime_identity_id,ri.native_id,n.provider_connection_id AS connection_id,
        c.current_revision_id AS connection_revision_id,n.backend_kind,n.config_json,n.capabilities_json,
        ri.engine_storage_json FROM nodes n
        JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=n.backend_kind
        JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1
          AND c.runtime_identity_id=n.runtime_identity_id AND c.backend_kind=n.backend_kind
        JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
          AND r.verified_runtime_identity_id=n.runtime_identity_id
        JOIN installations i ON i.singleton=1
        WHERE n.id=? AND n.admission<>'draining'`,
      [nodeId],
    );
    if (!row) return undefined;
    const capabilities = JSON.parse(row.capabilities_json) as Record<
      string,
      unknown
    >;
    const parsed = ProviderRegistrationSchema.safeParse(
      capabilities.checkoutProviderRegistration,
    );
    const registration =
      parsed.success &&
      parsed.data.engineId === row.node_id &&
      parsed.data.runtimeIdentityId === row.runtime_identity_id &&
      parsed.data.connectionRevisionId === row.connection_revision_id &&
      parsed.data.identityAuthorityId === row.installation_id
        ? parsed.data
        : undefined;
    return {
      installationId: row.installation_id,
      controllerEpoch: Number(row.controller_epoch),
      nodeId: row.node_id,
      machineId: row.machine_id,
      nodeVersion: Number(row.node_version),
      runtimeIdentityId: row.runtime_identity_id,
      nativeRuntimeId: row.native_id,
      connectionId: row.connection_id,
      connectionRevisionId: row.connection_revision_id,
      backendKind: row.backend_kind,
      configJson: row.config_json,
      engineStorageJson: row.engine_storage_json,
      ...(registration && { registration }),
    };
  }

  async record(
    target: CheckoutProviderVerificationTarget,
    challenge: CheckoutProviderVerificationChallenge,
    registration: ProviderRegistration,
    custody: CheckoutProviderEvidenceCustody,
  ): Promise<boolean> {
    const checked = ProviderRegistrationSchema.parse(registration);
    if (
      checked.engineId !== target.nodeId ||
      checked.runtimeIdentityId !== target.runtimeIdentityId ||
      checked.connectionRevisionId !== target.connectionRevisionId ||
      checked.identityAuthorityId !== target.installationId ||
      checked.registrationId !== challenge.registrationId ||
      challenge.nodeId !== target.nodeId ||
      challenge.machineId !== target.machineId ||
      challenge.runtimeIdentityId !== target.runtimeIdentityId ||
      challenge.nativeRuntimeId !== target.nativeRuntimeId ||
      challenge.connectionRevisionId !== target.connectionRevisionId ||
      challenge.installationId !== target.installationId ||
      challenge.controllerEpoch !== target.controllerEpoch ||
      challenge.backendKind !== target.backendKind ||
      !/^[a-f0-9]{64}$/.test(custody.sourceDigest)
    )
      return false;
    const now = this.now();
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.checkoutProviderRegistration',json(?)),
            version=version+1,updated_at_ms=? WHERE id=? AND machine_id=? AND version=? AND admission<>'draining'
            AND backend_kind=? AND runtime_identity_id=? AND provider_connection_id=? AND config_json=?
            AND EXISTS(SELECT 1 FROM installations i WHERE i.singleton=1 AND i.installation_id=? AND i.controller_epoch=?)
            AND EXISTS(SELECT 1 FROM runtime_identities ri JOIN provider_connections c ON c.runtime_identity_id=ri.id
              JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
              WHERE ri.id=nodes.runtime_identity_id AND ri.backend_kind=nodes.backend_kind AND ri.native_id=?
                AND ri.engine_storage_json IS ? AND c.id=nodes.provider_connection_id AND c.backend_kind=nodes.backend_kind
                AND c.enabled=1 AND c.current_revision_id=? AND r.verified_runtime_identity_id=ri.id)`,
          params: [
            JSON.stringify(checked),
            now,
            target.nodeId,
            target.machineId,
            target.nodeVersion,
            target.backendKind,
            target.runtimeIdentityId,
            target.connectionId,
            target.configJson,
            target.installationId,
            target.controllerEpoch,
            target.nativeRuntimeId,
            target.engineStorageJson,
            target.connectionRevisionId,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json)
            VALUES('controller',?,'node.checkout_provider_verified','node',?,?,?,?)`,
          params: [
            target.installationId,
            target.nodeId,
            challenge.verificationId,
            now,
            JSON.stringify({
              controllerEpoch: target.controllerEpoch,
              runtimeIdentityId: target.runtimeIdentityId,
              connectionRevisionId: target.connectionRevisionId,
              registrationId: checked.registrationId,
              sourceDigest: custody.sourceDigest,
              evidenceIds: custody.evidenceIds,
            }),
          ],
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        return false;
      throw error;
    }
  }
}
