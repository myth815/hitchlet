import type { HostOs, ResourceKind } from "@hitchlet/contracts";
import type { AcceptedTicketApplication, PlacementDecision, PlacementReservation } from "@hitchlet/contracts/ticket-admission";

/** Immutable version and its references to stored content. */
interface DiskVersion
{
    /** Identity issued by Storage. */
    readonly versionId: string;
    /** The content digests of the version and every parent needed to read it. */
    readonly digests: readonly string[];
}

/** Bootable version and the published guest platform that can start it. */
interface SystemVersion extends DiskVersion
{
    /** Published artifact family authorized by the existing image catalog. */
    readonly imageVersionId: string;
    /** Resource kind declared by the system version. */
    readonly kind: ResourceKind;
    /** Guest system recorded by the image catalog. */
    readonly os: HostOs;
    /** Guest architecture recorded by the image catalog. */
    readonly architecture: "amd64" | "arm64";
}

/** Version selected for one named logical mount. */
interface WorkspaceVersion extends DiskVersion
{
    /** Stable mount identity, independent of native device order. */
    readonly slotId: string;
    /** Name of the logical mount. */
    readonly name: string;
}

/** Durable identity to restore under a new lease. */
interface ExecutionIdentity
{
    /** Retained checkpoint exposed by the Storage receipt. */
    readonly checkpointId: string;
    /** Provider-owned identity of the retained instance. */
    readonly nativeId: string;
    /** Authenticated runtime on which that native identity exists. */
    readonly runtimeIdentityId: string;
}

/** Storage's resolved selection, with no mutable references to aliases or native disk paths. */
export interface EnvironmentDisks
{
    /** Exact Checkout for continuation, when the consumer selected one. */
    readonly checkoutId?: string;
    /** System version, including the user directory. */
    readonly system: SystemVersion;
    /** Workspace versions in their requested logical slots. */
    readonly workspaces: readonly WorkspaceVersion[];
    /** Whether the application permits or requires native execution restore. */
    readonly restoreExecution: "off" | "prefer" | "require";
    /** Original candidate identity when the selected Checkout retained execution. */
    readonly execution?: ExecutionIdentity;
}

/** Unavailable prerequisite or unsupported combination reported by its owner. */
interface PlacementBlocker
{
    /** Whether waiting can make this combination ready. */
    readonly kind: "unsupported" | "waiting";
    /** Reason to show in the shared assessment. */
    readonly reason: string;
}

/** Fenced evidence that a complete combination is ready. */
interface ReadyPlacement
{
    /** A usable candidate that may enter the reservation transaction. */
    readonly kind: "ready";
    /** Opaque reservation evidence issued by the owning domains. */
    readonly fence: string;
}

/** The feasibility of the entire disk, network and requested accelerator combination. */
type PlacementProof = PlacementBlocker | ReadyPlacement;

/** Best known source of one required content digest. */
type DataLocation = "local" | "site" | "remote" | "unknown";

/** Observations from Storage, Capacity and the registered execution implementation. */
export interface EnvironmentPlacementFacts
{
    /** Compatibility and capacity for a new execution from the exact disks. */
    readonly disk: PlacementProof;
    /** A digest is local only after the candidate can use its verified contents. */
    readonly locations: ReadonlyMap<string, Exclude<DataLocation, "unknown">>;
    /** A qualified reservation may stage verified site/remote bytes before delivering a lease. */
    readonly stageAtProvision?: true;
    /** Estimated time to usable disk-based execution, including staging. */
    readonly estimatedRestoreMs?: number;
    /** Evidence about the original retained execution, when available. */
    readonly execution?: ExecutionIdentity & {
        /** Proves the exact attached disk set, network and requested accelerator assignments. */
        readonly proof: PlacementProof;
        /** Estimated time to usable native execution, including lease handoff. */
        readonly estimatedRestoreMs?: number;
    };
}

/** Candidate-specific plan to recheck and bind in the reservation transaction. */
export type EnvironmentPlacementBinding = DiskBinding | ExecutionBinding;

/** Reservation with the verified plan for the selected data or accelerator combination. */
export interface EnvironmentReservation extends PlacementReservation
{
    /** Owner-provided fence to bind inside the reservation transaction. */
    readonly environment?: EnvironmentPlacementBinding;
}

/** Transaction fence for provisioning from the selected disks. */
interface DiskBinding
{
    /** New execution from immutable versions. */
    readonly kind: "disk";
    /** Exact data and capacity reservation observations. */
    readonly fence: string;
}

/** Transaction fence for reusing an exact retained execution. */
interface ExecutionBinding extends ExecutionIdentity
{
    /** Restore on the original authenticated runtime. */
    readonly kind: "execution";
    /** Exact handoff, data and capacity reservation observations. */
    readonly fence: string;
}

/** Ordering evidence independent of a node's power policy. */
interface EnvironmentPreference
{
    /** Whether the proven native execution is preferred. */
    readonly execution: boolean;
    /** Least local dependency in the complete data set. */
    readonly data: DataLocation;
    /** Overall estimated time until ready, or Infinity when unknown. */
    readonly estimatedRestoreMs: number;
}

/** Placement consequences of immutable data and requested execution restore. */
interface EnvironmentAssessment
{
    /** False when the candidate cannot fulfill this combination even at full capacity. */
    readonly supported: boolean;
    /** Reason to leave the candidate unreserved. */
    readonly blocker?: string;
    /** Why the requested native restore cannot run on this target. */
    readonly executionReason?: string;
    /** Exact option eligible for atomic reservation. */
    readonly binding?: EnvironmentPlacementBinding;
    /** Information used to rank this candidate even while data is staged. */
    readonly preference?: EnvironmentPreference;
}

/** Existing candidate decision with an optional resolved data and execution plan. */
export interface CandidateAssessment extends PlacementDecision
{
    /** Evidence for a candidate requiring coordinated data or accelerator placement. */
    readonly environment?: EnvironmentAssessment;
}

const distance: Readonly<Record<DataLocation, number>> = { local: 0, site: 1, remote: 2, unknown: 3 };

/**
 * Identifies placements that require an owner-provided Storage or Capacity binding.
 * @param contract - Frozen resource and checkout request.
 * @param frozen - Internal snapshot with the saved version closure, if selected.
 * @returns Whether placement must use the combined facts and atomic write port.
 */
export function requiresEnvironmentBinding(contract: AcceptedTicketApplication, frozen: Record<string, unknown>): boolean
{
    return frozen.environmentDisks !== undefined || ("checkout" in contract && contract.checkout !== undefined) ||
        contract.resources.accelerators.length > 0;
}

/**
 * Validates and detaches an exact selection before freezing it or reading it back.
 * @param input - Internal Storage response or persisted environment selection.
 * @returns One system and the ordered, uniquely named workspace slots.
 */
export function readEnvironmentDisks(input: unknown): EnvironmentDisks
{
    const selection: Record<string, unknown> = record(input);
    const system: Record<string, unknown> = record(selection.system);
    const { kind, os, architecture }: Record<string, unknown> = system;
    const { restoreExecution }: Record<string, unknown> = selection;
    if ((kind !== "vm" && kind !== "container") || (os !== "linux" && os !== "windows" && os !== "macos") ||
        (architecture !== "amd64" && architecture !== "arm64") ||
        (restoreExecution !== "off" && restoreExecution !== "prefer" && restoreExecution !== "require") ||
        !Array.isArray(selection.workspaces))
    {
        throw new Error("Invalid frozen environment selection");
    }
    const workspaces: WorkspaceVersion[] = Array.from(selection.workspaces, readWorkspace);
    if (new Set<string>(workspaces.map(({ slotId }: WorkspaceVersion): string => slotId)).size !== workspaces.length ||
        new Set<string>(workspaces.map(({ name }: WorkspaceVersion): string => name)).size !== workspaces.length)
    {
        throw new Error("Duplicate workspace slots in the frozen environment selection");
    }
    return {
        ...(selection.checkoutId === undefined ? {} : { checkoutId: identity(selection.checkoutId) }),
        system: { ...readVersion(system), imageVersionId: identity(system.imageVersionId), kind, os, architecture },
        workspaces,
        restoreExecution,
        ...(restoreExecution === "off" || selection.execution === undefined ? {} : { execution: readExecution(selection.execution) }),
    };
}

/**
 * Selects a proven native execution or the original disk combination for this candidate.
 * @param disks - Fixed Storage versions and the requested execution policy.
 * @param facts - Verified compatibility, exact object availability and reservation evidence.
 * @param runtimeIdentityId - Current runtime on the candidate node.
 * @returns Structural fit, current blocker or the plan to bind.
 */
export function assessEnvironmentPlacement(
    disks: EnvironmentDisks | undefined,
    facts: EnvironmentPlacementFacts,
    runtimeIdentityId: string,
): EnvironmentAssessment
{
    const saved: EnvironmentDisks["execution"] = disks?.restoreExecution === "off" ? undefined : disks?.execution;
    const observed: EnvironmentPlacementFacts["execution"] = facts.execution;
    const execution: EnvironmentPlacementFacts["execution"] = saved && observed && saved.checkpointId === observed.checkpointId &&
        saved.runtimeIdentityId === runtimeIdentityId && observed.runtimeIdentityId === runtimeIdentityId && saved.nativeId === observed.nativeId
        ? observed : undefined;
    if (execution?.proof.kind === "ready" && execution.proof.fence.trim())
    {
        return {
            supported: true,
            binding: { kind: "execution", fence: execution.proof.fence, checkpointId: execution.checkpointId, nativeId: execution.nativeId, runtimeIdentityId },
            preference: { execution: true, data: "local", estimatedRestoreMs: estimate(execution.estimatedRestoreMs) },
        };
    }
    const executionReason: string | undefined = disks && disks.restoreExecution !== "off"
        ? restoreUnavailableReason(saved, execution, runtimeIdentityId)
        : undefined;
    const restore: Pick<EnvironmentAssessment, "executionReason"> = executionReason ? { executionReason } : {};
    if (disks?.restoreExecution === "require" || (execution?.proof.kind === "waiting" && facts.disk.kind === "unsupported"))
    {
        return execution?.proof.kind === "waiting"
            ? { supported: true, blocker: execution.proof.reason, ...restore }
            : { supported: false, blocker: "execution_restore_unavailable", ...restore };
    }
    if (facts.disk.kind === "unsupported")
    {
        return { supported: false, blocker: facts.disk.reason, ...restore };
    }
    if (facts.disk.kind === "ready" && !facts.disk.fence.trim())
    {
        return { supported: false, blocker: "environment_placement_unverified" };
    }
    const data: DataLocation = disks ? slowestDependency(disks, facts.locations) : "local";
    const preference: EnvironmentPreference = { execution: false, data, estimatedRestoreMs: estimate(facts.estimatedRestoreMs) };
    if (data !== "local" && !(data !== "unknown" && facts.stageAtProvision && facts.disk.kind === "ready"))
    {
        return { supported: true, blocker: "environment_data_pending", preference, ...restore };
    }
    return facts.disk.kind === "ready"
        ? { supported: true, binding: { kind: "disk", fence: facts.disk.fence }, preference, ...restore }
        : { supported: true, blocker: facts.disk.reason, preference, ...restore };
}

/**
 * Explains an unavailable native restore using the checkpoint and its reported proof.
 * @param saved - Original checkpoint and native identity.
 * @param observed - Current evidence already matched to that identity.
 * @param runtimeIdentityId - Runtime being considered for this placement.
 * @returns A safe reason for requiring restore or choosing the cold path.
 */
function restoreUnavailableReason(saved: EnvironmentDisks["execution"], observed: EnvironmentPlacementFacts["execution"], runtimeIdentityId: string): string
{
    if (!saved)
    {
        return "checkpoint_missing";
    }
    if (saved.runtimeIdentityId !== runtimeIdentityId)
    {
        return "checkpoint_incompatible";
    }
    const reason: string | undefined = observed?.proof.kind === "ready" ? undefined : observed?.proof.reason;
    return reason === "checkpoint_in_use" || reason === "lease_fence_unverified" || reason === "checkpoint_incompatible"
        ? reason : "checkpoint_unverified";
}

/**
 * Orders compatible candidates by native restore, full data locality and restore time.
 * @param left - First assessed candidate.
 * @param right - Second assessed candidate.
 * @returns Sort order, preserving caller order for equal or unobserved placements.
 */
export function compareEnvironmentPlacement(left: CandidateAssessment, right: CandidateAssessment): number
{
    const a: EnvironmentPreference | undefined = left.environment?.preference;
    const b: EnvironmentPreference | undefined = right.environment?.preference;
    if (a === undefined || b === undefined)
    {
        return Number(b !== undefined) - Number(a !== undefined);
    }
    return Number(b.execution) - Number(a.execution) || distance[a.data] - distance[b.data] ||
        (a.estimatedRestoreMs < b.estimatedRestoreMs ? -1 : Number(a.estimatedRestoreMs > b.estimatedRestoreMs));
}

/**
 * Computes whole-environment data locality from every system and workspace parent.
 * @param disks - The fixed system and workspace closures.
 * @param locations - Verified sources for individual digests.
 * @returns The least local dependency across the entire selection.
 */
function slowestDependency(disks: EnvironmentDisks, locations: EnvironmentPlacementFacts["locations"]): DataLocation
{
    let furthest: DataLocation = "local";
    for (const { digests } of [disks.system, ...disks.workspaces])
    {
        for (const digest of digests)
        {
            const location: DataLocation = locations.get(digest) ?? "unknown";
            if (distance[location] > distance[furthest])
            {
                furthest = location;
            }
        }
    }
    return furthest;
}

/**
 * Normalizes an optional restore estimate for stable ordering.
 * @param milliseconds - Estimate for the full environment in milliseconds.
 * @returns Finite measured estimate or an unknown estimate ranked last.
 */
function estimate(milliseconds: number | undefined): number
{
    return milliseconds !== undefined && Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : Infinity;
}

/**
 * Reads one immutable version and its full content closure.
 * @param value - Storage version record.
 * @returns Stable version and deduplicated content digests.
 */
function readVersion(value: Record<string, unknown>): DiskVersion
{
    if (!Array.isArray(value.digests) || !value.digests.length)
    {
        throw new Error("Missing content closure in the frozen environment selection");
    }
    return { versionId: identity(value.versionId), digests: [...new Set<string>(Array.from(value.digests, identity))].sort() };
}

/**
 * Reads one workspace binding by its stable slot identity.
 * @param input - Storage workspace slot record.
 * @returns Slot name and immutable version.
 */
function readWorkspace(input: unknown): WorkspaceVersion
{
    const value: Record<string, unknown> = record(input);
    return { ...readVersion(value), slotId: identity(value.slotId), name: identity(value.name) };
}

/**
 * Reads the exact native execution and its original runtime identity.
 * @param input - Retained execution record authorized by Storage.
 * @returns Identity used by candidate matching and reservation.
 */
function readExecution(input: unknown): ExecutionIdentity
{
    const value: Record<string, unknown> = record(input);
    return { checkpointId: identity(value.checkpointId), nativeId: identity(value.nativeId), runtimeIdentityId: identity(value.runtimeIdentityId) };
}

/**
 * Reads a required identifier.
 * @param value - Identifier from internal storage evidence.
 * @returns Nonempty original identifier.
 */
function identity(value: unknown): string
{
    if (typeof value !== "string" || !value.trim())
    {
        throw new Error("Missing identity in the frozen environment selection");
    }
    return value;
}

/**
 * Reads a persisted object without trusting an unvalidated assertion about its fields.
 * @param value - The value being decoded.
 * @returns The object's fields for validation.
 */
function record(value: unknown): Record<string, unknown>
{
    if (typeof value !== "object" || value === null || Array.isArray(value))
    {
        throw new Error("Invalid frozen environment selection");
    }
    return value as Record<string, unknown>;
}
