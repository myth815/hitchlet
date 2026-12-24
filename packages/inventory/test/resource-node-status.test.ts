import { expect, it } from "vitest";
import { resourceNodeStatus, ResourceNodeStatusSchema, type ResourceNodeStatus } from "@hitchlet/contracts";
import { acceptsDeviceReport, DockerEngineResourceNode, HostResourceNode, VirtualMachineEngineResourceNode } from "../src/index.js";
import type { EngineNodeFacts, HostNodeFacts } from "../src/resource-node-status.js";

it("requires power evidence before reporting shutdown and treats a stale online observation as uncertain", () =>
{
    const host: (phase: string, observed: string) => ResourceNodeStatus =
        (powerLifecycle: string, observedPower: string): ResourceNodeStatus =>
            new HostResourceNode({ powerLifecycle, observedPower }).status();
    expect(host("off_expected", "off")).toMatchObject({ state: null, phase: "shutdown_unconfirmed" });
    expect(host("off_confirmed", "off")).toMatchObject({ state: "stopped", phase: "powered_off" });
    expect(host("waking", "unknown")).toMatchObject({ state: "initializing", phase: "starting" });
    expect(host("idle", "on")).toMatchObject({ state: null, phase: "awaiting_confirmation" });
    expect(new HostResourceNode({
        powerLifecycle: "idle", observedPower: "on", localHyperVOnline: true,
    }).status()).toMatchObject({ state: "running", phase: "running" });
    expect(new HostResourceNode({
        powerLifecycle: "shutdown_requested", observedPower: "on", localHyperVOnline: true,
    }).status()).toMatchObject({ state: null, phase: "shutting_down" });
});

it("uses current device sync for a Go-registered host without consulting old online observations", () =>
{
    const nowMs: number = 100_000;
    const facts: HostNodeFacts =
    {
        powerLifecycle: "idle",
        observedPower: "unknown",
        deviceSync: { nowMs, lastSeenAtMs: nowMs - 29_999 },
    };
    expect(new HostResourceNode(facts).status()).toMatchObject({ state: "running", phase: "running" });
    expect(new HostResourceNode({ ...facts, observedPower: "off" }).status()).toMatchObject({ phase: "running" });
    expect(new HostResourceNode({
        ...facts, observedPower: "off", powerLifecycle: "off_confirmed",
    }).status()).toMatchObject({ state: "stopped", phase: "powered_off" });
    for (const lastSeenAtMs of [nowMs - 30_000, nowMs + 1, null])
    {
        expect(new HostResourceNode({
            ...facts,
            observedPower: "on",
            localHyperVOnline: true,
            deviceSync: { nowMs, lastSeenAtMs },
        }).status()).toMatchObject({ state: null, phase: "device_unreachable" });
    }
    expect(new HostResourceNode({
        ...facts,
        observedPower: "off",
        powerLifecycle: "off_confirmed",
        deviceSync: { nowMs, lastSeenAtMs: nowMs - 30_000 },
    }).status()).toMatchObject({ state: "stopped", phase: "powered_off" });
    for (const [powerLifecycle, phase] of [
        ["waking", "starting"],
        ["draining", "draining"],
        ["shutdown_requested", "shutting_down"],
        ["off_expected", "shutdown_unconfirmed"],
    ] as const)
    {
        expect(new HostResourceNode({ ...facts, powerLifecycle }).status()).toMatchObject({ phase });
    }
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

it("uses a new connection when no boot identity is available and never revives a known cut boot", () =>
{
    expect(acceptsDeviceReport(100, null, 95, 101, null, false)).toBe(false);
    expect(acceptsDeviceReport(100, null, 95, 101, null, true)).toBe(true);
    expect(acceptsDeviceReport(100, null, 101, 102, null)).toBe(true);
    expect(acceptsDeviceReport(100, "old", 101, 102, "old")).toBe(false);
    expect(acceptsDeviceReport(100, "old", 101, 102, "new")).toBe(true);
});
