import type { Inspection, OwnedResource, ProvisionPlan } from "@hitchlet/execution-contract";

/** Inspection variants that include provider inventory evidence. */
type KnownInspection = Exclude<
    Inspection,
    {
        /** Unknown-inventory discriminator. */
        presence: "unknown";
    }
>;

/**
 * Accepts only complete provider inventory bound to the exact frozen allocation plan.
 * @param plan - Original immutable execution plan.
 * @param inspection - Provider result to validate before application decisions use it.
 * @returns The original result when identity is complete, otherwise an unknown result.
 */
export function validateExecutionInspection(
    plan: ProvisionPlan,
    inspection: Inspection,
): Inspection
{
    if (inspection.presence === "unknown")
    {
        return inspection;
    }
    const evidence: KnownInspection["evidence"] = inspection.evidence;
    const expected: ProvisionPlan["identity"] = plan.identity;
    const identityMatches: (identity: ProvisionPlan["identity"]) => boolean = (identity: ProvisionPlan["identity"]): boolean =>
        identity.installationId === expected.installationId &&
        identity.allocationId === expected.allocationId &&
        identity.generation === expected.generation &&
        identity.operationId === expected.operationId &&
        identity.purpose === expected.purpose &&
        identity.runtimeIdentityId === expected.runtimeIdentityId &&
        identity.connectionRevisionId === expected.connectionRevisionId;
    if (
        evidence.completeness !== "complete" ||
        !identityMatches(evidence.identity) ||
        evidence.identity.controlVersion !== expected.controlVersion ||
        evidence.runtime.runtimeIdentityId !== expected.runtimeIdentityId ||
        evidence.runtime.connectionRevisionId !== expected.connectionRevisionId
    )
    {
        return { presence: "unknown", reason: "inventory_incomplete" };
    }
    if (
        inspection.presence === "present" &&
        inspection.evidence.objects.some(
            (item: OwnedResource) => !identityMatches(item.identity) || item.contractHash !== plan.resolved.contractHash,
        )
    )
    {
        return { presence: "unknown", reason: "inventory_incomplete" };
    }
    return inspection;
}
