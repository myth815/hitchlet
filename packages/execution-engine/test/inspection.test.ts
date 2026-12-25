import { expect, it } from "vitest";
import type { Inspection, ProvisionPlan } from "@hitchlet/execution-contract";
import { validateExecutionInspection } from "@hitchlet/execution-engine";

const identity: ProvisionPlan["identity"] = {
    installationId: "installation",
    allocationId: "allocation",
    generation: 1,
    operationId: "operation",
    controlVersion: 2,
    purpose: "tenant",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "connection",
};
const plan: ProvisionPlan = {
    identity,
    resolved: { contractHash: "contract" },
} as unknown as ProvisionPlan;
const present: Inspection = {
    presence: "present",
    evidence: {
        completeness: "complete",
        runtime: { runtimeIdentityId: "runtime", connectionRevisionId: "connection" },
        identity,
        objects: [],
    },
};

it("accepts complete inventory for the frozen plan and maps mismatched evidence to unknown", () =>
    {
    expect(validateExecutionInspection(plan, present)).toBe(present);
    expect(validateExecutionInspection(plan, {
        ...present,
        evidence: {
            ...present.evidence,
            identity: { ...identity, controlVersion: 3 },
        },
    })).toEqual({ presence: "unknown", reason: "inventory_incomplete" });
    expect(validateExecutionInspection(plan, {
        ...present,
        evidence: {
            ...present.evidence,
            completeness: "incomplete",
        },
    })).toEqual({ presence: "unknown", reason: "inventory_incomplete" });
});

it("preserves provider unknown observations without upgrading their certainty", () =>
    {
    const unknown: Inspection = { presence: "unknown", reason: "native_inventory_failed" };
    expect(validateExecutionInspection(plan, unknown)).toBe(unknown);
});
