import { setTimeout as delay } from "node:timers/promises";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
    DevicePowerAction,
    DevicePowerReceipt,
    DevicePowerView,
    InstancePowerAction,
} from "@hitchlet/contracts/admin";
import {
    instancePowerActions,
    type InstancePowerState,
} from "@hitchlet/environments";
import type {
    AllocationPowerTarget,
    InstancePowerDriver,
    InstancePowerStore,
    PendingInstancePower,
} from "./ports.js";

/** Host power capabilities required when an allocation needs its physical parent. */
export interface InstanceHostPower
{
    /**
     * Checks whether demand may still wake the physical host.
     * @param id - Machine identity.
     * @returns Whether the host may be woken.
     */
    canRestoreParent(id: string): Promise<boolean>;
    /**
     * Reads current host power capabilities and binding.
     * @param id - Machine identity.
     * @returns Current host power view.
     */
    view(id: string): Promise<DevicePowerView>;
    /**
     * Requests one host power action pinned to the observed binding.
     * @param machineId - Machine identity.
     * @param action - Requested host power action.
     * @param expectedBindingId - Supply binding observed before the request.
     * @returns Power operation receipt.
     */
    request(
        machineId: string,
        action: DevicePowerAction,
        expectedBindingId?: string | null,
    ): Promise<DevicePowerReceipt>;
}

/**
 * Waits between read-only readiness probes.
 * @param milliseconds - Wait duration in milliseconds.
 */
async function sleep(milliseconds: number): Promise<void>
{
    await delay(milliseconds);
}

/**
 * Derives the native state proving an action completed.
 * @param action - Requested power action.
 * @returns Expected confirmed state.
 */
function expected(action: string): InstancePowerState
{
    return action === "shutdown" || action === "forceShutdown"
        ? "stopped"
        : "running";
}

/** Coordinates allocation power, parent restoration and read-only recovery. */
export class InstancePower
{
    /** Operations currently executing in this process. */
    private readonly sending: Set<string> = new Set<string>();

    /**
     * Connects instance power coordination to its storage, host and native ports.
     * @param store - Durable allocation facts and power operations.
     * @param host - Host power capabilities used for physical parent restoration.
     * @param driver - Native provider adapter for observation and execution.
     * @param now - Source of current time for deadlines.
     * @param wait - Wait between read-only readiness probes.
     */
    public constructor(
        private readonly store: InstancePowerStore,
        private readonly host: InstanceHostPower,
        private readonly driver: InstancePowerDriver,
        private readonly now: () => number = Date.now,
        private readonly wait: (milliseconds: number) => Promise<void> = sleep,
    )
    {
    }

    /**
     * Builds the revalidation callback passed to native driver operations.
     * @param target - Current allocation binding.
     * @param action - Action about to run, or wake for a read-only inspection.
     * @returns Callback that rechecks the binding before a native call.
     */
    private verify(
        target: AllocationPowerTarget,
        action: InstancePowerAction,
    ): () => Promise<void>
    {
        return (): Promise<void> => this.store.revalidate(target, action);
    }

    /**
     * Observes the current native state through the provider driver.
     * @param target - Current allocation binding.
     * @returns Confirmed native state.
     */
    private observeState(target: AllocationPowerTarget): Promise<InstancePowerState>
    {
        return this.driver.observe(target, this.verify(target, "wake"));
    }

    /**
     * Reads the current allocation power view.
     * @param id - Allocation identity.
     * @returns Current capabilities and observed policy state.
     */
    public async view(id: string): Promise<DevicePowerView>
    {
        const target: AllocationPowerTarget = await this.store.target(id);
        let state: InstancePowerState | undefined;
        try
        {
            state = await this.observeState(target);
        }
        catch
        {
            /* Parent unreachable. Online is not inferred from the last IP. */
        }
        const actions: Record<InstancePowerAction, boolean> = instancePowerActions(
            state,
            target.protection,
            target.provider !== "tart",
        );
        return {
            ...actions,
            connected: !!state,
            wake:
                actions.wake ||
                (!state && (await this.canRestoreAncestor(target))),
            restorePower: false,
            policyStatus: !state
                ? "unavailable"
                : state === "running"
                    ? "disabled"
                    : state,
            affectedAllocations: target.affected,
            protection: target.protection,
            idleSinceMs: null,
            graceUntilMs: null,
        };
    }

    /**
     * Walks parent allocations until one can restart demand.
     * @param target - Allocation binding to inspect.
     * @returns Whether any ancestor allocation or physical host can wake.
     */
    private async canRestoreAncestor(target: AllocationPowerTarget): Promise<boolean>
    {
        const seen: Set<string> = new Set<string>();
        let current: AllocationPowerTarget = target;
        while (!seen.has(current.identity.allocationId))
        {
            seen.add(current.identity.allocationId);
            if (await this.host.canRestoreParent(current.machineId))
            {
                return true;
            }
            if (!current.parent)
            {
                break;
            }
            const parent: AllocationPowerTarget = await this.store.target(current.parent);
            try
            {
                const observed: InstancePowerState = await this.observeState(parent);
                return instancePowerActions(
                    observed,
                    parent.protection,
                    parent.provider !== "tart",
                ).wake;
            }
            catch
            {
                current = parent;
            }
        }
        return false;
    }

    /**
     * Applies one manual allocation power request.
     * @param id - Allocation identity.
     * @param action - Requested power action.
     * @returns Power operation receipt.
     */
    public async request(
        id: string,
        action: DevicePowerAction,
    ): Promise<DevicePowerReceipt>
    {
        if (action === "restorePower")
        {
            throw new ApplicationError("execution_mode_unsupported");
        }
        return this.apply(id, action, new Set<string>(), this.now() + 120000);
    }

    /**
     * Applies an action after ensuring parent availability and identity fences.
     * @param id - Allocation identity.
     * @param action - Requested instance power action.
     * @param path - Allocations already visited in this request.
     * @param until - Latest time permitted for this request.
     * @returns Power operation receipt.
     */
    private async apply(
        id: string,
        action: InstancePowerAction,
        path: Set<string>,
        until: number,
    ): Promise<DevicePowerReceipt>
    {
        if (path.has(id))
        {
            throw new ApplicationError("conflict");
        }
        path.add(id);
        let target: AllocationPowerTarget = await this.store.target(id);
        if (action !== "wake" && target.protection)
        {
            throw new ApplicationError("conflict");
        }
        let waitForEngine: boolean = false;
        if (action === "wake")
        {
            if (target.parent)
            {
                const result: DevicePowerReceipt = await this.apply(
                    target.parent,
                    "wake",
                    path,
                    until,
                );
                if (result.state !== "accepted")
                {
                    return { action, state: "rejected" };
                }
                waitForEngine = true;
            }
            else if (await this.host.canRestoreParent(target.machineId))
            {
                const parent: DevicePowerView = await this.host.view(target.machineId);
                const result: DevicePowerReceipt = await this.host.request(
                    target.machineId,
                    "wake",
                    parent.bindingId,
                );
                if (result.state !== "accepted")
                {
                    return { action, state: "rejected" };
                }
                while (!(await this.host.view(target.machineId)).connected)
                {
                    if (this.now() >= until)
                    {
                        throw new ApplicationError("management_result_unknown");
                    }
                    await this.wait(1000);
                }
                waitForEngine = true;
            }
        }
        let initial: InstancePowerState;
        // Only retry read-only readiness probes. The original reservation, runtime
        // and native resources must still match, even if the connection moved.
        for (;;)
        {
            if (waitForEngine)
            {
                const latest: AllocationPowerTarget = await this.store.target(id);
                if (
                    latest.parent !== target.parent ||
                    latest.machineId !== target.machineId ||
                    latest.engineId !== target.engineId ||
                    latest.contractHash !== target.contractHash ||
                    JSON.stringify(latest.identity) !== JSON.stringify(target.identity) ||
                    JSON.stringify(latest.nativeIds) !== JSON.stringify(target.nativeIds)
                )
                {
                    throw new ApplicationError("conflict");
                }
                target = latest;
            }
            if (this.now() >= until)
            {
                throw new ApplicationError("management_result_unknown");
            }
            try
            {
                initial = await this.observeState(target);
                break;
            }
            catch (error)
            {
                if (!waitForEngine || error instanceof ApplicationError)
                {
                    throw error;
                }
                await this.wait(1000);
            }
        }
        if (this.now() >= until)
        {
            throw new ApplicationError("management_result_unknown");
        }
        if (action === "wake" && initial === "running")
        {
            return { action, state: "accepted" };
        }
        const graceful: boolean = target.provider !== "tart";
        if (!instancePowerActions(initial, target.protection, graceful)[action])
        {
            if (!graceful && (action === "restart" || action === "shutdown"))
            {
                throw new ApplicationError("execution_mode_unsupported");
            }
            throw new ApplicationError("conflict");
        }
        const operation: string = await this.store.begin(target, action);
        this.sending.add(operation);
        try
        {
            const state: InstancePowerState = await this.driver.execute(
                target,
                action,
                this.verify(target, action),
            );
            if (state !== expected(action))
            {
                throw new ApplicationError("management_result_unknown");
            }
            await this.store.finish(operation, state);
            return { action, state: "accepted" };
        }
        catch
        {
            // Make a verified mixed group repairable immediately. If the engine is
            // unreachable, leave the operation open for the read-only recovery pass.
            const partial: boolean =
                target.provider === "docker" &&
                target.nativeIds.length > 1 &&
                (await this.observeState(target).then(
                    (observed: InstancePowerState): boolean => observed === "partial",
                    (): boolean => false,
                ));
            await this.store.finish(operation, partial ? "partial" : null);
            throw new ApplicationError("management_result_unknown");
        }
        finally
        {
            this.sending.delete(operation);
        }
    }

    /**
     * Resolves unresolved operations by native readback without replaying commands.
     */
    public async recover(): Promise<void>
    {
        const operations: PendingInstancePower[] = await this.store.unresolved();
        for (const op of operations)
        {
            if (this.sending.has(op.id))
            {
                continue;
            }
            try
            {
                const target: AllocationPowerTarget = await this.store.target(op.allocationId);
                if (
                    JSON.stringify(op.identity) !== JSON.stringify(target.identity) ||
                    JSON.stringify(op.nativeIds) !== JSON.stringify(target.nativeIds)
                )
                {
                    throw new ApplicationError("conflict");
                }
                const state: InstancePowerState = await this.observeState(target);
                if (state === "partial")
                {
                    await this.store.finish(op.id, state);
                    continue;
                }
                if (
                    state === expected(op.action) &&
                    !["restart", "forceRestart"].includes(op.action)
                )
                {
                    await this.store.finish(op.id, state);
                    continue;
                }
            }
            catch
            {
                /* Retired or offline. No replay. */
            }
            if (op.deadlineMs <= this.now())
            {
                await this.store.fail(op.id);
            }
        }
    }
}
