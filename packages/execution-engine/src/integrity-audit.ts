/** Native inventory facts plus persisted ownership evidence for one allocation audit. */
export interface IntegrityAuditFacts
{
    /** Provider inventory certainty. */
    readonly presence: "present" | "absent" | "unknown";
    /** Provider reason when inventory could not be established. */
    readonly observationReason?: string;
    /** Provider integrity result when it was able to evaluate a present allocation. */
    /** Provider integrity result when it was able to evaluate a present allocation. */
    readonly integrity?: Readonly<{
        /** Result of the provider's allocation check. */
        state: "healthy" | "lost";
        /** Reason supplied when the provider reports loss. */
        reason?: string;
    }>;
    /** Expected owned resources stored in the allocation receipt. */
    readonly expectedManifest: readonly string[] | undefined;
    /** Owned resources persisted in the resource journal. */
    readonly journalManifest: readonly string[];
    /** Whether every journal row still represents a present resource. */
    readonly journalComplete: boolean;
    /** Owned resources found in the current provider inventory. */
    readonly observedManifest: readonly string[];
}

/** Outcome for the durable integrity-audit cursor. */
export type IntegrityAuditDecision =
    | {
        /** Persisted and observed ownership evidence agree. */
        readonly state: "healthy";
    }
    | {
        /** Evidence is incomplete, so loss cannot be determined. */
        readonly state: "unknown";
        /** Diagnostic explaining why evidence is incomplete. */
        readonly reason: string;
    }
    | {
        /** Provider or ownership evidence confirms loss. */
        readonly state: "lost";
        /** Diagnostic explaining the loss. */
        readonly reason: string;
    };

/**
 * Classifies provider and ownership-journal evidence without changing durable state.
 * @param facts - Provider observation and persisted manifest facts.
 * @returns A healthy, uncertain, or lost result for the application adapter to record.
 */
export function classifyIntegrityAudit(facts: IntegrityAuditFacts): IntegrityAuditDecision
{
    if (facts.presence === "absent")
    {
        return { state: "lost", reason: "RESOURCE_MISSING" };
    }
    if (facts.presence === "unknown")
    {
        return { state: "unknown", reason: facts.observationReason ?? "integrity_observation_failed" };
    }
    if (facts.integrity?.state === "lost")
    {
        return { state: "lost", reason: facts.integrity.reason ?? "RESOURCE_INTEGRITY_LOST" };
    }
    if (facts.integrity?.state !== "healthy")
    {
        return { state: "unknown", reason: "integrity_evidence_incomplete" };
    }
    if (
        facts.expectedManifest === undefined ||
        !facts.journalComplete ||
        !sameManifest(facts.expectedManifest, facts.journalManifest)
    )
    {
        return { state: "unknown", reason: "persisted_resource_manifest_incomplete" };
    }
    if (!sameManifest(facts.expectedManifest, facts.observedManifest))
    {
        const expected: Set<string> = new Set<string>(facts.expectedManifest);
        const ownedOrphans: string[] = facts.observedManifest.filter((resource: string) => !expected.has(resource));
        return {
            state: "lost",
            reason: ownedOrphans.length > 0
                ? `RESOURCE_MANIFEST_DRIFT; ownedOrphans=${ownedOrphans.join(",")}`
                : "RESOURCE_MANIFEST_DRIFT",
        };
    }
    return { state: "healthy" };
}

/** Stable infrastructure identity captured by the successful readiness receipt. */
export interface InfrastructureAuditIdentity
{
    /** Stable native VM identifier captured at publication. */
    readonly vmId: string | undefined;
    /** Guest system UUID captured at publication. */
    readonly guestSystemUuid: string | undefined;
    /** Runtime engine identifier captured at publication. */
    readonly engineId: string | undefined;
}

/** Infrastructure observation facts required to recognize the original VM. */
export interface InfrastructureAuditFacts
{
    /** Provider inventory certainty. */
    readonly presence: "present" | "absent" | "unknown";
    /** Provider reason when inventory could not be established. */
    readonly observationReason?: string;
    /** Provider integrity result for the observed guest. */
    readonly integrity?: Readonly<{
        /** Result of the provider's guest integrity check. */
        state: "healthy" | "lost";
        /** Reason supplied when the provider reports loss. */
        reason?: string;
    }>;
    /** Identity saved by the successful readiness receipt. */
    readonly expectedIdentity: InfrastructureAuditIdentity;
    /** Identity read from the current infrastructure observation. */
    readonly observedIdentity?: InfrastructureAuditIdentity;
    /** Manifest hash saved by the successful readiness receipt. */
    readonly expectedManifestHash: string | undefined;
    /** Manifest hash read from the current infrastructure observation. */
    readonly observedManifestHash?: string;
}

/** Current infrastructure observation and durable diagnostic. */
export interface InfrastructureAuditDecision
{
    /** Observed lifecycle state of the original VM. */
    readonly observed: "running" | "stopped" | "absent" | "unknown";
    /** Durable diagnostic explaining a non-running result. */
    readonly diagnostic: string | null;
}

/**
 * Classifies whether a known infrastructure guest remains the exact published VM.
 * @param facts - Saved identity and current provider observation.
 * @returns Current observed state and its durable diagnostic.
 */
export function classifyInfrastructureAudit(facts: InfrastructureAuditFacts): InfrastructureAuditDecision
{
    if (facts.presence === "absent")
    {
        return { observed: "absent", diagnostic: "native_vm_missing" };
    }
    if (facts.presence === "unknown")
    {
        return { observed: "unknown", diagnostic: facts.observationReason ?? "integrity_observation_failed" };
    }
    if (facts.integrity?.reason === "native_vm_not_running")
    {
        return { observed: "stopped", diagnostic: "native_vm_not_running" };
    }
    if (facts.integrity?.state === "healthy" && facts.observedIdentity)
    {
        const expected: InfrastructureAuditIdentity = facts.expectedIdentity;
        const observed: InfrastructureAuditIdentity = facts.observedIdentity;
        if (
            observed.vmId === expected.vmId &&
            observed.guestSystemUuid === expected.guestSystemUuid &&
            observed.engineId === expected.engineId &&
            facts.observedManifestHash === facts.expectedManifestHash
        )
        {
            return { observed: "running", diagnostic: null };
        }
        return { observed: "unknown", diagnostic: "native_guest_identity_changed" };
    }
    return { observed: "unknown", diagnostic: "integrity_observation_failed" };
}

/**
 * Compares resource manifests by their serialized order and contents.
 * @param left - Expected resource manifest.
 * @param right - Observed resource manifest.
 * @returns Whether both manifests match exactly.
 */
function sameManifest(left: readonly string[], right: readonly string[]): boolean
{
    return JSON.stringify(left) === JSON.stringify(right);
}
