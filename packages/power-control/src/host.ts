import {
    PowerSettingsViewSchema,
    DevicePowerReceiptSchema,
    DeviceWolRequestSchema,
    DeviceWolReceiptSchema,
    PlugListSchema,
    type DevicePowerAction,
    type DevicePowerReceipt,
    type DevicePowerView,
    type PowerSettings,
    type PowerSettingsUpdate,
    type WolOption,
    type WolRoute,
} from "@hitchlet/contracts/admin";
import {
    ApplicationError,
    notFound,
} from "@hitchlet/contracts/application-errors";
import type { PlugPort } from "@hitchlet/inventory";
import {
    canWakeForDemand,
    evaluateEnergy,
    usesExternalSupply,
    wakeRelays,
    type EnergyDecision,
    type WakePeer,
} from "@hitchlet/maintenance";
import type {
    EnergyOperation,
    EnergySnapshot,
    HostPowerStore,
    PlugRecord,
} from "./ports.js";

const command: string = "device.power";
const sendCommand: string = "device.wol";

/**
 * Checks that only the requesting setup or removal remains pending.
 * @param snapshot - Host and descendant activity at the decision point.
 * @param operationId - Engine operation that requires the reboot.
 * @returns Whether the reboot can proceed without interrupting other work.
 */
export function canRestartForEngine(snapshot: EnergySnapshot, operationId: string): boolean
{
    return !snapshot.descendantProtection && !snapshot.hold && snapshot.allocations === 0 &&
        (!snapshot.work || snapshot.soleOperation === operationId);
}

/** Power settings read view including observed recovery support and relay names. */
export type PowerSettingsView = ReturnType<typeof PowerSettingsViewSchema.parse>;

/** Current outlet list view parsed from the public schema. */
export type PlugList = ReturnType<typeof PlugListSchema.parse>;

/** Result of a relayed WOL command. */
type DeviceWolReceipt = ReturnType<typeof DeviceWolReceiptSchema.parse>;

/** Candidate machine returned by the host power store. */
type HostTargetEntry = Awaited<ReturnType<HostPowerStore["targets"]>>[number];

/** One native command frame sent over a device channel. */
export interface DevicePowerCommand
{
    /** Native command name. */
    readonly type: string;
    /** Request identity. */
    readonly id: string;
}

/** Request options for one command over a device channel. */
export interface DevicePowerCallOptions<T>
{
    /** JSON request payload. */
    readonly request: object;
    /** Maximum accepted response bytes. */
    readonly maxBytes: number;
    /**
     * Parses and validates the native response.
     * @param value - Raw decoded native response.
     * @returns Parsed native response.
     */
    readonly decode: (value: unknown) => T;
    /** Whether the command belongs to cleanup rather than an operation. */
    readonly cleanup?: boolean;
}

/** Authenticated device channel used for OS power and relayed WOL commands. */
export interface DevicePowerChannel
{
    /**
     * Reports readiness of a command set on one enrollment.
     * @param enrollmentId - Device enrollment identity.
     * @param commands - Required native command names.
     * @returns Channel readiness.
     */
    commandState(enrollmentId: string, commands: readonly string[]): "ready" | "offline" | "driver_unavailable";

    /**
     * Sends one command over the authenticated device channel.
     * @param enrollmentId - Device enrollment identity.
     * @param command - Builds the command frame for a request identity.
     * @param signal - Abort and deadline bound.
     * @param options - Request payload, size bound and response decoder.
     * @returns Decoded native response.
     */
    call<T>(
        enrollmentId: string,
        command: (id: string) => DevicePowerCommand,
        signal: AbortSignal,
        options: DevicePowerCallOptions<T>,
    ): Promise<T>;
}

/** Reading obtained from one registered outlet. */
export interface PowerPlugReading
{
    /** Native client bound to the verified outlet. */
    readonly client: PlugPort;
    /** Observed physical switch state. */
    readonly on: boolean;
    /** Whether metering is supported, when observed. */
    readonly metered: boolean | null;
    /** Last observed meter reading in watts. */
    readonly watts: number | null;
}

/** Outlet control subset required by host power coordination. */
export interface PowerPlugController
{
    /**
     * Removes unused outlet credential references.
     */
    cleanup(): Promise<void>;
    /**
     * Lists current outlet views after an administrative change.
     * @returns Current outlet list.
     */
    list(): Promise<PlugList>;
    /**
     * Reads one outlet through its normal route or an independent route.
     * @param plug - Current outlet record.
     * @param independent - Whether the read must avoid the host's route.
     * @param hint - Optional candidate address.
     * @returns Current reading, or nothing when the outlet is unreachable.
     */
    read(plug: PlugRecord, independent: boolean, hint?: string): Promise<PowerPlugReading | null>;
}

/**
 * Sends one wake packet locally without retrying an attempted send.
 * @param route - Target MAC and broadcast endpoint.
 */
export type LocalWolSender = (route: WolRoute) => Promise<void>;

/** Coordinates live host observations, policy, wake routes and supply operations. */
export class HostPower
{
    /** Machines with a dispatch, observation or abandonment in flight. */
    private readonly pending: Set<string> = new Set<string>();
    /** Machines with a manual request currently submitting. */
    private readonly submitting: Set<string> = new Set<string>();
    /** Last meter sample time for each supply binding. */
    private readonly sampled: Map<string, number> = new Map<string, number>();

    /**
     * Connects host power coordination to its storage and native ports.
     * @param store - Durable host facts and atomic power operations.
     * @param channels - Authenticated device command channel.
     * @param plugs - Registered outlet controller.
     * @param wol - Local wake packet sender.
     * @param now - Source of current time for decisions and deadlines.
     */
    public constructor(
        private readonly store: HostPowerStore,
        private readonly channels: DevicePowerChannel,
        private readonly plugs: PowerPlugController,
        private readonly wol: LocalWolSender,
        private readonly now: () => number = Date.now,
    )
    {
    }

    /**
     * Checks whether an allocation may still wake this machine's physical host.
     * @param id - Machine identity.
     * @returns Whether demand may wake the host.
     */
    public async canRestoreParent(id: string): Promise<boolean>
    {
        const snapshot: EnergySnapshot = await this.store.read(id, this.now());
        return (
            !snapshot.retired &&
            canWakeForDemand(
                snapshot.reason,
                snapshot.lifecycle,
                snapshot.settings,
                snapshot.admission,
                snapshot.wakePlan.routes,
            ) &&
            this.describe(snapshot).wake
        );
    }

    /**
     * Reads live machines able to relay a wake packet.
     * @param snapshot - Current target facts and wake plan.
     * @returns Online relays supporting WOL commands.
     */
    private async wakePeers(snapshot: EnergySnapshot): Promise<WakePeer[]>
    {
        if (!snapshot.wakePlan.routes.some((route: WolRoute): boolean => !route.interfaceAddress))
        {
            return [];
        }
        const peers: WakePeer[] = await this.store.wakePeers(snapshot.id, this.now());
        return peers.filter(
            (peer: WakePeer): boolean =>
                this.channels.commandState(peer.enrollmentId, [sendCommand]) === "ready",
        );
    }

    /**
     * Describes one outlet option and its preferred relay.
     * @param option - Target interface option.
     * @param options - All ranked target options.
     * @param routes - Current wake routes.
     * @param peers - Eligible relays.
     * @returns Option decorated with the selected relay name.
     */
    private describeWolOption(
        option: WolOption,
        options: readonly WolOption[],
        routes: readonly WolRoute[],
        peers: readonly WakePeer[],
    ): WolOption
    {
        const route: WolRoute | undefined = routes.find(
            (candidate: WolRoute): boolean =>
                candidate.macAddress === option.macAddress &&
                candidate.broadcastAddress === option.broadcastAddress,
        );
        const relays: ReturnType<typeof wakeRelays> = route
            ? wakeRelays(route, options, peers)
            : [];
        const sender: ReturnType<typeof wakeRelays>[number] | undefined = relays[0];
        return sender ? { ...option, relayName: sender.peer.name } : option;
    }

    /**
     * Reads the current host policy with observed recovery and relay metadata.
     * @param id - Machine identity.
     * @returns Current power settings view.
     */
    public async settings(id: string): Promise<PowerSettingsView>
    {
        const snapshot: EnergySnapshot = await this.store.read(id, this.now());
        const settings: PowerSettings = snapshot.settings;
        const options: WolOption[] = snapshot.wakePlan.options;
        const routes: WolRoute[] = snapshot.wakePlan.routes;
        const peers: WakePeer[] = await this.wakePeers(snapshot);
        const wolOptions: WolOption[] = options.map(
            (option: WolOption): WolOption =>
                this.describeWolOption(option, options, routes, peers),
        );
        return PowerSettingsViewSchema.parse({
            ...settings,
            wolOptions,
            reportedAcRecovery: snapshot.reportedAcRecovery,
        });
    }

    /**
     * Saves a new host policy and returns the read view.
     * @param id - Machine identity.
     * @param input - Submitted policy settings.
     * @returns Saved power settings view.
     */
    public async configure(id: string, input: PowerSettingsUpdate): Promise<PowerSettingsView>
    {
        const snapshot: EnergySnapshot = await this.store.read(id, this.now());
        await this.store.save(snapshot, {
            acRecoveryFallback: input.acRecoveryFallback,
            preference: input.preference,
            energySaving: input.energySaving,
            idleMinutes: input.idleMinutes,
            graceMinutes: input.graceMinutes,
            wol: input.wol,
        });
        return this.settings(id);
    }

    /**
     * Abandons one unresolved outlet operation on the original binding.
     * @param peripheralId - Controller outlet identity.
     * @param bindingId - Original supply binding identity.
     * @param operationId - Outstanding operation identity.
     * @param actor - Authorizing caller identity.
     * @returns Current outlet list after the binding is detached.
     */
    public async abandon(
        peripheralId: string,
        bindingId: string,
        operationId: string,
        actor: string,
    ): Promise<PlugList>
    {
        const plug: PlugRecord = await this.store.getPlug(peripheralId);
        const id: string | null = plug.machineId;
        if (
            !id ||
            plug.pendingOperationId !== operationId ||
            plug.bindingId !== bindingId ||
            this.pending.has(id) ||
            this.submitting.has(id)
        )
        {
            throw new ApplicationError("conflict");
        }
        this.pending.add(id);
        try
        {
            await this.store.abandon(
                id,
                peripheralId,
                bindingId,
                operationId,
                actor,
                this.now(),
            );
            return await this.plugs.list();
        }
        finally
        {
            this.pending.delete(id);
        }
    }

    /**
     * Reads metered power samples for the current binding.
     * @param id - Machine identity.
     * @param since - Earliest sample time in milliseconds.
     * @returns Measurements since the requested time.
     */
    public async samples(
        id: string,
        since: number,
    ): Promise<Awaited<ReturnType<HostPowerStore["samples"]>>>
    {
        return this.store.samples(id, since);
    }

    /**
     * Reads the current host power view.
     * @param id - Machine identity.
     * @returns Current capabilities and policy state.
     */
    public async view(id: string): Promise<DevicePowerView>
    {
        const snapshot: EnergySnapshot = await this.store.read(id, this.now());
        return this.describe(snapshot);
    }

    /**
     * Builds capabilities and policy status from one snapshot.
     * @param snapshot - Current host facts and wake plan.
     * @param dispatch - Whether a claimed operation is being checked.
     * @param confirmedRestart - Explicit administrator confirmation for this shared host engine operation.
     * @returns Current capabilities and policy state.
     */
    private describe(snapshot: EnergySnapshot, dispatch: boolean = false, confirmedRestart: boolean = false): DevicePowerView
    {
        if (snapshot.retired)
        {
            throw notFound();
        }
        const state: "ready" | "offline" | "driver_unavailable" = snapshot.enrollment
            ? this.channels.commandState(snapshot.enrollment, [command])
            : "offline";
        const connected: boolean = state !== "offline" && !snapshot.cutPending;
        const ready: boolean = state === "ready" && snapshot.online;
        const transition: boolean = !!snapshot.transition && !dispatch;
        const free: boolean = !transition && !snapshot.review;
        const interrupt: boolean = free && !snapshot.protection;
        const plug: boolean = snapshot.plug?.status === "verified";
        const decision: EnergyDecision = evaluateEnergy(
            {
                settings: snapshot.settings,
                protection: snapshot.protection,
                available: ready,
                wake: snapshot.wakePlan.routes.length > 0,
                transition,
                busy: snapshot.allocations > 0 || !!snapshot.work,
                hold: !!snapshot.hold,
                bootSeenAtMs: snapshot.bootSeen,
                idleSinceMs: snapshot.idle,
                review: !!snapshot.review,
                stopped: !!snapshot.reason,
            },
            snapshot.now,
        );
        return {
            ...decision,
            connected,
            bindingId: snapshot.binding?.id ?? null,
            shutdown: interrupt && ready,
            restart: free && ready && (!snapshot.protection || confirmedRestart),
            wake:
                free &&
                !connected &&
                (snapshot.wakePlan.routes.length > 0 ||
                    (plug && snapshot.plug?.on === false && snapshot.acPlan.wake)),
            restorePower: free && plug && !connected,
            forceShutdown: interrupt && plug && snapshot.plug?.on === true,
            forceRestart:
                interrupt &&
                plug &&
                snapshot.plug?.on === true &&
                snapshot.acPlan.canRestart(connected && snapshot.online),
            protection: snapshot.protection,
            affectedAllocations: snapshot.allocations,
        };
    }

    /**
     * Records and dispatches one manual host power request.
     * @param machineId - Machine identity.
     * @param action - Requested power action.
     * @param expectedBindingId - Supply binding observed by the caller.
     * @param vmEngineOperationId - Pending VM engine operation whose restart the administrator confirmed.
     * @returns Operation receipt.
     */
    public async request(
        machineId: string,
        action: DevicePowerAction,
        expectedBindingId?: string | null,
        vmEngineOperationId?: string,
    ): Promise<DevicePowerReceipt>
    {
        const snapshot: EnergySnapshot = await this.store.read(machineId, this.now());
        if (
            usesExternalSupply(action) &&
            (snapshot.binding?.id ?? null) !== (expectedBindingId ?? null)
        )
        {
            throw new ApplicationError("conflict");
        }
        if (vmEngineOperationId && (action !== "restart" || snapshot.usage !== "shared" ||
            !canRestartForEngine(snapshot, vmEngineOperationId)))
        {
            throw new ApplicationError("conflict");
        }
        if (!this.describe(snapshot, false, !!vmEngineOperationId)[action])
        {
            throw new ApplicationError("conflict");
        }
        if (this.submitting.has(machineId))
        {
            throw new ApplicationError("conflict");
        }
        this.submitting.add(machineId);
        try
        {
            const id: string = await this.store.begin(snapshot, action, "manual", vmEngineOperationId);
            const op: EnergyOperation | undefined = await this.store.operation(id, this.now());
            if (!op)
            {
                throw new ApplicationError("conflict");
            }
            return await this.run(op);
        }
        finally
        {
            this.submitting.delete(machineId);
        }
    }

    /**
     * Runs one observation and policy pass over all candidate machines.
     */
    public async tick(): Promise<void>
    {
        await this.plugs.cleanup().catch(() => undefined);
        const targets: HostTargetEntry[] = await this.store.targets();
        const results: PromiseSettledResult<void>[] = await Promise.allSettled(
            targets.map(
                (target: HostTargetEntry): Promise<void> => this.tickTarget(target.id),
            ),
        );
        for (const result of results)
        {
            if (result.status === "rejected")
            {
                throw result.reason;
            }
        }
    }

    /**
     * Advances one machine through observation, policy and metering.
     * @param id - Machine identity.
     */
    private async tickTarget(id: string): Promise<void>
    {
        if (this.pending.has(id))
        {
            return;
        }
        const snapshot: EnergySnapshot = await this.store.read(id, this.now());
        if (snapshot.transition)
        {
            const op: EnergyOperation | undefined = await this.store.operation(
                snapshot.transition,
                snapshot.now,
            );
            if (op && !this.pending.has(id) && !this.submitting.has(id))
            {
                if (op.state === "planned")
                {
                    if (op.intent.origin === "manual" || snapshot.retired || op.deadline <= snapshot.now)
                    {
                        await this.store.finish(op, "cancelled", snapshot.now);
                    }
                    else if (op.intent.origin === "vm_engine" &&
                        snapshot.enrollment &&
                        (!snapshot.online || this.channels.commandState(snapshot.enrollment, [command]) === "offline"))
                    {
                        // The device may still be reconnecting after controller recovery.
                        // Only an undispatched operation may wait for the channel.
                        return;
                    }
                    else
                    {
                        await this.run(op);
                    }
                }
                else
                {
                    this.pending.add(id);
                    try
                    {
                        const current: EnergyOperation | undefined = await this.store.operation(
                            op.id,
                            this.now(),
                        );
                        if (current)
                        {
                            await this.observe(snapshot, current);
                        }
                    }
                    finally
                    {
                        this.pending.delete(id);
                    }
                }
            }
        }
        else if (snapshot.retired)
        {
            await this.store.releaseRetiredPlug(id);
        }
        else
        {
            const decision: DevicePowerView = this.describe(snapshot);
            if (decision.policyStatus === "due")
            {
                const operationId: string = await this.store.begin(snapshot, "shutdown", "energy");
                const op: EnergyOperation | undefined = await this.store.operation(
                    operationId,
                    this.now(),
                );
                if (op)
                {
                    await this.run(op);
                }
            }
            else
            {
                await this.store.idle(snapshot, decision.idleSinceMs);
            }
        }
        if (
            snapshot.plug &&
            snapshot.binding &&
            !snapshot.retired &&
            snapshot.now - (this.sampled.get(snapshot.binding.id) ?? -Infinity) >= 15000
        )
        {
            this.sampled.set(snapshot.binding.id, snapshot.now);
            const reading: PowerPlugReading | null = await this.plugs.read(snapshot.plug, false);
            if ((reading?.metered ?? snapshot.plug.metered) !== false)
            {
                await this.store.recordMeter(
                    id,
                    snapshot.binding.id,
                    snapshot.now,
                    reading?.watts ?? null,
                );
            }
        }
    }

    /**
     * Claims and executes one durable operation.
     * @param op - Original durable operation.
     * @returns Operation receipt.
     */
    private async run(op: EnergyOperation): Promise<DevicePowerReceipt>
    {
        const action: DevicePowerAction = op.intent.action;
        const origin: EnergyOperation["intent"]["origin"] = op.intent.origin;
        const rejected: DevicePowerReceipt = { action, state: "rejected" };
        if (this.pending.has(op.machineId))
        {
            return rejected;
        }
        this.pending.add(op.machineId);
        try
        {
            let snapshot: EnergySnapshot = await this.store.read(op.machineId, this.now());
            const confirmedRestart: boolean = origin === "manual" && action === "restart" &&
                !!op.intent.vmEngineOperationId && snapshot.usage === "shared" && snapshot.boot === op.intent.boot;
            const view: DevicePowerView | null = snapshot.retired
                ? null
                : this.describe(snapshot, true, confirmedRestart);
            if (
                !view?.[action] ||
                snapshot.transition !== op.id ||
                op.deadline <= snapshot.now ||
                (origin === "manual" && !!op.intent.vmEngineOperationId && !confirmedRestart) ||
                (op.intent.vmEngineOperationId && !canRestartForEngine(snapshot, op.intent.vmEngineOperationId)) ||
                (origin === "vm_engine" &&
                    (snapshot.usage !== "dedicated" ||
                        snapshot.boot !== op.intent.boot)) ||
                (origin === "energy" && view.policyStatus !== "due") ||
                (origin === "demand" &&
                    (!op.wanted ||
                        !canWakeForDemand(
                            snapshot.reason,
                            snapshot.lifecycle,
                            snapshot.settings,
                            snapshot.admission,
                            snapshot.wakePlan.routes,
                        ))) ||
                (op.intent.bindingId !== undefined &&
                    op.intent.bindingId !== (snapshot.binding?.id ?? null))
            )
            {
                await this.store.finish(op, "cancelled", snapshot.now);
                return rejected;
            }
            let verified: PlugPort | undefined;
            // A socket that was already off must never be turned on by crash recovery.
            if (action === "forceShutdown" || action === "forceRestart")
            {
                const reading: PowerPlugReading | null = snapshot.plug
                    ? await this.plugs.read(snapshot.plug, true)
                    : null;
                verified = reading?.client;
                if (!reading?.on)
                {
                    await this.store.finish(op, "failed", this.now());
                    return rejected;
                }
                const latest: EnergySnapshot = await this.store.read(snapshot.id, this.now());
                if (
                    latest.retired ||
                    !this.describe(latest, true)[action] ||
                    latest.transition !== op.id ||
                    latest.now >= op.deadline ||
                    latest.binding?.id !== snapshot.binding?.id
                )
                {
                    await this.store.finish(op, "cancelled", latest.now);
                    return rejected;
                }
                snapshot = latest;
            }
            if (!(await this.store.dispatch(snapshot, op)))
            {
                await this.store.finish(op, "cancelled", this.now());
                return rejected;
            }
            let accepted: boolean | "cancelled";
            try
            {
                accepted = await this.execute(snapshot, op, verified);
            }
            catch
            {
                await this.store.receipt(op, this.now(), false);
                throw new ApplicationError("management_result_unknown");
            }
            if (accepted !== true)
            {
                await this.store.finish(
                    { ...op, state: "running" },
                    accepted === "cancelled" ? "cancelled" : "failed",
                    this.now(),
                );
                return rejected;
            }
            await this.store.receipt(op, this.now(), true);
            if (
                action === "forceRestart" ||
                action === "forceShutdown" ||
                action === "restorePower"
            )
            {
                const current: EnergyOperation | undefined = await this.store.operation(
                    op.id,
                    this.now(),
                );
                if (current)
                {
                    await this.observe(snapshot, current);
                }
            }
            return { action, state: "accepted" };
        }
        finally
        {
            this.pending.delete(op.machineId);
        }
    }

    /**
     * Checks whether a queued demand wake is still required before sending.
     * @param snapshot - Snapshot captured before the operation started.
     * @param op - Original durable operation.
     * @returns Whether demand still permits waking.
     */
    private async wakeStillNeeded(snapshot: EnergySnapshot, op: EnergyOperation): Promise<boolean>
    {
        const latest: EnergySnapshot = await this.store.read(snapshot.id, this.now());
        return (
            !latest.online &&
            latest.transition === op.id &&
            !latest.review &&
            canWakeForDemand(
                latest.reason,
                latest.lifecycle,
                latest.settings,
                latest.admission,
                latest.wakePlan.routes,
            ) &&
            JSON.stringify(latest.wakePlan.routes) ===
                JSON.stringify(snapshot.wakePlan.routes) &&
            latest.binding?.id === snapshot.binding?.id &&
            this.store.recheckWake(latest, op)
        );
    }

    /**
     * Sends one wake route through a ready relay, falling back only before send.
     * @param snapshot - Original host snapshot and wake plan.
     * @param route - Wake route to dispatch.
     * @param peers - Eligible online relays.
     */
    private async sendWake(
        snapshot: EnergySnapshot,
        route: WolRoute,
        peers: readonly WakePeer[],
    ): Promise<void>
    {
        const signal: AbortSignal = AbortSignal.timeout(8000);
        for (const { peer, nic } of wakeRelays(route, snapshot.wakePlan.options, peers))
        {
            if (
                this.channels.commandState(peer.enrollmentId, [sendCommand]) !== "ready"
            )
            {
                continue;
            }
            const receipt: DeviceWolReceipt = await this.channels.call(
                peer.enrollmentId,
                (id: string): DevicePowerCommand => ({ type: sendCommand, id }),
                signal,
                {
                    request: DeviceWolRequestSchema.parse({
                        macAddress: route.macAddress,
                        interfaceAddress: nic.address,
                        prefix: nic.prefix,
                    }),
                    maxBytes: 128,
                    decode: (value: unknown): DeviceWolReceipt =>
                        DeviceWolReceiptSchema.parse(value),
                },
            );
            if (receipt.state === "sent")
            {
                return;
            }
            // Only 'unavailable' guarantees that no packet was attempted. A lost
            // response must propagate instead of repeating the send on another path.
        }
        signal.throwIfAborted();
        await this.wol(route);
    }

    /**
     * Performs the native action for one claimed operation.
     * @param snapshot - Current host snapshot.
     * @param op - Original durable operation.
     * @param verified - Native outlet client verified before claiming.
     * @returns Accepted state, cancellation or rejection.
     */
    private async execute(
        snapshot: EnergySnapshot,
        op: EnergyOperation,
        verified?: PlugPort,
    ): Promise<boolean | "cancelled">
    {
        const action: DevicePowerAction = op.intent.action;
        if (action === "wake" || action === "restorePower")
        {
            if (snapshot.plug)
            {
                const reading: PowerPlugReading | null = await this.plugs.read(snapshot.plug, true);
                if (reading && !reading.on)
                {
                    const plug: PlugPort = reading.client;
                    if (
                        op.intent.origin === "demand" &&
                        !(await this.wakeStillNeeded(snapshot, op))
                    )
                    {
                        return "cancelled";
                    }
                    await this.store.recordCut(op, this.now());
                    await plug.set(true);
                    if (action === "restorePower")
                    {
                        return true;
                    }
                    if (!(await plug.state()))
                    {
                        return false;
                    }
                    if (snapshot.acPlan.wake)
                    {
                        return true;
                    }
                }
                else if (action === "restorePower")
                {
                    return !!reading;
                }
            }
            if (action === "restorePower" || !snapshot.wakePlan.routes.length)
            {
                return false;
            }
            const peers: WakePeer[] = await this.wakePeers(snapshot);
            if (
                op.intent.origin === "demand" &&
                !(await this.wakeStillNeeded(snapshot, op))
            )
            {
                return "cancelled";
            }
            // All packets belong to this single operation. A local send can only
            // acknowledge dispatch; the device must still reconnect to prove startup.
            const sends: PromiseSettledResult<void>[] = await Promise.allSettled(
                snapshot.wakePlan.routes.map(
                    (route: WolRoute): Promise<void> => this.sendWake(snapshot, route, peers),
                ),
            );
            if (!sends.some((result: PromiseSettledResult<void>): boolean => result.status === "fulfilled"))
            {
                throw new Error("WOL dispatch failed");
            }
            return true;
        }
        if (action === "forceRestart" || action === "forceShutdown")
        {
            if (!verified)
            {
                return false;
            }
            const check: EnergySnapshot = await this.store.read(snapshot.id, this.now());
            if (
                check.protection ||
                check.retired ||
                (action === "forceRestart" &&
                    !this.describe(check, true).forceRestart) ||
                check.transition !== snapshot.transition ||
                check.usage !== snapshot.usage
            )
            {
                return false;
            }
            await verified.set(false);
            return true;
        }
        if (!snapshot.enrollment)
        {
            return false;
        }
        const receipt: DevicePowerReceipt = await this.channels.call(
            snapshot.enrollment,
            (id: string): DevicePowerCommand => ({ type: command, id }),
            AbortSignal.timeout(15000),
            {
                request: {
                    action,
                    ...(snapshot.usage === "shared" && !op.intent.vmEngineOperationId ? { requireVacant: true } : {}),
                },
                maxBytes: 256,
                decode: (value: unknown): DevicePowerReceipt =>
                {
                    const result: DevicePowerReceipt = DevicePowerReceiptSchema.parse(value);
                    if (result.action !== action)
                    {
                        throw new Error("Power receipt mismatch");
                    }
                    return result;
                },
            },
        );
        return receipt.state === "accepted";
    }

    /**
     * Finishes a restored operation from the latest observed online state.
     * @param id - Machine identity.
     * @param op - Original durable operation.
     */
    private async restored(id: string, op: EnergyOperation): Promise<void>
    {
        const latest: EnergySnapshot = await this.store.read(id, this.now());
        return this.store.finish(
            op,
            "succeeded",
            latest.now,
            latest.online ? "online" : "unknown",
        );
    }

    /**
     * Observes one outstanding operation and closes it when readback proves completion.
     * @param snapshot - Snapshot captured for the observation pass.
     * @param op - Original durable operation.
     */
    private async observe(snapshot: EnergySnapshot, op: EnergyOperation): Promise<void>
    {
        const action: DevicePowerAction = op.intent.action;
        const boot: string | null | undefined = op.intent.boot;
        const now: number = this.now();
        if (
            action === "forceRestart" ||
            action === "forceShutdown" ||
            action === "restorePower"
        )
        {
            if (
                !snapshot.plug ||
                snapshot.binding?.id !== op.plugBindingId ||
                snapshot.binding?.deviceId !== op.plugDid
            )
            {
                return;
            }
            const reading: PowerPlugReading | null = await this.plugs.read(snapshot.plug, true);
            if (!reading)
            {
                return;
            }
            const plug: PlugPort = reading.client;
            let on: boolean = reading.on;
            if (action === "restorePower")
            {
                if (on)
                {
                    // Reading an already powered outlet changes no OS state. Preserve
                    // the original reason for a graceful stop and its demand wake route.
                    if (op.stage !== "cut" && snapshot.lifecycle !== "off_confirmed")
                    {
                        return this.store.finish(op, "succeeded", this.now());
                    }
                    return this.restored(snapshot.id, op);
                }
                if (now >= op.deadline)
                {
                    await this.store.finish(op, "failed", now, "off");
                }
                return;
            }
            if (action === "forceShutdown")
            {
                if (!on)
                {
                    return this.store.finish(op, "succeeded", now, "off");
                }
                if (now >= op.deadline)
                {
                    await this.store.finish(
                        op,
                        "failed",
                        now,
                        snapshot.online ? "online" : "unknown",
                    );
                }
                return;
            }
            // Only restore after reading OFF from the originally bound device.
            // No retry ever cuts AC.
            if (!on)
            {
                if (op.stage !== "cut")
                {
                    await this.store.recordCut(op, this.now());
                }
                await plug.set(true);
                on = await plug.state();
                if (!on)
                {
                    return;
                }
            }
            else if (op.stage !== "cut")
            {
                if (
                    (snapshot.boot && snapshot.boot !== boot && snapshot.online) ||
                    now >= op.deadline
                )
                {
                    await this.store.finish(
                        op,
                        snapshot.online && snapshot.boot !== boot ? "succeeded" : "failed",
                        now,
                        snapshot.online ? "online" : "unknown",
                    );
                }
                return;
            }
            return this.restored(snapshot.id, op);
        }
        if (
            snapshot.online &&
            snapshot.seen !== null &&
            snapshot.seen > op.created &&
            (action === "wake" || (snapshot.boot && boot && snapshot.boot !== boot))
        )
        {
            return this.store.finish(op, "succeeded", now, "online");
        }
        if (action === "shutdown" && op.accepted && !snapshot.online)
        {
            return this.store.finish(op, "succeeded", now, "expected");
        }
        if (now >= op.deadline)
        {
            await this.store.finish(
                op,
                "failed",
                now,
                snapshot.online
                    ? "online"
                    : action === "wake" && snapshot.reason
                        ? "expected"
                        : "unknown",
            );
        }
    }
}
