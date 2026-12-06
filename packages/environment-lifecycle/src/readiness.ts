import { createHash } from "node:crypto";
import { resourceManifest } from "@hitchlet/environments";
import type { OwnedResource, ProvisionPlan, ReadyReceipt } from "@hitchlet/execution-contract";
import { provisionLimitsMatch } from "@hitchlet/resources/compute";

/**
 * Verifies native readiness against the frozen plan and observed owned resources.
 * @param plan - Immutable identity, image and resource contract.
 * @param objects - Provider inventory observed for this allocation.
 * @param receipt - Readiness evidence supplied by the same provider.
 * @returns Whether the evidence may be committed for this allocation and generation.
 */
export function matchesReadyReceipt(plan: ProvisionPlan, objects: readonly OwnedResource[], receipt: ReadyReceipt): boolean
{
    const identity: ProvisionPlan["identity"] = plan.identity;
    const manifest: ReturnType<typeof resourceManifest> = resourceManifest(plan, objects);
    const ids: string[] = objects.map(readResourceId).sort();
    return (
        receipt.bootstrapComplete === true &&
        receipt.offlineLeaseEnforcement === "unsupported" &&
        receipt.identity.installationId === identity.installationId &&
        receipt.identity.purpose === identity.purpose &&
        receipt.manifestId === manifest.manifestId &&
        receipt.manifestHash === manifest.manifestHash &&
        receipt.identity.allocationId === identity.allocationId &&
        receipt.identity.generation === identity.generation &&
        receipt.identity.operationId === identity.operationId &&
        receipt.identity.controlVersion === identity.controlVersion &&
        receipt.identity.runtimeIdentityId === identity.runtimeIdentityId &&
        receipt.identity.connectionRevisionId === identity.connectionRevisionId &&
        receipt.artifactDigest === plan.artifact.digest &&
        receipt.contractHash === plan.resolved.contractHash &&
        receipt.networkRevisionId === plan.resolved.network.revisionId &&
        receipt.networkContractHash === hashEvidence(plan.resolved.network) &&
        receipt.mountContractHash === hashEvidence(plan.resolved.mounts) &&
        receipt.accessProtocol === plan.accessProtocol &&
        provisionLimitsMatch(plan.resources, receipt.effectiveResources) &&
        ids.length > 0 &&
        new Set<string>(ids).size === ids.length &&
        receipt.objectIds.length === ids.length &&
        receipt.objectIds.every((id: string, index: number): boolean => id === ids[index])
    );
}

/**
 * Reads the stable resource identifier from native evidence.
 * @param resource - Observed resource.
 * @returns Its identifier.
 */
function readResourceId(resource: OwnedResource): string
{
    return resource.id;
}

/**
 * Hashes the frozen evidence in the same JSON order as the provider receipt.
 * @param evidence - Frozen mount or network data.
 * @returns SHA-256 evidence hash.
 */
function hashEvidence(evidence: unknown): string
{
    return createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
}
