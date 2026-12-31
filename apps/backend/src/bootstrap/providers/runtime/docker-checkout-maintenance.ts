import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import { boundEngineStorageSchema } from "@hitchlet/contracts/internal";
import { sameDockerImageReference } from "@hitchlet/provider-docker";
import type { VerifyNativeCheckoutProvider } from "@hitchlet/inventory";
import type {
  StorageReclaimGrant,
  StorageReclaimOutcome,
} from "@hitchlet/sqlite/checkout-storage";
import type { DockerCheckoutComposition } from "./docker-checkout-runtime.js";
import type { DockerSshConnections } from "./docker-connections.js";
import { runtimeClient } from "./runtime-credentials.js";
type Secrets = { get(ref: string): Promise<string> };

/** Provider-owned native qualification from the actual node's approved cached image, never a consumer path or public pull. */
export function dockerCheckoutMaintenance(
  authority: DockerCheckoutComposition,
  secrets: Secrets,
  ssh: DockerSshConnections,
) {
  async function runtime(
    connectionRevisionId: string,
    configJson: string,
    cleanup = false,
  ) {
    const profile = NodeRuntimeConfigSchema.parse(
      JSON.parse(configJson).runtimeProfile,
    );
    const native = await ssh.forRuntimeRevision(
      connectionRevisionId,
      cleanup,
      undefined,
      profile.runtimeAgent,
    );
    return {
      native,
      client: runtimeClient(
        profile,
        secrets,
        undefined,
        "networkStream" in native ? native.networkStream : undefined,
      ),
    };
  }
  const verifyCheckoutCapabilities: VerifyNativeCheckoutProvider = async (
    target,
    challenge,
  ) => {
    if (
      target.backendKind !== "docker" ||
      target.nativeRuntimeId !== challenge.nativeRuntimeId ||
      !target.engineStorageJson
    )
      return undefined;
    const storage = boundEngineStorageSchema.safeParse(
      JSON.parse(target.engineStorageJson),
    );
    if (!storage.success || storage.data.kind !== "local") return undefined;
    const { native, client } = await runtime(
      target.connectionRevisionId,
      target.configJson,
    );
    const candidates = await authority.db.all<{
      artifact_ref: string;
      content_digest: string;
      architecture: string;
    }>(
      "SELECT a.artifact_ref,a.content_digest,a.architecture FROM image_caches c JOIN image_artifacts a ON a.id=c.image_artifact_id JOIN image_versions v ON v.id=a.image_version_id JOIN images i ON i.id=v.image_id WHERE c.node_id=? AND c.desired_state='present' AND c.observed_state='ready' AND c.digest_verified_at_ms IS NOT NULL AND c.local_ref=a.content_digest AND a.backend_kind='docker' AND a.guest_os='linux' AND a.environment_kind='container' AND v.status='published' AND i.status='active' AND i.owner_consumer_id IS NULL AND json_type(a.requirements_json,'$.containerGroup') IS NULL ORDER BY a.minimum_memory_mib,a.id",
      [target.nodeId],
    );
    for (const a of candidates) {
      const response = await native.transport.send({
        method: "GET",
        path: "images/" + encodeURIComponent(a.artifact_ref) + "/json",
        timeoutMs: 15000,
      });
      if (response.status === 404) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok)
        throw Error("Docker checkout native qualification image lookup failed");
      const image = (await response.json()) as {
        Id?: string;
        Architecture?: string;
        Os?: string;
        RepoDigests?: string[];
      };
      if (
        !image.Id ||
        image.Os !== "linux" ||
        image.Architecture !== a.architecture ||
        !image.RepoDigests?.some((ref) =>
          sameDockerImageReference(ref, a.artifact_ref),
        )
      )
        continue;
      const result = await client.checkoutMaintenance({
        action: "checkout.qualify",
        requestId: randomUUID(),
        installationId: target.installationId,
        runtimeIdentityId: target.runtimeIdentityId,
        nativeEngineId: target.nativeRuntimeId,
        storage: storage.data,
        challenge: { ...challenge, backendKind: "docker" },
        imageId: image.Id,
      });
      if (result.action !== "checkout.qualify")
        throw Error("Docker checkout native qualification receipt mismatch");
      return result.receipt;
    }
    return undefined;
  };
  async function reclaimStorageReplica(
    grant: StorageReclaimGrant,
  ): Promise<StorageReclaimOutcome> {
    if (
      grant.target.kind !== "version" ||
      grant.origin.backendKind !== "docker"
    )
      return { kind: "unsupported" };
    const durable = await authority.db.get<{ grant_json: string }>(
      "SELECT grant_json FROM checkout_storage_native_reclaim_grants WHERE owner_id=? AND grant_id=? AND target_kind='version' AND target_id=? AND replica_id=?",
      [grant.ownerId, grant.grantId, grant.target.id, grant.replicaId],
    );
    if (!durable || !isDeepStrictEqual(JSON.parse(durable.grant_json), grant))
      return { kind: "unknown" };
    const { origin } = grant,
      { identity, saveFence } = origin;
    const observed = await authority.db.get<{
      config_json: string;
      current_revision_id: string;
      native_id: string;
      accepted_contract_json: string;
      details_json: string | null;
      provider_id: string | null;
    }>(
      "SELECT n.config_json,c.current_revision_id,ri.native_id,t.accepted_contract_json,m.details_json,m.provider_id FROM nodes n JOIN runtime_identities ri ON ri.id=n.runtime_identity_id JOIN provider_connections c ON c.id=n.provider_connection_id AND c.runtime_identity_id=ri.id AND c.enabled=1 JOIN provider_connection_revisions rev ON rev.id=c.current_revision_id AND rev.verified_runtime_identity_id=ri.id JOIN tickets t ON t.id=? AND t.consumer_id=? AND t.phase='released' JOIN allocations a ON a.id=? AND a.ticket_id=t.id AND a.runtime_identity_id=ri.id AND a.generation=? AND a.desired_state='absent' AND a.observed_state='absent' AND a.cleanup_status='complete' LEFT JOIN managed_resources m ON m.allocation_id=a.id AND m.generation=a.generation AND m.kind='container' AND m.ownership='owned' AND m.observed_state='absent' JOIN installations i ON i.singleton=1 AND i.installation_id=? WHERE n.id=? AND ri.id=? AND ri.native_id=?",
      [
        saveFence.ticketId,
        grant.ownerId,
        identity.allocationId,
        identity.generation,
        identity.installationId,
        origin.nodeId,
        identity.runtimeIdentityId,
        origin.nativeRuntimeNamespaceId,
      ],
    );
    if (!observed) return { kind: "unknown" };
    const frozen = JSON.parse(observed.accepted_contract_json);
    const storage = boundEngineStorageSchema.safeParse(
      frozen.engineStorage?.[origin.nodeId],
    );
    if (!storage.success || storage.data.kind !== "local")
      return { kind: "unsupported" };
    const plan = await authority.storage.capturePlan(
      grant.ownerId,
      saveFence.operationId,
    );
    const saved = await authority.storage.getSaveReceipt(
      grant.ownerId,
      saveFence.operationId,
    );
    const target = plan.targets.find((x) => x.replicaId === grant.replicaId);
    if (!target || !saved) return { kind: "unknown" };
    const replica = await authority.db.get<{
      evidence_json: string;
      location_ref: string;
    }>(
      "SELECT evidence_json,location_ref FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND id=? AND kind='local'",
      [grant.ownerId, grant.target.id, grant.replicaId],
    );
    if (!replica || replica.location_ref !== grant.locationRef)
      return { kind: "unknown" };
    const evidence = JSON.parse(replica.evidence_json);
    if (
      evidence.replicaId !== grant.replicaId ||
      !isDeepStrictEqual(evidence.releaseAuthority, origin) ||
      typeof evidence.evidenceId !== "string"
    )
      return { kind: "unknown" };
    let system:
      | { imageId: string; parentImageId: string; workloadId: string }
      | undefined;
    if (target.slot.kind === "system") {
      const imageId = grant.locationRef.startsWith("docker-image:")
        ? grant.locationRef.slice("docker-image:".length)
        : undefined;
      const parentImageId = observed.details_json
        ? JSON.parse(observed.details_json).imageId
        : undefined;
      if (
        !imageId ||
        typeof parentImageId !== "string" ||
        !observed.provider_id
      )
        return { kind: "unknown" };
      system = { imageId, parentImageId, workloadId: observed.provider_id };
    }
    const { client } = await runtime(
      observed.current_revision_id,
      observed.config_json,
      true,
    );
    const result = await client.checkoutMaintenance({
      action: "checkout.reclaim",
      requestId: randomUUID(),
      installationId: identity.installationId,
      runtimeIdentityId: identity.runtimeIdentityId,
      nativeEngineId: origin.nativeRuntimeNamespaceId,
      storage: storage.data,
      grantId: grant.grantId,
      fence: saveFence,
      target,
      stopPointId: saved.stopPointId,
      evidenceId: evidence.evidenceId,
      locationRef: grant.locationRef,
      ...(system && { system }),
    });
    return result.action === "checkout.reclaim" && result.absent
      ? { kind: "absent", grant, evidenceId: result.evidenceId }
      : { kind: "unknown" };
  }
  return { verifyCheckoutCapabilities, reclaimStorageReplica };
}
