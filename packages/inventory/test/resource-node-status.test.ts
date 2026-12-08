import { expect, it } from "vitest";
import { resourceNodeStatus, ResourceNodeStatusSchema, type ResourceNodeStatus } from "@hitchlet/contracts";
import { DockerEngineResourceNode, HostResourceNode, VirtualMachineEngineResourceNode } from "../src/index.js";
import type { EngineNodeFacts } from "../src/resource-node-status.js";

it("requires power evidence before reporting shutdown and treats a stale online observation as uncertain", () =>
{
    const host: (phase: string, observed: string, fresh: boolean) => ResourceNodeStatus =
        (powerLifecycle: string, observedPower: string, observationFresh: boolean): ResourceNodeStatus =>
            new HostResourceNode({ powerLifecycle, observedPower, observationFresh }).status();
    expect(host("off_expected", "off", false)).toMatchObject({ state: null, phase: "shutdown_unconfirmed" });
    expect(host("off_confirmed", "off", false)).toMatchObject({ state: "stopped", phase: "powered_off" });
    expect(host("waking", "unknown", false)).toMatchObject({ state: "initializing", phase: "starting" });
    expect(host("idle", "on", false)).toMatchObject({ state: null, phase: "awaiting_confirmation" });
    expect(host("idle", "on", true)).toMatchObject({ state: "running", phase: "running" });
    expect(new HostResourceNode({
        powerLifecycle: "idle", observedPower: "on", observationFresh: false, localHyperVOnline: true,
    }).status()).toMatchObject({ state: "running", phase: "running" });
    expect(new HostResourceNode({
        powerLifecycle: "shutdown_requested", observedPower: "on", observationFresh: false, localHyperVOnline: true,
    }).status()).toMatchObject({ state: null, phase: "shutting_down" });
});

it("separates engine deployment, confirmed runtime, lost observations, and owner return", () =>
{
    const facts: EngineNodeFacts = { connectionVerified: true, health: "healthy", owner: undefined };
    expect(new VirtualMachineEngineResourceNode(facts).status()).toMatchObject({ kind: "vm_engine", state: "running" });
    expect(new VirtualMachineEngineResourceNode({ ...facts, health: "lost" }).status()).toMatchObject({
        state: null, phase: "awaiting_confirmation",
    });
    expect(new VirtualMachineEngineResourceNode({ ...facts, health: "degraded" }).status()).toMatchObject({
        state: null, phase: "awaiting_confirmation",
    });
    expect(new DockerEngineResourceNode({ ...facts, connectionVerified: false, health: "unknown" }, "running").status())
        .toMatchObject({ kind: "docker_engine", state: "initializing", phase: "deploying" });
    expect(new DockerEngineResourceNode({ ...facts, health: "unknown" }, "failed").status())
        .toMatchObject({ kind: "docker_engine", state: "error", phase: "failed" });
    expect(new DockerEngineResourceNode({ ...facts, owner: resourceNodeStatus("virtual_machine", "released") }).status())
        .toMatchObject({ state: "stopped", phase: "owner_released" });
    expect(ResourceNodeStatusSchema.safeParse({ kind: "host", state: "stopped", phase: "starting" }).success).toBe(false);
});
