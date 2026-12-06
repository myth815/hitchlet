import { expect, it } from "vitest";
import { buildProvisionPlan, type ProvisionPlanningFacts } from "../src/provision-planning.js";

const amounts: ProvisionPlanningFacts["compute"]["resources"]["request"] = { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 0 };

/**
 * Builds semantic provision facts for the selected provider mode.
 * @param executionMode - Frozen provider execution mode.
 * @returns Facts for deterministic plan construction.
 */
function facts(executionMode: ProvisionPlanningFacts["executionMode"]): ProvisionPlanningFacts
{
    return {
        executionMode,
        compute: {
            resources: {
                request: amounts,
                limit: amounts,
                isolation: executionMode === "tart" ? "virtual_machine" : "shared_kernel",
                scratchEnforcement: "best_effort",
                accelerators: [],
            },
            artifactId: "artifact",
            artifactRef: "fixture",
            artifactDigest: "sha256:fixture",
            guestOS: "linux",
            architecture: "arm64",
            requirements: {},
        },
        plan: {
            deadlineMs: 10_000,
            runtimeConfig: { executionMode },
            identity: {
                installationId: "installation",
                allocationId: "allocation",
                generation: 1,
                operationId: "operation",
                controlVersion: 1,
                purpose: "tenant",
                runtimeIdentityId: "runtime",
                connectionRevisionId: "connection",
            },
            accessProtocol: "none",
            bootstrap: { mechanism: "fixture", contractVersion: "1", identityReset: true },
            access: {
                accessProtocols: [],
                ports: [],
                account: "fixture",
                allowedSourceCidrs: [],
                discovery: "fixture",
                readiness: "fixture",
            },
        },
        components: {
            boundId: null,
            nodeId: "node",
            selectionHash: "selection",
            network: {
                grantId: "grant",
                revisionId: "network",
                frozenPlatformDenyRevisionId: "deny",
                platformDenyRevisionId: "deny",
                mode: "isolated_bridge",
                ipv6: "disabled",
                allowedEgress: [],
                allowedIngressSourceCidrs: [],
                managementDenyRules: [],
                enforcement: "docker_bridge",
                verificationRequired: false,
            },
            mounts: [],
        },
    };
}

it("builds container and VM plans from semantic facts without persistence rows", () =>
    {
    const container: ReturnType<typeof buildProvisionPlan> = buildProvisionPlan(facts("simulator"));
    const vm: ReturnType<typeof buildProvisionPlan> = buildProvisionPlan(facts("tart"));
    expect(container.artifact).toEqual({ id: "artifact", ref: "fixture", digest: "sha256:fixture" });
    expect(vm.artifact).toEqual({ id: "artifact", ref: "fixture", digest: "sha256:fixture", guestOS: "linux", architecture: "arm64" });
    expect(vm.resolved.contractHash).toMatch(/^[a-f0-9]{64}$/);
});
