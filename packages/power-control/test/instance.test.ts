import { expect, it } from "vitest";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
    DevicePowerAction,
    DevicePowerReceipt,
    DevicePowerView,
    InstancePowerAction,
} from "@hitchlet/contracts/admin";
import type { InstancePowerState } from "@hitchlet/environments";
import {
    InstancePower,
    type AllocationPowerTarget,
    type InstanceHostPower,
    type InstancePowerDriver,
    type InstancePowerStore,
    type PendingInstancePower,
} from "../src/index.js";

/**
 * Builds an allocation target fixture.
 * @param id - Allocation identity suffix.
 * @param parent - Parent allocation identity or null.
 * @param overrides - Target fields replaced for a scenario.
 * @returns Complete allocation target.
 */
function makeTarget(
    id: string,
    parent: string | null = null,
    overrides: Partial<AllocationPowerTarget> = {},
): AllocationPowerTarget
{
    return {
        identity: {
            allocationId: id,
            installationId: "controller",
            runtimeIdentityId: "runtime-" + id,
            connectionRevisionId: "original-" + id,
            generation: 1,
            controlVersion: 1,
            operationId: "provision-" + id,
            purpose: "tenant",
        },
        engineId: "engine-" + id,
        nativeIds: [id.repeat(64)],
        contractHash: "hash",
        machineId: "host",
        nodeId: "node-" + id,
        revisionId: "original-" + id,
        controllerEpoch: 1,
        provider: "docker",
        config: "{}",
        observed: "stopped",
        affected: 1,
        protection: null,
        parent,
        ...overrides,
    };
}

/**
 * Builds a host power view fixture.
 * @param overrides - View fields replaced for a scenario.
 * @returns Complete host power view.
 */
function makeHostView(overrides: Partial<DevicePowerView> = {}): DevicePowerView
{
    return {
        connected: false,
        shutdown: false,
        restart: false,
        wake: false,
        forceShutdown: false,
        forceRestart: false,
        restorePower: false,
        protection: null,
        policyStatus: "disabled",
        idleSinceMs: null,
        graceUntilMs: null,
        affectedAllocations: 0,
        ...overrides,
    };
}

/** Recorded binding revalidation. */
interface RevalidateCall
{
    /** Allocation identity. */
    targetId: string;
    /** Action used for the recheck. */
    action: InstancePowerAction;
}

/** Recorded native observation. */
interface ObserveCall
{
    /** Allocation identity. */
    targetId: string;
}

/** Recorded native execution. */
interface ExecuteCall
{
    /** Allocation identity. */
    targetId: string;
    /** Requested action. */
    action: InstancePowerAction;
    /** Connection revision used for execution. */
    revisionId: string;
}

/** Recorded operation closure. */
interface InstanceFinishCall
{
    /** Operation identity. */
    id: string;
    /** Observed closure state or null. */
    state: InstancePowerState | null;
}

/** Recorded physical host power request. */
interface HostRequestCall
{
    /** Machine identity. */
    machineId: string;
    /** Requested host action. */
    action: DevicePowerAction;
    /** Binding observed before the request. */
    expectedBindingId: string | null | undefined;
}

/** In-memory instance power store recording all atomic calls. */
class FakeInstanceStore implements InstancePowerStore
{
    /** Current targets by allocation identity. */
    public readonly targets: Map<string, AllocationPowerTarget> = new Map<string, AllocationPowerTarget>();
    /** Pending operations returned by unresolved. */
    public readonly pending: PendingInstancePower[] = [];
    /** Recorded revalidations. */
    public readonly revalidateCalls: RevalidateCall[] = [];
    /** Recorded operation starts. */
    public readonly beginCalls: string[] = [];
    /** Recorded operation closures. */
    public readonly finishCalls: InstanceFinishCall[] = [];
    /** Recorded expired operation failures. */
    public readonly failCalls: string[] = [];
    /** Optional revalidation failure. */
    public revalidateError: ApplicationError | undefined = undefined;
    /** Optional hook invoked after a closure. */
    public onFinish: ((id: string, state: InstancePowerState | null) => void) | undefined = undefined;

    /**
     * Resolves one allocation target.
     * @param id - Allocation identity.
     * @returns Cloned target fixture.
     */
    public async target(id: string): Promise<AllocationPowerTarget>
    {
        const target: AllocationPowerTarget | undefined = this.targets.get(id);
        if (!target)
        {
            throw new ApplicationError("not_found");
        }
        return structuredClone(target);
    }

    /**
     * Records a binding revalidation.
     * @param target - Current target.
     * @param action - Action under verification.
     */
    public async revalidate(
        target: AllocationPowerTarget,
        action: InstancePowerAction,
    ): Promise<void>
    {
        this.revalidateCalls.push({
            targetId: target.identity.allocationId,
            action,
        });
        if (this.revalidateError)
        {
            throw this.revalidateError;
        }
    }

    /**
     * Records an operation start.
     * @param target - Current target.
     * @param action - Requested action.
     * @returns Operation identity.
     */
    public async begin(
        target: AllocationPowerTarget,
        action: InstancePowerAction,
    ): Promise<string>
    {
        void action;
        this.beginCalls.push(target.identity.allocationId);
        return target.identity.allocationId;
    }

    /**
     * Records an operation closure.
     * @param id - Operation identity.
     * @param state - Observed closure state or null.
     */
    public async finish(
        id: string,
        state: InstancePowerState | null,
    ): Promise<void>
    {
        this.finishCalls.push({ id, state });
        if (this.onFinish)
        {
            this.onFinish(id, state);
        }
    }

    /**
     * Lists unresolved operations.
     * @returns Original pending operations.
     */
    public unresolved(): Promise<PendingInstancePower[]>
    {
        return Promise.resolve(this.pending);
    }

    /**
     * Records an expired unresolved operation.
     * @param id - Operation identity.
     */
    public async fail(id: string): Promise<void>
    {
        this.failCalls.push(id);
    }
}

/** Fake physical host power port recording parent requests. */
class FakeInstanceHost implements InstanceHostPower
{
    /** Whether the physical host can still be woken for demand. */
    public canRestore: boolean = false;
    /** Recorded canRestoreParent calls. */
    public readonly canRestoreCalls: string[] = [];
    /** Queued view responses; the last response repeats. */
    public readonly viewResponses: DevicePowerView[] = [];
    /** Recorded view calls. */
    public readonly viewCalls: string[] = [];
    /** Recorded power requests. */
    public readonly requestCalls: HostRequestCall[] = [];
    /** Receipt returned by host requests. */
    public requestResult: DevicePowerReceipt = {
        action: "wake",
        state: "accepted",
    };

    /**
     * Reports whether the physical host can wake.
     * @param id - Machine identity.
     * @returns Whether demand may wake the host.
     */
    public canRestoreParent(id: string): Promise<boolean>
    {
        this.canRestoreCalls.push(id);
        return Promise.resolve(this.canRestore);
    }

    /**
     * Reads one queued host view.
     * @param id - Machine identity.
     * @returns Current host view.
     */
    public view(id: string): Promise<DevicePowerView>
    {
        this.viewCalls.push(id);
        if (this.viewResponses.length > 1)
        {
            return Promise.resolve(this.viewResponses.shift()!);
        }
        return Promise.resolve(this.viewResponses[0] ?? makeHostView());
    }

    /**
     * Requests one host power action.
     * @param machineId - Machine identity.
     * @param action - Requested host action.
     * @param expectedBindingId - Binding observed before the request.
     * @returns Configured host receipt.
     */
    public request(
        machineId: string,
        action: DevicePowerAction,
        expectedBindingId?: string | null,
    ): Promise<DevicePowerReceipt>
    {
        this.requestCalls.push({ machineId, action, expectedBindingId });
        return Promise.resolve(this.requestResult);
    }
}

/** Native instance driver fake with deterministic verify wrappers. */
class FakeInstanceDriver implements InstancePowerDriver
{
    /** Current native states by allocation identity. */
    public readonly states: Map<string, InstancePowerState> = new Map<string, InstancePowerState>();
    /** Recorded native observations. */
    public readonly observeCalls: ObserveCall[] = [];
    /** Recorded native executions. */
    public readonly executeCalls: ExecuteCall[] = [];
    /** Ordered driver and verify events. */
    public readonly events: string[] = [];
    /** Optional observation behavior replacing the state map. */
    public observeHandler:
        | ((target: AllocationPowerTarget) => Promise<InstancePowerState>)
        | undefined = undefined;
    /** Optional execution behavior replacing the state map. */
    public executeHandler:
        | ((
            target: AllocationPowerTarget,
            action: InstancePowerAction,
        ) => Promise<InstancePowerState>)
        | undefined = undefined;

    /**
     * Reads the configured state for one allocation.
     * @param target - Current allocation binding.
     * @returns Configured native state.
     */
    private stateOf(target: AllocationPowerTarget): InstancePowerState
    {
        return this.states.get(target.identity.allocationId) ?? "stopped";
    }

    /**
     * Observes the native state with before and after verification.
     * @param target - Current allocation binding.
     * @param verify - Binding revalidation callback.
     * @returns Confirmed native state.
     */
    public async observe(
        target: AllocationPowerTarget,
        verify: () => Promise<void>,
    ): Promise<InstancePowerState>
    {
        this.observeCalls.push({ targetId: target.identity.allocationId });
        this.events.push("observe:before");
        await verify();
        this.events.push("observe:native");
        const state: InstancePowerState = this.observeHandler
            ? await this.observeHandler(target)
            : this.stateOf(target);
        this.events.push("observe:after");
        await verify();
        return state;
    }

    /**
     * Executes an action with before and after verification.
     * @param target - Current allocation binding.
     * @param action - Requested native action.
     * @param verify - Binding revalidation callback.
     * @returns Observed state following dispatch.
     */
    public async execute(
        target: AllocationPowerTarget,
        action: InstancePowerAction,
        verify: () => Promise<void>,
    ): Promise<InstancePowerState>
    {
        this.executeCalls.push({
            targetId: target.identity.allocationId,
            action,
            revisionId: target.revisionId,
        });
        this.events.push("execute:before");
        await verify();
        this.events.push("execute:native");
        const state: InstancePowerState = this.executeHandler
            ? await this.executeHandler(target, action)
            : await this.defaultExecute(target, action);
        this.events.push("execute:after");
        await verify();
        return state;
    }

    /**
     * Applies a default action against the state map.
     * @param target - Current allocation binding.
     * @param action - Requested native action.
     * @returns Resulting native state.
     */
    private async defaultExecute(
        target: AllocationPowerTarget,
        action: InstancePowerAction,
    ): Promise<InstancePowerState>
    {
        const state: InstancePowerState =
            action === "shutdown" || action === "forceShutdown"
                ? "stopped"
                : "running";
        this.states.set(target.identity.allocationId, state);
        return state;
    }
}

/** Deterministic instance power harness with no native network access. */
class InstanceHarness
{
    /** Underlying instance store fake. */
    public readonly store: FakeInstanceStore = new FakeInstanceStore();
    /** Physical host power port fake. */
    public readonly host: FakeInstanceHost = new FakeInstanceHost();
    /** Native provider driver fake. */
    public readonly driver: FakeInstanceDriver = new FakeInstanceDriver();
    /** Instance power coordinator under test. */
    public readonly power: InstancePower;
    /** Current deterministic clock value. */
    public now: number = 1_000_000;
    /** Recorded readiness wait durations. */
    public readonly delays: number[] = [];

    /**
     * Creates the complete instance power harness.
     */
    public constructor()
    {
        const wait: (milliseconds: number) => Promise<void> = async (
            milliseconds: number,
        ): Promise<void> =>
        {
            this.delays.push(milliseconds);
            this.now += milliseconds;
        };
        this.power = new InstancePower(
            this.store,
            this.host,
            this.driver,
            (): number => this.now,
            wait,
        );
    }
}

it("wakes the original ancestor, waits for the child engine and uses its current route only once", async () =>
{
    const harness: InstanceHarness = new InstanceHarness();
    const parent: AllocationPowerTarget = makeTarget("a");
    const child: AllocationPowerTarget = makeTarget("b", "a");
    harness.store.targets.set("a", parent);
    harness.store.targets.set("b", child);
    let parentRunning: boolean = false;
    let childPrimed: boolean = false;
    harness.driver.observeHandler = async (
        target: AllocationPowerTarget,
    ): Promise<InstancePowerState> =>
    {
        if (target.identity.allocationId === "a")
        {
            return "stopped";
        }
        if (!parentRunning)
        {
            throw new Error("Parent is stopped");
        }
        if (!childPrimed)
        {
            childPrimed = true;
            const latest: AllocationPowerTarget = harness.store.targets.get("b")!;
            latest.revisionId = "new-route";
            throw new Error("Waiting for engine");
        }
        return "stopped";
    };
    harness.driver.executeHandler = async (
        target: AllocationPowerTarget,
        action: InstancePowerAction,
    ): Promise<InstancePowerState> =>
    {
        const state: InstancePowerState = action === "wake" ? "running" : "stopped";
        if (target.identity.allocationId === "a")
        {
            parentRunning = true;
        }
        harness.driver.states.set(target.identity.allocationId, state);
        return state;
    };
    const viewing: DevicePowerView = await harness.power.view("b");
    expect(viewing).toMatchObject({ connected: false, wake: true });
    expect(harness.driver.executeCalls).toHaveLength(0);
    const receipt: DevicePowerReceipt = await harness.power.request("b", "wake");
    expect(receipt).toEqual({ action: "wake", state: "accepted" });
    expect(harness.host.requestCalls).toHaveLength(0);
    expect(harness.driver.executeCalls.map((call: ExecuteCall): string => call.targetId + ":" + call.action)).toEqual([
        "a:wake",
        "b:wake",
    ]);
    expect(harness.driver.executeCalls[1]?.revisionId).toBe("new-route");
    expect(harness.delays).toEqual([1000]);
    expect(harness.store.finishCalls).toEqual([
        { id: "a", state: "running" },
        { id: "b", state: "running" },
    ]);
});

it("stops before dialing a replacement when the child was reassigned during parent startup", async () =>
{
    const harness: InstanceHarness = new InstanceHarness();
    const child: AllocationPowerTarget = makeTarget("b", "a");
    harness.store.targets.set("a", makeTarget("a"));
    harness.store.targets.set("b", child);
    harness.store.onFinish = (id: string): void =>
    {
        if (id === "a")
        {
            const latest: AllocationPowerTarget = harness.store.targets.get("b")!;
            latest.identity = { ...latest.identity, generation: 2 };
        }
    };
    await expect(harness.power.request("b", "wake")).rejects.toMatchObject({
        code: "conflict",
    });
    expect(harness.driver.executeCalls).toHaveLength(1);
    expect(harness.driver.executeCalls[0]?.targetId).toBe("a");
    expect(harness.store.beginCalls).toEqual(["a"]);
});

it("does not send a native command when revalidation rejects an identity mismatch", async () =>
{
    const harness: InstanceHarness = new InstanceHarness();
    harness.store.targets.set("a", makeTarget("a"));
    harness.store.revalidateError = new ApplicationError("conflict");
    await expect(harness.power.request("a", "wake")).rejects.toMatchObject({
        code: "conflict",
    });
    expect(harness.driver.observeCalls).toHaveLength(1);
    expect(harness.driver.events).toEqual(["observe:before"]);
    expect(harness.driver.executeCalls).toHaveLength(0);
    expect(harness.store.beginCalls).toHaveLength(0);
});

it("blocks interruption for occupied protection while still permitting a wake", async () =>
{
    const blocked: InstanceHarness = new InstanceHarness();
    blocked.driver.states.set("a", "running");
    blocked.store.targets.set(
        "a",
        makeTarget("a", null, { protection: "occupied", observed: "running" }),
    );
    await expect(blocked.power.request("a", "forceShutdown")).rejects.toMatchObject({
        code: "conflict",
    });
    expect(blocked.driver.observeCalls).toHaveLength(0);
    expect(blocked.store.beginCalls).toHaveLength(0);

    const woken: InstanceHarness = new InstanceHarness();
    woken.driver.states.set("a", "stopped");
    woken.store.targets.set(
        "a",
        makeTarget("a", null, { protection: "occupied" }),
    );
    expect(await woken.power.request("a", "wake")).toEqual({
        action: "wake",
        state: "accepted",
    });
    expect(woken.driver.executeCalls[0]?.action).toBe("wake");
});

it("rejects a recursive parent path before any native command", async () =>
{
    const harness: InstanceHarness = new InstanceHarness();
    harness.store.targets.set("a", makeTarget("a", "b"));
    harness.store.targets.set("b", makeTarget("b", "a"));
    await expect(harness.power.request("a", "wake")).rejects.toMatchObject({
        code: "conflict",
    });
    expect(harness.driver.observeCalls).toHaveLength(0);
    expect(harness.store.beginCalls).toHaveLength(0);
});

it.each(["wake", "shutdown", "forceShutdown"] as const)(
    "recovers a partial Docker group with %s without repeating completed actions",
    async (action: InstancePowerAction) =>
    {
        const harness: InstanceHarness = new InstanceHarness();
        const target: AllocationPowerTarget = makeTarget("a", null, {
            nativeIds: ["a".repeat(64), "b".repeat(64)],
            observed: action === "wake" ? "stopped" : "running",
        });
        harness.store.targets.set("a", target);
        const ids: Set<string> = new Set<string>(
            action === "wake" ? [] : target.nativeIds,
        );
        const posts: string[] = [];
        let lostReply: boolean = false;
        const route: string =
            action === "wake"
                ? "start"
                : action === "shutdown"
                    ? "stop?t=-1"
                    : "kill?signal=SIGKILL";
        harness.driver.observeHandler = async (): Promise<InstancePowerState> =>
        {
            if (lostReply)
            {
                throw new Error("engine unavailable");
            }
            if (ids.size === target.nativeIds.length)
            {
                return "running";
            }
            if (ids.size === 0)
            {
                return "stopped";
            }
            return "partial";
        };
        harness.driver.executeHandler = async (
            current: AllocationPowerTarget,
            requested: InstancePowerAction,
        ): Promise<InstancePowerState> =>
        {
            const stopping: boolean =
                requested === "shutdown" || requested === "forceShutdown";
            const list: string[] = stopping
                ? [...current.nativeIds].reverse()
                : [...current.nativeIds];
            for (const id of list)
            {
                const running: boolean = ids.has(id);
                if (
                    (running && requested === "wake") ||
                    (!running && stopping)
                )
                {
                    continue;
                }
                if (!running && requested !== "wake")
                {
                    throw new Error("Cannot restart a stopped container");
                }
                const suffix: string =
                    requested === "wake"
                        ? "start"
                        : requested === "shutdown"
                            ? "stop?t=-1"
                            : "kill?signal=SIGKILL";
                posts.push("containers/" + id + "/" + suffix);
                if (posts.length === 2)
                {
                    lostReply = requested === "wake";
                    throw new Error("lost socket");
                }
                if (requested === "wake")
                {
                    ids.add(id);
                }
                else
                {
                    ids.delete(id);
                }
            }
            const state: InstancePowerState =
                ids.size === 0
                    ? "stopped"
                    : ids.size === target.nativeIds.length
                        ? "running"
                        : "partial";
            if (state !== (stopping ? "stopped" : "running"))
            {
                throw new Error("not confirmed");
            }
            return state;
        };
        await expect(harness.power.request("a", action)).rejects.toMatchObject({
            code: "management_result_unknown",
        });
        if (lostReply)
        {
            expect(harness.store.finishCalls.at(-1)).toEqual({
                id: "a",
                state: null,
            });
            lostReply = false;
            harness.store.pending.push({
                id: "a",
                allocationId: "a",
                action,
                deadlineMs: harness.now + 180000,
                identity: structuredClone(target.identity),
                nativeIds: [...target.nativeIds],
            });
            await harness.power.recover();
        }
        expect(harness.store.finishCalls.at(-1)).toEqual({
            id: "a",
            state: "partial",
        });
        expect(harness.store.failCalls).toHaveLength(0);
        expect(await harness.power.view("a")).toMatchObject({
            policyStatus: "partial",
            shutdown: true,
            wake: true,
            forceShutdown: true,
            restart: false,
            forceRestart: false,
            restorePower: false,
        });
        await expect(harness.power.request("a", "restart")).rejects.toMatchObject({
            code: "conflict",
        });
        await expect(harness.power.request("a", "restorePower")).rejects.toMatchObject({
            code: "execution_mode_unsupported",
        });
        expect(posts).toHaveLength(2);
        expect(await harness.power.request("a", action)).toEqual({
            action,
            state: "accepted",
        });
        const expectedRetry: string =
            action === "wake"
                ? "containers/" + target.nativeIds[1] + "/" + route
                : "containers/" + target.nativeIds[0] + "/" + route;
        expect(posts.slice(2)).toEqual([expectedRetry]);
        expect(ids.size).toBe(action === "wake" ? 2 : 0);
    },
);

it("recovers pending operations read-only, resolves provable outcomes and fails expired blind ones", async () =>
{
    const harness: InstanceHarness = new InstanceHarness();
    const s1: AllocationPowerTarget = makeTarget("s1");
    const s2: AllocationPowerTarget = makeTarget("s2");
    const s3: AllocationPowerTarget = makeTarget("s3");
    const s4: AllocationPowerTarget = makeTarget("s4");
    const s5: AllocationPowerTarget = makeTarget("s5");
    const s6: AllocationPowerTarget = makeTarget("s6");
    harness.store.targets.set("s1", s1);
    harness.store.targets.set("s2", s2);
    harness.store.targets.set("s3", s3);
    harness.store.targets.set("s4", s4);
    harness.store.targets.set("s5", s5);
    harness.store.targets.set("s6", s6);
    harness.driver.states.set("s1", "stopped");
    harness.driver.states.set("s2", "running");
    harness.driver.states.set("s3", "partial");
    harness.driver.states.set("s4", "stopped");
    harness.driver.states.set("s5", "stopped");
    harness.driver.states.set("s6", "running");
    harness.driver.observeHandler = async (
        target: AllocationPowerTarget,
    ): Promise<InstancePowerState> =>
    {
        if (target.identity.allocationId === "s5")
        {
            throw new Error("offline");
        }
        return harness.driver.states.get(target.identity.allocationId) ?? "stopped";
    };
    const deadlinePast: number = harness.now - 1;
    harness.store.pending.push(
        {
            id: "shutdown-op",
            allocationId: "s1",
            action: "shutdown",
            deadlineMs: deadlinePast,
            identity: s1.identity,
            nativeIds: s1.nativeIds,
        },
        {
            id: "restart-open",
            allocationId: "s2",
            action: "restart",
            deadlineMs: harness.now + 1000,
            identity: s2.identity,
            nativeIds: s2.nativeIds,
        },
        {
            id: "restart-expired",
            allocationId: "s2",
            action: "restart",
            deadlineMs: deadlinePast,
            identity: s2.identity,
            nativeIds: s2.nativeIds,
        },
        {
            id: "partial-op",
            allocationId: "s3",
            action: "shutdown",
            deadlineMs: deadlinePast,
            identity: s3.identity,
            nativeIds: s3.nativeIds,
        },
        {
            id: "mismatch-op",
            allocationId: "s4",
            action: "shutdown",
            deadlineMs: deadlinePast,
            identity: { ...s4.identity, generation: 9 },
            nativeIds: s4.nativeIds,
        },
        {
            id: "offline-open",
            allocationId: "s5",
            action: "shutdown",
            deadlineMs: harness.now + 1000,
            identity: s5.identity,
            nativeIds: s5.nativeIds,
        },
        {
            id: "offline-expired",
            allocationId: "s5",
            action: "shutdown",
            deadlineMs: deadlinePast,
            identity: s5.identity,
            nativeIds: s5.nativeIds,
        },
        {
            id: "wake-done",
            allocationId: "s6",
            action: "wake",
            deadlineMs: deadlinePast,
            identity: s6.identity,
            nativeIds: s6.nativeIds,
        },
    );
    await harness.power.recover();
    expect(harness.driver.executeCalls).toHaveLength(0);
    expect(harness.store.finishCalls).toEqual([
        { id: "shutdown-op", state: "stopped" },
        { id: "partial-op", state: "partial" },
        { id: "wake-done", state: "running" },
    ]);
    expect(harness.store.failCalls).toEqual([
        "restart-expired",
        "mismatch-op",
        "offline-expired",
    ]);
    const observed: string[] = harness.driver.observeCalls.map(
        (call: ObserveCall): string => call.targetId,
    );
    expect(observed).not.toContain("s4");
});

it("passes action-scoped revalidation callbacks around native driver calls", async () =>
{
    const harness: InstanceHarness = new InstanceHarness();
    harness.store.targets.set(
        "a",
        makeTarget("a", null, { observed: "running" }),
    );
    harness.driver.states.set("a", "running");
    expect(await harness.power.request("a", "shutdown")).toEqual({
        action: "shutdown",
        state: "accepted",
    });
    expect(harness.driver.events).toEqual([
        "observe:before",
        "observe:native",
        "observe:after",
        "execute:before",
        "execute:native",
        "execute:after",
    ]);
    expect(harness.store.revalidateCalls).toEqual([
        { targetId: "a", action: "wake" },
        { targetId: "a", action: "wake" },
        { targetId: "a", action: "shutdown" },
        { targetId: "a", action: "shutdown" },
    ]);
    expect(harness.store.beginCalls).toEqual(["a"]);
    expect(harness.store.finishCalls).toEqual([{ id: "a", state: "stopped" }]);
});

it("rejects unsupported actions and returns an accepted wake when the instance is already running", async () =>
{
    const restore: InstanceHarness = new InstanceHarness();
    restore.store.targets.set("a", makeTarget("a"));
    await expect(restore.power.request("a", "restorePower")).rejects.toMatchObject({
        code: "execution_mode_unsupported",
    });
    expect(restore.driver.observeCalls).toHaveLength(0);
    expect(restore.store.beginCalls).toHaveLength(0);

    const tart: InstanceHarness = new InstanceHarness();
    tart.store.targets.set("t", makeTarget("t", null, { provider: "tart" }));
    tart.driver.states.set("t", "running");
    await expect(tart.power.request("t", "restart")).rejects.toMatchObject({
        code: "execution_mode_unsupported",
    });
    await expect(tart.power.request("t", "shutdown")).rejects.toMatchObject({
        code: "execution_mode_unsupported",
    });
    expect(tart.driver.executeCalls).toHaveLength(0);
    expect(tart.store.beginCalls).toHaveLength(0);

    const running: InstanceHarness = new InstanceHarness();
    running.store.targets.set("r", makeTarget("r", null, { observed: "running" }));
    running.driver.states.set("r", "running");
    expect(await running.power.request("r", "wake")).toEqual({
        action: "wake",
        state: "accepted",
    });
    expect(running.store.beginCalls).toHaveLength(0);
    expect(running.driver.executeCalls).toHaveLength(0);

    const stoppedTart: InstanceHarness = new InstanceHarness();
    stoppedTart.store.targets.set("w", makeTarget("w", null, { provider: "tart" }));
    stoppedTart.driver.states.set("w", "stopped");
    expect(await stoppedTart.power.request("w", "wake")).toEqual({
        action: "wake",
        state: "accepted",
    });
    expect(stoppedTart.driver.executeCalls[0]?.action).toBe("wake");
});

it("requests the observed physical host binding before waiting for it to connect", async () =>
{
    const harness: InstanceHarness = new InstanceHarness();
    harness.store.targets.set("a", makeTarget("a"));
    harness.host.canRestore = true;
    harness.host.viewResponses.push(
        makeHostView({ bindingId: "old", connected: false }),
        makeHostView({ connected: true }),
    );
    harness.host.requestResult = { action: "wake", state: "accepted" };
    expect(await harness.power.request("a", "wake")).toEqual({
        action: "wake",
        state: "accepted",
    });
    expect(harness.host.requestCalls).toEqual([
        { machineId: "host", action: "wake", expectedBindingId: "old" },
    ]);
    expect(harness.host.viewCalls).toEqual(["host", "host"]);
    expect(harness.driver.executeCalls).toHaveLength(1);
    expect(harness.driver.executeCalls[0]?.action).toBe("wake");

    const rejected: InstanceHarness = new InstanceHarness();
    rejected.store.targets.set("a", makeTarget("a"));
    rejected.host.canRestore = true;
    rejected.host.viewResponses.push(
        makeHostView({ bindingId: "old", connected: false }),
    );
    rejected.host.requestResult = { action: "wake", state: "rejected" };
    expect(await rejected.power.request("a", "wake")).toEqual({
        action: "wake",
        state: "rejected",
    });
    expect(rejected.driver.observeCalls).toHaveLength(0);
    expect(rejected.store.beginCalls).toHaveLength(0);
});
