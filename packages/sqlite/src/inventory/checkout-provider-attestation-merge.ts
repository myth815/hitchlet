import { ProviderRegistrationSchema } from "@hitchlet/contracts/internal";
import type { Storage } from "../index.js";

/** Ordinary capability qualification and native checkout proof are independent observations.
 * Keep an earlier native proof only when its installation/revision and tested combination remain valid. */
export async function mergeCheckoutProviderAttestation(
  db: Storage,
  nodeId: string,
  nodeVersion: number,
  capability: Readonly<Record<string, unknown>>,
): Promise<Readonly<Record<string, unknown>>> {
  const row = await db.get<{
    capabilities_json: string;
    runtime_identity_id: string;
    current_revision_id: string;
    installation_id: string;
    controller_epoch: bigint;
    verified_epoch: number | bigint | null;
  }>(
    `SELECT n.capabilities_json,n.runtime_identity_id,c.current_revision_id,i.installation_id,i.controller_epoch,
    (SELECT json_extract(a.safe_details_json,'$.controllerEpoch') FROM audit_entries a
      WHERE a.action='node.checkout_provider_verified' AND a.target_id=n.id
        AND json_extract(a.safe_details_json,'$.registrationId')=json_extract(n.capabilities_json,'$.checkoutProviderRegistration.registrationId')
      ORDER BY a.id DESC LIMIT 1) AS verified_epoch
    FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1
      AND c.runtime_identity_id=n.runtime_identity_id
    JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
      AND r.verified_runtime_identity_id=n.runtime_identity_id
    JOIN installations i ON i.singleton=1 WHERE n.id=? AND n.version=?`,
    [nodeId, nodeVersion],
  );
  if (!row) return capability;
  const previous = JSON.parse(row.capabilities_json) as Record<string, unknown>;
  const parsed = ProviderRegistrationSchema.safeParse(
    previous.checkoutProviderRegistration,
  );
  if (
    !parsed.success ||
    parsed.data.engineId !== nodeId ||
    parsed.data.runtimeIdentityId !== row.runtime_identity_id ||
    parsed.data.connectionRevisionId !== row.current_revision_id ||
    parsed.data.identityAuthorityId !== row.installation_id ||
    capability.connectionRevisionId !== row.current_revision_id ||
    row.verified_epoch === null ||
    Number(row.verified_epoch) !== Number(row.controller_epoch)
  )
    return capability;
  // Ordinary proofs may be renewed with new timestamps. A changed native provider version
  // or VM template is not a renewal of the same runtime environment.
  for (const field of [
    "providerVersion",
    "engineId",
    "nativeNamespaceId",
    "dockerVersion",
    "hyperVVersion",
    "tartVersion",
    "templateRef",
    "templateDigest",
  ])
    if (previous[field] !== undefined && previous[field] !== capability[field])
      return capability;
  const contains = (field: string, value: string) =>
    Array.isArray(capability[field]) && capability[field].includes(value);
  const capabilities = parsed.data.capabilities.filter(
    (c) =>
      contains("resourceKinds", c.kind) &&
      contains("architectures", c.architecture) &&
      contains("guestOs", c.guestOs) &&
      (!c.network.enforcePolicy ||
        capability.networkPolicyEnforcement === "verified") &&
      (capability.networkMode === undefined ||
        c.network.isolation ===
          (capability.networkMode === "trusted_nat" ? "trusted" : "isolated")),
  );
  // The empty registration is still an honest observed unsupported result.
  return {
    ...capability,
    checkoutProviderRegistration: { ...parsed.data, capabilities },
  };
}
