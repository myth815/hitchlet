import type { Storage } from "@hitchlet/sqlite";
import type { RegistryStagePlacement } from "@hitchlet/sqlite/checkout-placement";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import type { CheckoutRegistryTargets } from "./checkout-registry-targets.js";

/** The pre-create route needs current native transport and configured authorized Registry source.
 * It does not assert local data presence: the stage receiver independently verifies every byte. */
export function createDockerRegistryStagePlacement(
  db: Storage,
  channels: DeviceChannels,
  targets: CheckoutRegistryTargets,
): RegistryStagePlacement {
  return async ({ consumerId, candidate, source }) => {
    const backend = candidate.executionMode;
    if (
      !["docker", "tart", "hyperv"].includes(backend) ||
      !candidate.connectionRevisionId
    )
      return undefined;
    if (backend !== "docker") {
      const lineage = await db.get<{
        prepared_json: string;
        verified_json: string | null;
      }>(
        `SELECT prepared_json,verified_json FROM checkout_storage_vm_archive_lineages WHERE owner_id=? AND operation_id=? AND version_id=? AND replica_id=? AND target_ref=?`,
        [
          consumerId,
          source.proof.operationId,
          source.versionId,
          source.replicaId,
          source.targetRef,
        ],
      );
      if (
        !lineage?.verified_json ||
        JSON.parse(lineage.prepared_json).authority?.backendKind !== backend
      )
        return undefined;
    }
    const row = await db.get<{
      enrollment_id: string;
      site_id: string;
      evidence_json: string;
    }>(
      `SELECT e.id enrollment_id,m.site_id,r.evidence_json
      FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL
      JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=?
      JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
      JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
      JOIN checkout_storage_replicas r ON r.owner_id=? AND r.id=? AND r.version_id=? AND r.kind='registry' AND r.location_ref=?
      WHERE n.id=? AND n.runtime_identity_id=? AND cr.id=?
      AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims gc WHERE gc.owner_id=r.owner_id AND gc.version_id=r.version_id)`,
      [
        backend,
        consumerId,
        source.replicaId,
        source.versionId,
        source.targetRef,
        candidate.nodeId,
        candidate.runtimeIdentityId,
        candidate.connectionRevisionId,
      ],
    );
    if (
      !row ||
      channels.commandState(
        row.enrollment_id,
        backend === "docker"
          ? ["archive.stage", "docker.registry.open"]
          : ["archive.stage.vm", "archive.stage.vm.cleanup"],
      ) !== "ready"
    )
      return undefined;
    // No source network I/O in preview; every configured exact role must resolve, and native
    // stage will pin and validate source closure through the authoritative shared Registry lane.
    try {
      await Promise.all(
        [...new Set(source.proof.objects.map((x) => x.source))].map((kind) =>
          targets.endpoint(source.targetRef, kind),
        ),
      );
    } catch {
      return undefined;
    }
    return targets.targetForSite(row.site_id) === source.targetRef
      ? "site"
      : "remote";
  };
}
