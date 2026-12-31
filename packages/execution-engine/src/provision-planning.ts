import type { ProvisionPlan } from "@hitchlet/execution-contract";
import { assembleProvisionPlan } from "@hitchlet/environments";
import { planCompute, type ComputeSelection } from "@hitchlet/resources/compute";
import type { ExecutionMode } from "./execution-registry.js";

/** Resolved environment components supplied by the storage/network adapters. */
export interface ProvisionComponentFacts
{
    /** Previously bound contract identifier, or null for first resolution. */
    readonly boundId: string | null;
    /** Selected scheduling node. */
    readonly nodeId: string;
    /** Frozen user selection identity. */
    readonly selectionHash: string;
    /** Provider-facing network contract. */
    readonly network: ProvisionPlan["resolved"]["network"];
    /** Provider-facing mount contract. */
    readonly mounts: ProvisionPlan["resolved"]["mounts"];
    /** Retained checkout or selected checkout provisioning intent. */
    readonly checkout?: NonNullable<ProvisionPlan["resolved"]["checkout"]>;
}

/** Semantic facts required to build a provision plan; no persistence representation leaks here. */
export interface ProvisionPlanningFacts
{
    /** Mode frozen into the accepted allocation. */
    readonly executionMode: ExecutionMode;
    /** Artifact facts and the accepted resource request. */
    readonly compute: Omit<ComputeSelection, "kind">;
    /** Fixed identity and access/bootstrap terms for this operation. */
    readonly plan: Omit<ProvisionPlan, "resolved" | "artifact" | "resources" | "containerGroup">;
    /** Resolved network and storage selections. */
    readonly components: ProvisionComponentFacts;
}

/**
 * Builds the immutable provider plan from accepted allocation facts.
 * @param facts - Decoded and validated semantic inputs from the application adapter.
 * @returns Provision plan with deterministic compute and resolved contract identity.
 */
export function buildProvisionPlan(facts: ProvisionPlanningFacts): ProvisionPlan
{
    const kind: ComputeSelection["kind"] = facts.executionMode === "tart" || facts.executionMode === "hyperv"
        ? "vm"
        : "container";
    const compute: ReturnType<typeof planCompute> = planCompute({ ...facts.compute, kind });
    return assembleProvisionPlan(
        { ...facts.plan, ...compute },
        facts.components,
    );
}
