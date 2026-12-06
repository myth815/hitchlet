import { describe, expect, it, vi } from "vitest";
import {
    configuredExecutionModes,
    ExecutionProviderDispatcher,
    isExecutionMode,
    type ExecutionMode,
} from "@hitchlet/execution-engine";
import type {
    ExecutionPort,
    ProvisionPlan,
    ResourceJournal,
} from "@hitchlet/execution-contract";

/**
 * Creates the smallest frozen plan needed to exercise dispatch.
 * @param mode - Mode persisted into the plan.
 * @param phase - Optional cleanup phase that remains available during drain.
 * @returns A plan carrying the selected frozen mode.
 */
function plan(
    mode: ExecutionMode,
    phase?: "provision" | "cleanup",
): ProvisionPlan
{
    const amounts: ProvisionPlan["resources"]["request"] =
        { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 0 };
    return {
        deadlineMs: 10_000,
        runtimeConfig: { executionMode: mode },
        identity: {
            installationId: "installation",
            allocationId: "allocation",
            generation: 1,
            operationId: "provision",
            controlVersion: 1,
            purpose: "tenant",
            runtimeIdentityId: "runtime",
            connectionRevisionId: "connection",
        },
        artifact: { id: "artifact", ref: "fixture", digest: "sha256:fixture" },
        resources: {
            request: amounts,
            limit: amounts,
            isolation: "shared_kernel",
            scratchEnforcement: "best_effort",
            accelerators: [],
        },
        resolved: {
            id: "resolved",
            contractHash: "contract",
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
        accessProtocol: "none",
        bootstrap: { mechanism: "fixture", contractVersion: "1", identityReset: true },
        access: {
            accessProtocols: [],
            ports: [],
            account: "fixture",
            allowedSourceCidrs: [],
            discovery: "none",
            readiness: "fixture",
        },
        ...(phase ? { executionPhase: phase } : {}),
    };
}

/** Returns a provider double with observable route methods. */
interface ProviderFixture
{
    /** Implementation registered in the execution dispatcher. */
    readonly execution: ExecutionPort;
    /** Invocation history for read-only inspection. */
    readonly inspect: ReturnType<typeof vi.fn>;
    /** Invocation history for resource creation. */
    readonly create: ReturnType<typeof vi.fn>;
}

/**
 * Creates a small execution provider test double.
 * @returns A provider implementation and its route spies.
 */
function provider(): ProviderFixture
{
    const inspect: ReturnType<typeof vi.fn> = vi.fn(async () => ({
        presence: "unknown" as const,
        reason: "inventory_incomplete" as const,
    }));
    const create: ReturnType<typeof vi.fn> = vi.fn(async () => []);
    const execution: ExecutionPort = {
        create,
        inspect,
        ready: async () =>
        {
            throw new Error("Readiness is not part of this dispatch test");
        },
        revokeStop: async () => undefined,
        destroy: async () => undefined,
    };
    return { execution, inspect, create };
}

describe("execution engine", () =>
{
    it("recognizes registered modes and maps the registered process selection", () =>
    {
        expect(isExecutionMode("hyperv")).toBe(true);
        expect(isExecutionMode("unknown")).toBe(false);
        expect(configuredExecutionModes("registered")).toEqual([
            "portainer",
            "tart",
            "hyperv",
        ]);
    });

    it("routes frozen inspection and restricts new work to enabled adapters", async () =>
    {
        const docker: ProviderFixture = provider();
        const tart: ProviderFixture = provider();
        const dispatcher: ExecutionProviderDispatcher = new ExecutionProviderDispatcher(
            { portainer: docker.execution, tart: tart.execution },
            "portainer",
        );
        const journal: ResourceJournal = { recordCreated: vi.fn() };

        await dispatcher.inspect(plan("tart", "cleanup"));
        expect(() => dispatcher.create(plan("tart", "provision"), journal)).toThrow(
            "New tart execution is disabled",
        );
        await dispatcher.create(plan("portainer", "provision"), journal);

        expect(tart.inspect).toHaveBeenCalledOnce();
        expect(tart.create).not.toHaveBeenCalled();
        expect(docker.create).toHaveBeenCalledOnce();
    });

    it("fails when a frozen provider is no longer registered", () =>
    {
        const docker: ProviderFixture = provider();
        const dispatcher: ExecutionProviderDispatcher = new ExecutionProviderDispatcher(
            { portainer: docker.execution },
        );
        expect(() => dispatcher.inspect(plan("hyperv", "cleanup"))).toThrow(
            "Frozen hyperv execution provider is unavailable",
        );
    });
});
