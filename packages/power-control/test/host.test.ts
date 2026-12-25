import { expect, it } from "vitest";
import {
    PowerSettingsSchema,
    type DevicePowerAction,
    type DevicePowerReceipt,
    type DevicePowerView,
    type PowerSettings,
    type WolInterface,
    type WolRoute,
} from "@hitchlet/contracts/admin";
import type { PlugIdentity, PlugPort } from "@hitchlet/inventory";
import {
    planAcRecovery,
    planWakeRoutes,
    type WakePeer,
} from "@hitchlet/maintenance";
import {
    HostPower,
    type DevicePowerCallOptions,
    type DevicePowerChannel,
    type DevicePowerCommand,
    type EnergyOperation,
    type EnergySnapshot,
    type HostPowerStore,
    type LocalWolSender,
    type PlugList,
    type PlugRecord,
    type PowerPlugController,
    type PowerPlugReading,
    type PowerSettingsView,
} from "../src/index.js";

const targetNic: WolInterface = {
    name: "eth0",
    macAddress: "12:34:56:78:90:ab",
    address: "192.168.1.45",
    prefix: 24,
    magic: true,
};
const peerNic: WolInterface = {
    name: "en0",
    macAddress: "02:00:00:00:00:99",
    address: "192.168.1.31",
    prefix: 24,
    magic: false,
    shutdown: false,
};
const automaticRoute: WolRoute = {
    macAddress: targetNic.macAddress,
    broadcastAddress: "192.168.1.255",
};

/**
 * Builds the baseline host snapshot for policy tests.
 * @param now - Deterministic observation time.
 * @returns Complete snapshot with default policy and no binding.
 */
function baseSnapshot(now: number): EnergySnapshot
{
    const settings: PowerSettings = PowerSettingsSchema.parse({});
    return {
        id: "machine-1",
        version: 1,
        epoch: 1,
        admission: "enabled",
        usage: "dedicated",
        enrollment: "enrollment-1",
        seen: now - 1000,
        boot: "boot-1",
        bootSeen: now - 1000,
        cutPending: 0,
        idle: null,
        reason: null,
        lifecycle: "idle",
        review: null,
        reportedAcRecovery: null,
        wolInterfaces: [],
        settings,
        binding: null,
        hosts: [],
        allocations: 0,
        work: 0,
        soleOperation: null,
        hold: 0,
        transition: null,
        retired: 0,
        plug: null,
        wakePlan: planWakeRoutes(settings.wol, []),
        acPlan: planAcRecovery(null, settings.acRecoveryFallback),
        material: "material-1",
        now,
        online: true,
        protection: null,
        descendantProtection: null,
    };
}

/** Recorded command sent over the fake device channel. */
interface ChannelCallRecord
{
    /** Target enrollment identity. */
    enrollmentId: string;
    /** Native command name. */
    type: string;
    /** JSON request payload. */
    request: object;
    /** Response size bound. */
    maxBytes: number;
    /** Cleanup flag. */
    cleanup: boolean;
}

/**
 * Recorded outlet read.
 */
interface PlugReadRecord
{
    /** Outlet peripheral identity. */
    peripheralId: string;
    /** Whether the read used an independent route. */
    independent: boolean;
}

/**
 * Recorded metering sample.
 */
interface MeterCallRecord
{
    /** Machine identity. */
    machineId: string;
    /** Binding identity. */
    bindingId: string;
    /** Observation time. */
    now: number;
    /** Observed watts or unknown. */
    watts: number | null;
}

/**
 * Recorded idle interval write.
 */
interface IdleCallRecord
{
    /** Idle start time or null. */
    since: number | null;
}

/**
 * Recorded operation closure.
 */
interface FinishCallRecord
{
    /** Operation identity. */
    id: string;
    /** Closure state. */
    state: "failed" | "succeeded" | "cancelled";
    /** Closure time. */
    now: number;
    /** Confirmed observation or null. */
    observation: "online" | "off" | "expected" | "unknown" | null;
}

/**
 * Recorded abandonment command.
 */
interface AbandonCallRecord
{
    /** Machine identity. */
    machineId: string;
    /** Outlet peripheral identity. */
    peripheralId: string;
    /** Binding identity. */
    bindingId: string;
    /** Operation identity. */
    operationId: string;
    /** Authorizing caller. */
    actor: string;
    /** Observation time. */
    now: number;
}

/**
 * Recorded metered sample.
 */
interface StoredSample
{
    /** Sample time. */
    atMs: number;
    /** Observed watts or unknown. */
    watts: number | null;
}

/**
 * Candidate machine target.
 */
interface MachineTargetRef
{
    /** Machine identity. */
    id: string;
}

/** Native outlet client with controllable switch state and responses. */
class FakePlug implements PlugPort
{
    /** Observed switch state. */
    public on: boolean;
    /** Whether metering is supported. */
    public metered: boolean | null;
    /** Last observed watts. */
    public watts: number | null;
    /** Whether the outlet is reachable for reads. */
    public reachable: boolean = true;
    /** Recorded target states sent to the outlet. */
    public readonly setCalls: boolean[] = [];
    /** Optional interception replacing default state update. */
    public onSet: ((on: boolean) => Promise<void> | void) | undefined = undefined;
    /** Callback invoked after observed switch state changes. */
    public onChanged: (() => void) | undefined = undefined;

    /**
     * Creates a fake native outlet client.
     * @param on - Initial switch state.
     * @param metered - Whether metering is supported.
     * @param watts - Initial observed watts.
     */
    public constructor(
        on: boolean,
        metered: boolean | null,
        watts: number | null,
    )
    {
        this.on = on;
        this.metered = metered;
        this.watts = watts;
    }

    /**
     * Returns a fixed native identity.
     * @returns Confirmed model and fingerprint.
     */
    public identify(): Promise<PlugIdentity<string>>
    {
        return Promise.resolve({ model: "fake", fingerprint: null });
    }

    /**
     * Reads the current switch state.
     * @returns Whether the outlet is powered.
     */
    public state(): Promise<boolean>
    {
        return Promise.resolve(this.on);
    }

    /**
     * Records and applies a requested switch state.
     * @param on - Desired power state.
     */
    public async set(on: boolean): Promise<void>
    {
        this.setCalls.push(on);
        if (this.onSet)
        {
            await this.onSet(on);
            return;
        }
        this.on = on;
        if (this.onChanged)
        {
            this.onChanged();
        }
    }
}

/** Fake outlet controller with controllable reads and views. */
class FakePlugController implements PowerPlugController
{
    /** Current outlet records by peripheral identity. */
    public readonly records: Map<string, PlugRecord> = new Map<string, PlugRecord>();
    /** Native outlet clients by peripheral identity. */
    public readonly clients: Map<string, FakePlug> = new Map<string, FakePlug>();
    /** Recorded outlet reads. */
    public readonly reads: PlugReadRecord[] = [];
    /** Bound view identity. */
    public bindingId: string | null = null;
    /** Count of cleanup passes. */
    public cleanupCalls: number = 0;
    /** Optional hook invoked before each read. */
    public onRead: ((plug: PlugRecord, independent: boolean) => void) | undefined = undefined;

    /**
     * Runs one credential cleanup pass.
     */
    public async cleanup(): Promise<void>
    {
        this.cleanupCalls++;
    }

    /**
     * Lists current outlet views.
     * @returns Current outlet list.
     */
    public list(): Promise<PlugList>
    {
        return Promise.resolve({
            providers: [],
            plugs: [...this.records.values()].map((record: PlugRecord) =>
            {
                return {
                    peripheralId: record.peripheralId,
                    siteId: record.siteId,
                    provider: record.provider,
                    deviceId: record.deviceId,
                    name: record.name,
                    model: record.model,
                    metered: record.metered,
                    address: record.address,
                    status: record.status,
                    on: record.on,
                    watts: record.watts,
                    lastSeen: record.lastSeen,
                    machineId: record.machineId,
                    machineName: record.machineName,
                    bindingId: record.bindingId,
                    pendingOperationId: record.pendingOperationId,
                    credential: record.secretRef !== null,
                    selectable: true,
                };
            }),
            sites: ["local"],
            bindingId: this.bindingId,
            canChange: true,
        });
    }

    /**
     * Reads one outlet through the fake client and synchronizes its record.
     * @param plug - Current outlet record.
     * @param independent - Whether the read must use an independent route.
     * @returns Current reading or nothing when unreachable.
     */
    public async read(
        plug: PlugRecord,
        independent: boolean,
    ): Promise<PowerPlugReading | null>
    {
        this.reads.push({ peripheralId: plug.peripheralId, independent });
        if (this.onRead)
        {
            this.onRead(plug, independent);
        }
        const client: FakePlug | undefined = this.clients.get(plug.peripheralId);
        if (!client || !client.reachable)
        {
            return null;
        }
        plug.on = client.on;
        plug.watts = client.watts;
        plug.metered = client.metered;
        return {
            client,
            on: client.on,
            metered: client.metered,
            watts: client.watts,
        };
    }

    /**
     * Clears the currently bound outlet view.
     * @param peripheralId - Outlet peripheral identity.
     */
    public releaseBinding(peripheralId: string): void
    {
        const record: PlugRecord | undefined = this.records.get(peripheralId);
        if (record)
        {
            record.machineId = null;
            record.machineName = null;
            record.bindingId = null;
            record.pendingOperationId = null;
        }
        this.bindingId = null;
    }
}

/** Fake device channel with a configurable native response handler. */
class FakePowerChannel implements DevicePowerChannel
{
    /** Channel readiness by enrollment identity. */
    public readonly states: Map<string, "ready" | "offline" | "driver_unavailable"> = new Map<
        string,
        "ready" | "offline" | "driver_unavailable"
    >();
    /** Recorded device commands. */
    public readonly calls: ChannelCallRecord[] = [];
    /** Optional handler returning the raw decoded response or throwing. */
    public callHandler: ((call: ChannelCallRecord) => Promise<unknown> | unknown) | undefined = undefined;

    /**
     * Reports a configured channel state.
     * @param enrollmentId - Device enrollment identity.
     * @returns Channel readiness.
     */
    public commandState(
        enrollmentId: string,
    ): "ready" | "offline" | "driver_unavailable"
    {
        return this.states.get(enrollmentId) ?? "ready";
    }

    /**
     * Records and answers one device command.
     * @param enrollmentId - Device enrollment identity.
     * @param command - Builds the command frame.
     * @param signal - Abort bound, unused by this fake.
     * @param options - Request payload and response decoder.
     * @returns Decoded native response.
     */
    public async call<T>(
        enrollmentId: string,
        command: (id: string) => DevicePowerCommand,
        signal: AbortSignal,
        options: DevicePowerCallOptions<T>,
    ): Promise<T>
    {
        void signal;
        const frame: DevicePowerCommand = command("request-id");
        const call: ChannelCallRecord = {
            enrollmentId,
            type: frame.type,
            request: options.request,
            maxBytes: options.maxBytes,
            cleanup: options.cleanup ?? false,
        };
        this.calls.push(call);
        let value: unknown;
        if (this.callHandler)
        {
            value = await this.callHandler(call);
        }
        else if (options.maxBytes === 128)
        {
            value = { state: "sent" };
        }
        else
        {
            const request: Record<string, unknown> = options.request as Record<string, unknown>;
            value = { action: request.action, state: "accepted" };
        }
        return options.decode(value);
    }
}

/** In-memory host power store preserving durable operation transitions. */
class HostStoreFixture implements HostPowerStore
{
    /** Current mutable host facts. */
    public readonly snapshot: EnergySnapshot;
    /** Durable power operations. */
    public readonly operations: Map<string, EnergyOperation> = new Map<string, EnergyOperation>();
    /** Eligible wake relays. */
    public readonly peers: WakePeer[] = [];
    /** Candidate targets returned by tick. */
    public readonly targetsList: MachineTargetRef[] = [{ id: "machine-1" }];
    /** Registered outlet records. */
    public readonly plugRecords: Map<string, PlugRecord> = new Map<string, PlugRecord>();
    /** Recorded metering writes. */
    public readonly meterCalls: MeterCallRecord[] = [];
    /** Recorded idle writes. */
    public readonly idleCalls: IdleCallRecord[] = [];
    /** Recorded operation closures. */
    public readonly finishCalls: FinishCallRecord[] = [];
    /** Recorded abandonments. */
    public readonly abandonCalls: AbandonCallRecord[] = [];
    /** Recorded cut writes. */
    public readonly recordCutCalls: string[] = [];
    /** Recorded retirement releases. */
    public readonly releaseRetiredCalls: string[] = [];
    /** Recorded metered samples. */
    public readonly samplesList: StoredSample[] = [];
    /** Saved policy settings. */
    public readonly savedSettings: PowerSettings[] = [];
    /** Hook invoked after an abandonment. */
    public afterAbandon:
        | ((machineId: string, peripheralId: string, bindingId: string) => void)
        | undefined = undefined;
    /** Next operation sequence number. */
    private operationCounter: number = 0;

    /**
     * Creates a fake host store.
     * @param now - Initial observation time.
     */
    public constructor(now: number)
    {
        this.snapshot = baseSnapshot(now);
    }

    /**
     * Finds the active power operation for a machine.
     * @param id - Machine identity.
     * @returns Active operation, if any.
     */
    private activeOperation(id: string): EnergyOperation | undefined
    {
        for (const operation of this.operations.values())
        {
            if (
                operation.machineId === id &&
                ["planned", "running", "unknown"].includes(operation.state)
            )
            {
                return operation;
            }
        }
        return undefined;
    }

    /**
     * Reads current host facts with derived plans.
     * @param id - Machine identity.
     * @param now - Observation time.
     * @returns Current snapshot.
     */
    public read(id: string, now: number): Promise<EnergySnapshot>
    {
        void id;
        const snapshot: EnergySnapshot = this.snapshot;
        const active: EnergyOperation | undefined = this.activeOperation(snapshot.id);
        const settings: PowerSettings = snapshot.settings;
        return Promise.resolve({
            ...snapshot,
            transition: active ? active.id : null,
            wakePlan: planWakeRoutes(settings.wol, snapshot.wolInterfaces ?? []),
            acPlan: planAcRecovery(
                snapshot.reportedAcRecovery,
                settings.acRecoveryFallback,
            ),
            now,
            material: String(snapshot.version),
        });
    }

    /**
     * Returns configured wake relays.
     * @param targetId - Target machine identity.
     * @param now - Observation time.
     * @returns Eligible relays.
     */
    public wakePeers(targetId: string, now: number): Promise<WakePeer[]>
    {
        void targetId;
        void now;
        return Promise.resolve(this.peers);
    }

    /**
     * Lists machines to inspect.
     * @returns Candidate machines.
     */
    public targets(): Promise<MachineTargetRef[]>
    {
        return Promise.resolve(this.targetsList);
    }

    /**
     * Saves policy settings.
     * @param snapshot - Original snapshot.
     * @param settings - New policy settings.
     */
    public save(snapshot: EnergySnapshot, settings: PowerSettings): Promise<void>
    {
        void snapshot;
        this.savedSettings.push(settings);
        const previous: PowerSettings = this.snapshot.settings;
        this.snapshot.settings = settings;
        this.snapshot.version++;
        this.snapshot.idle =
            previous.energySaving && settings.energySaving
                ? this.snapshot.idle
                : null;
        return Promise.resolve();
    }

    /**
     * Abandons one named outlet operation.
     * @param machineId - Machine identity.
     * @param peripheralId - Outlet peripheral identity.
     * @param bindingId - Binding identity.
     * @param operationId - Operation identity.
     * @param actor - Authorizing caller.
     * @param now - Observation time.
     */
    public abandon(
        machineId: string,
        peripheralId: string,
        bindingId: string,
        operationId: string,
        actor: string,
        now: number,
    ): Promise<void>
    {
        this.abandonCalls.push({
            machineId,
            peripheralId,
            bindingId,
            operationId,
            actor,
            now,
        });
        const operation: EnergyOperation | undefined = this.operations.get(operationId);
        if (
            operation &&
            ["running", "unknown"].includes(operation.state) &&
            operation.plugBindingId === bindingId
        )
        {
            operation.state = "cancelled";
        }
        if (this.snapshot.binding?.id === bindingId)
        {
            this.snapshot.binding = null;
            this.snapshot.plug = null;
        }
        this.snapshot.lifecycle = "unknown";
        this.snapshot.reason = null;
        this.snapshot.cutPending = 0;
        this.snapshot.idle = null;
        if (this.afterAbandon)
        {
            this.afterAbandon(machineId, peripheralId, bindingId);
        }
        return Promise.resolve();
    }

    /**
     * Records an idle interval change.
     * @param snapshot - Original snapshot.
     * @param since - Idle start or null.
     */
    public idle(snapshot: EnergySnapshot, since: number | null): Promise<void>
    {
        void snapshot;
        this.idleCalls.push({ since });
        this.snapshot.idle = since;
        return Promise.resolve();
    }

    /**
     * Creates a preliminary operation.
     * @param snapshot - Original snapshot.
     * @param action - Requested action.
     * @param origin - Originating caller.
     * @returns Operation identity.
     */
    public begin(
        snapshot: EnergySnapshot,
        action: DevicePowerAction,
        origin: "manual" | "energy",
    ): Promise<string>
    {
        this.operationCounter++;
        const id: string = "op-" + this.operationCounter;
        const intent: EnergyOperation["intent"] = {
            action,
            origin,
            boot: snapshot.boot,
            ...(action === "wake" ||
            action === "forceShutdown" ||
            action === "forceRestart" ||
            action === "restorePower"
                ? { bindingId: snapshot.binding?.id ?? null }
                : {}),
        };
        this.operations.set(id, {
            id,
            machineId: snapshot.id,
            state: "planned",
            intent,
            deadline: snapshot.now + 120000,
            created: snapshot.now,
            accepted: false,
            wanted: true,
            stage: null,
            plugBindingId: null,
            plugDid: null,
        });
        return Promise.resolve(id);
    }

    /**
     * Reads one active operation.
     * @param id - Operation identity.
     * @param now - Observation time.
     * @returns Active operation, if any.
     */
    public operation(
        id: string,
        now: number,
    ): Promise<EnergyOperation | undefined>
    {
        void now;
        const operation: EnergyOperation | undefined = this.operations.get(id);
        if (!operation || !["planned", "running", "unknown"].includes(operation.state))
        {
            return Promise.resolve(undefined);
        }
        return Promise.resolve({ ...operation });
    }

    /**
     * Claims a preliminary operation for dispatch.
     * @param snapshot - Original snapshot.
     * @param operation - Original operation.
     * @returns Whether the claim succeeded.
     */
    public dispatch(
        snapshot: EnergySnapshot,
        operation: EnergyOperation,
    ): Promise<boolean>
    {
        const stored: EnergyOperation | undefined = this.operations.get(operation.id);
        if (!stored || stored.state !== "planned")
        {
            return Promise.resolve(false);
        }
        stored.state = "running";
        stored.stage = operation.intent.action === "forceRestart" ? "restore" : "submitted";
        if (
            operation.intent.action === "wake" ||
            operation.intent.action === "forceShutdown" ||
            operation.intent.action === "forceRestart" ||
            operation.intent.action === "restorePower"
        )
        {
            stored.plugBindingId = snapshot.binding?.id ?? null;
            stored.plugDid = snapshot.binding?.deviceId ?? null;
        }
        return Promise.resolve(true);
    }

    /**
     * Rechecks demand wake dispatch.
     * @param snapshot - Original snapshot.
     * @param operation - Original operation.
     * @returns Whether the wake may proceed.
     */
    public recheckWake(
        snapshot: EnergySnapshot,
        operation: EnergyOperation,
    ): Promise<boolean>
    {
        void snapshot;
        const stored: EnergyOperation | undefined = this.operations.get(operation.id);
        return Promise.resolve(stored?.state === "running");
    }

    /**
     * Records a committed supply cut.
     * @param operation - Original operation.
     * @param now - Observation time.
     */
    public recordCut(operation: EnergyOperation, now: number): Promise<void>
    {
        const stored: EnergyOperation | undefined = this.operations.get(operation.id);
        if (stored)
        {
            stored.stage = "cut";
        }
        this.recordCutCalls.push(operation.id);
        this.snapshot.cutPending = 1;
        this.snapshot.seen = null;
        this.snapshot.online = false;
        void now;
        return Promise.resolve();
    }

    /**
     * Records native command acceptance.
     * @param operation - Original operation.
     * @param now - Observation time.
     * @param accepted - Whether the native command was acknowledged.
     */
    public receipt(
        operation: EnergyOperation,
        now: number,
        accepted: boolean,
    ): Promise<void>
    {
        const stored: EnergyOperation | undefined = this.operations.get(operation.id);
        if (stored)
        {
            stored.state = "unknown";
            stored.accepted = accepted;
        }
        if (operation.intent.action !== "restorePower")
        {
            this.snapshot.lifecycle =
                operation.intent.action === "wake"
                    ? "waking"
                    : "shutdown_requested";
        }
        void now;
        return Promise.resolve();
    }

    /**
     * Closes an operation and applies its observation.
     * @param operation - Original operation.
     * @param state - Closure state.
     * @param now - Closure time.
     * @param observation - Confirmed observation.
     */
    public finish(
        operation: EnergyOperation,
        state: "failed" | "succeeded" | "cancelled",
        now: number,
        observation?: "online" | "off" | "expected" | "unknown",
    ): Promise<void>
    {
        const stored: EnergyOperation | undefined = this.operations.get(operation.id);
        if (stored)
        {
            stored.state = state;
        }
        this.finishCalls.push({
            id: operation.id,
            state,
            now,
            observation: observation ?? null,
        });
        if (observation)
        {
            const stop: boolean = observation === "off" || observation === "expected";
            this.snapshot.lifecycle =
                observation === "off"
                    ? "off_confirmed"
                    : observation === "expected"
                        ? "off_expected"
                        : observation === "online"
                            ? "idle"
                            : "unknown";
            this.snapshot.reason = stop
                ? operation.intent.origin === "manual"
                    ? "manual"
                    : "energy"
                : null;
            this.snapshot.idle = null;
            if (observation === "off")
            {
                this.snapshot.cutPending = 1;
                this.snapshot.seen = null;
                this.snapshot.online = false;
            }
            else if (observation === "online")
            {
                this.snapshot.cutPending = 0;
                this.snapshot.online = true;
            }
            else if (observation === "expected")
            {
                this.snapshot.online = false;
            }
        }
        return Promise.resolve();
    }

    /**
     * Records a metering sample.
     * @param machineId - Machine identity.
     * @param bindingId - Binding identity.
     * @param now - Observation time.
     * @param watts - Observed watts or unknown.
     */
    public recordMeter(
        machineId: string,
        bindingId: string,
        now: number,
        watts: number | null,
    ): Promise<void>
    {
        this.meterCalls.push({ machineId, bindingId, now, watts });
        this.samplesList.push({ atMs: now, watts });
        return Promise.resolve();
    }

    /**
     * Reads metered samples since a time.
     * @param id - Machine identity.
     * @param since - Earliest sample time.
     * @returns Samples in observation order.
     */
    public samples(id: string, since: number): Promise<StoredSample[]>
    {
        void id;
        return Promise.resolve(
            this.samplesList.filter((sample: StoredSample): boolean => sample.atMs >= since),
        );
    }

    /**
     * Reads one outlet record with derived binding and pending operation.
     * @param peripheralId - Outlet peripheral identity.
     * @returns Current outlet record.
     */
    public getPlug(peripheralId: string): Promise<PlugRecord>
    {
        const base: PlugRecord | undefined = this.plugRecords.get(peripheralId);
        if (!base)
        {
            throw new Error("not_found");
        }
        const binding: EnergySnapshot["binding"] = this.snapshot.binding;
        const current: EnergySnapshot["binding"] =
            binding?.peripheralId === peripheralId ? binding : null;
        let pendingOperationId: string | null = null;
        for (const operation of this.operations.values())
        {
            if (
                current &&
                operation.machineId === this.snapshot.id &&
                ["running", "unknown"].includes(operation.state) &&
                operation.plugBindingId === current.id &&
                (operation.intent.action !== "wake" || operation.state === "running")
            )
            {
                pendingOperationId = operation.id;
                break;
            }
        }
        return Promise.resolve({
            ...base,
            machineId: current ? this.snapshot.id : null,
            machineName: current ? "host" : null,
            bindingId: current?.id ?? null,
            pendingOperationId,
        });
    }

    /**
     * Releases a retired machine's binding.
     * @param machineId - Machine identity.
     */
    public releaseRetiredPlug(machineId: string): Promise<void>
    {
        this.releaseRetiredCalls.push(machineId);
        this.snapshot.binding = null;
        this.snapshot.plug = null;
        return Promise.resolve();
    }
}

/** Attached outlet fixture with its record, binding and native client. */
interface AttachedPlug
{
    /** Current outlet record. */
    plug: PlugRecord;
    /** Current binding identity. */
    bindingId: string;
    /** Native outlet client. */
    client: FakePlug;
}

/** Deterministic host power harness with no network or database. */
class HostHarness
{
    /** Underlying host store fake. */
    public readonly store: HostStoreFixture;
    /** Outlet controller fake. */
    public readonly plugs: FakePlugController;
    /** Device channel fake. */
    public readonly channel: FakePowerChannel;
    /** Host power coordinator under test. */
    public readonly power: HostPower;
    /** Recorded local wake sends. */
    public readonly wolCalls: WolRoute[] = [];
    /** Optional interception replacing local wake send. */
    public wolHandler: ((route: WolRoute) => Promise<void> | void) | undefined = undefined;
    /** Current deterministic clock value. */
    public now: number = 1_000_000;

    /**
     * Creates the complete host power harness.
     */
    public constructor()
    {
        this.store = new HostStoreFixture(this.now);
        this.plugs = new FakePlugController();
        this.channel = new FakePowerChannel();
        const wol: LocalWolSender = async (route: WolRoute): Promise<void> =>
        {
            this.wolCalls.push(route);
            if (this.wolHandler)
            {
                await this.wolHandler(route);
            }
        };
        this.power = new HostPower(
            this.store,
            this.channel,
            this.plugs,
            wol,
            (): number => this.now,
        );
        this.store.afterAbandon = (
            machineId: string,
            peripheralId: string,
            bindingId: string,
        ): void =>
        {
            void machineId;
            void bindingId;
            this.plugs.releaseBinding(peripheralId);
        };
    }

    /**
     * Advances the deterministic clock.
     * @param milliseconds - Elapsed milliseconds.
     */
    public advance(milliseconds: number): void
    {
        this.now += milliseconds;
    }

    /**
     * Creates and binds one outlet to the harness machine.
     * @param on - Initial outlet state.
     * @returns Attached outlet fixture.
     */
    public attachPlug(on: boolean): AttachedPlug
    {
        const peripheralId: string = "plug-1";
        const bindingId: string = "binding-1";
        const deviceId: string = "device-1";
        const plug: PlugRecord = {
            peripheralId,
            siteId: "local",
            provider: "test",
            deviceId,
            name: "plug",
            model: "fake",
            metered: true,
            address: "192.0.2.10",
            status: "verified",
            on,
            watts: 0,
            lastSeen: this.now,
            machineId: this.store.snapshot.id,
            machineName: "host",
            bindingId,
            pendingOperationId: null,
            secretRef: "secret:plug",
            fingerprint: "fingerprint",
            revision: 1,
        };
        const client: FakePlug = new FakePlug(on, true, 0);
        client.onChanged = (): void =>
        {
            plug.on = client.on;
            plug.watts = client.watts;
            plug.metered = client.metered;
        };
        this.store.snapshot.plug = plug;
        this.store.snapshot.binding = { id: bindingId, peripheralId, deviceId };
        this.store.plugRecords.set(peripheralId, plug);
        this.plugs.records.set(peripheralId, plug);
        this.plugs.clients.set(peripheralId, client);
        this.plugs.bindingId = bindingId;
        return { plug, bindingId, client };
    }
}

/**
 * Creates a harness with automatic WOL and one ready relay.
 * @returns Configured harness for relay scenarios.
 */
function relayHarness(): HostHarness
{
    const harness: HostHarness = new HostHarness();
    harness.store.snapshot.settings = PowerSettingsSchema.parse({
        wol: { mode: "auto" },
    });
    harness.store.snapshot.wolInterfaces = [targetNic];
    harness.store.snapshot.online = false;
    harness.store.snapshot.seen = harness.now - 31000;
    harness.channel.states.set("enrollment-1", "offline");
    harness.store.peers.push({
        machineId: "peer-1",
        enrollmentId: "peer-enrollment",
        name: "Studio",
        energySaving: true,
        interfaces: [peerNic],
    });
    return harness;
}

it("limits a confirmed shared engine restart to the selected host's login", async () =>
{
    const harness: HostHarness = new HostHarness();
    const snapshot: EnergySnapshot = harness.store.snapshot;
    snapshot.usage = "shared";
    snapshot.protection = "occupied";
    snapshot.work = 1;
    snapshot.soleOperation = "setup";
    const confirm: () => Promise<DevicePowerReceipt> = (): Promise<DevicePowerReceipt> =>
        harness.power.request(snapshot.id, "restart", undefined, "setup");
    for (const protection of ["occupied", "unknown"] as const)
    {
        snapshot.descendantProtection = protection;
        await expect(confirm()).rejects.toMatchObject({ code: "conflict" });
    }
    snapshot.descendantProtection = null;
    snapshot.allocations = 1;
    await expect(confirm()).rejects.toMatchObject({ code: "conflict" });
    expect(harness.store.operations.size).toBe(0);
    expect(harness.channel.calls).toHaveLength(0);
});

it("times grace and idle independently and blocks interruption for occupied or unknown login", async () =>
{
    const harness: HostHarness = new HostHarness();
    harness.store.snapshot.settings = PowerSettingsSchema.parse({
        energySaving: true,
        idleMinutes: 1,
        graceMinutes: 5,
        wol: { mode: "auto" },
    });
    harness.store.snapshot.usage = "shared";
    harness.store.snapshot.wolInterfaces = [targetNic];
    harness.store.snapshot.bootSeen = harness.now - 1000;
    harness.store.snapshot.seen = harness.now - 1000;
    harness.store.snapshot.online = true;
    harness.store.snapshot.protection = "occupied";
    const occupied: DevicePowerView = await harness.power.view("machine-1");
    expect(occupied.policyStatus).toBe("login");
    expect(occupied.shutdown).toBe(false);
    await expect(harness.power.request("machine-1", "restart")).rejects.toMatchObject({
        code: "conflict",
    });
    harness.store.snapshot.protection = "unknown";
    expect((await harness.power.view("machine-1")).policyStatus).toBe("login");
    await expect(harness.power.request("machine-1", "shutdown")).rejects.toMatchObject({
        code: "conflict",
    });
    expect(harness.channel.calls).toHaveLength(0);
    expect(harness.store.operations.size).toBe(0);
    harness.store.snapshot.protection = null;
    await harness.power.tick();
    expect(harness.store.idleCalls.at(-1)?.since).toBe(harness.now);
    const grace: DevicePowerView = await harness.power.view("machine-1");
    expect(grace.policyStatus).toBe("grace");
    expect(grace.graceUntilMs).toBe(harness.store.snapshot.bootSeen! + 300000);
    harness.advance(300000);
    await harness.power.tick();
    expect(harness.channel.calls).toHaveLength(1);
    expect(harness.channel.calls[0]?.type).toBe("device.power");
    expect(harness.channel.calls[0]?.request).toEqual({
        action: "shutdown",
        requireVacant: true,
    });
    const operations: EnergyOperation[] = [...harness.store.operations.values()];
    expect(operations[0]?.intent).toMatchObject({
        action: "shutdown",
        origin: "energy",
    });
});

it("routes wake through a ready relay and keeps explicit Controller routes local", async () =>
{
    const relay: HostHarness = relayHarness();
    const settings: PowerSettingsView = await relay.power.settings("machine-1");
    expect(settings.wolOptions?.[0]?.relayName).toBe("Studio");
    expect((await relay.power.request("machine-1", "wake")).state).toBe("accepted");
    expect(relay.channel.calls).toHaveLength(1);
    expect(relay.channel.calls[0]?.enrollmentId).toBe("peer-enrollment");
    expect(relay.channel.calls[0]?.type).toBe("device.wol");
    expect(relay.channel.calls[0]?.maxBytes).toBe(128);
    expect(relay.channel.calls[0]?.request).toEqual({
        macAddress: targetNic.macAddress,
        interfaceAddress: peerNic.address,
        prefix: peerNic.prefix,
    });
    expect(relay.wolCalls).toHaveLength(0);

    const explicit: HostHarness = relayHarness();
    const route: WolRoute = {
        ...automaticRoute,
        interfaceAddress: "192.168.1.15",
    };
    await explicit.power.configure("machine-1", PowerSettingsSchema.parse({ wol: route }));
    expect((await explicit.power.request("machine-1", "wake")).state).toBe("accepted");
    expect(explicit.channel.calls).toHaveLength(0);
    expect(explicit.wolCalls).toEqual([route]);
});

it("falls back locally only after a pre-send refusal and never retries a wake with a lost receipt", async () =>
{
    const refusal: HostHarness = relayHarness();
    refusal.channel.callHandler = async (): Promise<unknown> => ({ state: "unavailable" });
    expect((await refusal.power.request("machine-1", "wake")).state).toBe("accepted");
    expect(refusal.channel.calls).toHaveLength(1);
    expect(refusal.wolCalls).toEqual([automaticRoute]);

    const lost: HostHarness = relayHarness();
    lost.channel.callHandler = async (): Promise<unknown> =>
    {
        throw new Error("connection lost after dispatch");
    };
    await expect(lost.power.request("machine-1", "wake")).rejects.toMatchObject({
        code: "management_result_unknown",
    });
    expect(lost.channel.calls).toHaveLength(1);
    expect(lost.wolCalls).toHaveLength(0);
    await lost.power.tick();
    expect(lost.channel.calls).toHaveLength(1);
    expect(lost.wolCalls).toHaveLength(0);
});

it("saves settings and derives AC recovery from firmware before fallback", async () =>
{
    const harness: HostHarness = new HostHarness();
    harness.attachPlug(true);
    await harness.power.configure(
        "machine-1",
        PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
    );
    expect(harness.store.savedSettings[0]).toEqual(
        PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
    );
    expect(harness.store.savedSettings[0]).not.toHaveProperty("reportedAcRecovery");
    const initial: PowerSettingsView = await harness.power.settings("machine-1");
    expect(initial).toMatchObject({
        reportedAcRecovery: null,
        acRecoveryFallback: "always",
    });
    expect((await harness.power.view("machine-1")).forceRestart).toBe(true);
    harness.store.snapshot.reportedAcRecovery = "off";
    expect((await harness.power.view("machine-1")).forceRestart).toBe(false);
    expect((await harness.power.settings("machine-1")).reportedAcRecovery).toBe("off");
    harness.store.snapshot.reportedAcRecovery = "lastState";
    expect((await harness.power.view("machine-1")).forceRestart).toBe(true);
    harness.store.snapshot.reportedAcRecovery = null;
    expect((await harness.power.view("machine-1")).forceRestart).toBe(true);
});

it("restores the outlet then uses WOL once only without AC autostart", async () =>
{
    const always: HostHarness = new HostHarness();
    const attachedAlways: AttachedPlug = always.attachPlug(false);
    always.store.snapshot.online = false;
    always.store.snapshot.seen = always.now - 31000;
    always.channel.states.set("enrollment-1", "offline");
    always.store.snapshot.settings = PowerSettingsSchema.parse({
        acRecoveryFallback: "always",
        wol: { mode: "auto" },
    });
    always.store.snapshot.wolInterfaces = [targetNic];
    expect((await always.power.view("machine-1")).wake).toBe(true);
    const cold: DevicePowerReceipt = await always.power.request(
        "machine-1",
        "wake",
        attachedAlways.bindingId,
    );
    expect(cold).toEqual({ action: "wake", state: "accepted" });
    expect(attachedAlways.client.setCalls).toEqual([true]);
    expect(always.store.recordCutCalls).toHaveLength(1);
    expect(always.wolCalls).toHaveLength(0);

    const last: HostHarness = new HostHarness();
    const attachedLast: AttachedPlug = last.attachPlug(false);
    last.store.snapshot.online = false;
    last.store.snapshot.seen = last.now - 31000;
    last.channel.states.set("enrollment-1", "offline");
    last.store.snapshot.settings = PowerSettingsSchema.parse({
        acRecoveryFallback: "lastState",
        wol: { mode: "auto" },
    });
    last.store.snapshot.wolInterfaces = [targetNic];
    const warm: DevicePowerReceipt = await last.power.request(
        "machine-1",
        "wake",
        attachedLast.bindingId,
    );
    expect(warm).toEqual({ action: "wake", state: "accepted" });
    expect(attachedLast.client.setCalls).toEqual([true]);
    expect(last.wolCalls).toEqual([automaticRoute]);
});

it("forces shutdown and restores through the original binding before a new boot", async () =>
{
    const harness: HostHarness = new HostHarness();
    const attached: AttachedPlug = harness.attachPlug(true);
    const shutdown: DevicePowerReceipt = await harness.power.request(
        "machine-1",
        "forceShutdown",
        attached.bindingId,
    );
    expect(shutdown).toEqual({ action: "forceShutdown", state: "accepted" });
    expect(attached.client.setCalls).toEqual([false]);
    expect(harness.store.snapshot).toMatchObject({
        lifecycle: "off_confirmed",
        reason: "manual",
        online: false,
    });
    const off: DevicePowerView = await harness.power.view("machine-1");
    expect(off).toMatchObject({
        connected: false,
        wake: false,
        restorePower: true,
        forceShutdown: false,
    });
    const restored: DevicePowerReceipt = await harness.power.request(
        "machine-1",
        "restorePower",
        attached.bindingId,
    );
    expect(restored).toEqual({ action: "restorePower", state: "accepted" });
    expect(attached.client.setCalls).toEqual([false, true]);
    expect(harness.store.recordCutCalls).toHaveLength(1);
    expect(harness.store.snapshot).toMatchObject({
        online: false,
        lifecycle: "unknown",
    });
    expect(await harness.store.operation("op-2", harness.now)).toBeUndefined();
    harness.store.snapshot.seen = harness.now;
    harness.store.snapshot.boot = "boot-2";
    harness.store.snapshot.bootSeen = harness.now;
    harness.store.snapshot.cutPending = 0;
    harness.store.snapshot.online = true;
    const online: DevicePowerView = await harness.power.view("machine-1");
    expect(online).toMatchObject({ connected: true, restorePower: false });
});

it("retains cut proof across a lost restore response and never repeats the cut", async () =>
{
    const harness: HostHarness = new HostHarness();
    const attached: AttachedPlug = harness.attachPlug(true);
    await harness.power.configure(
        "machine-1",
        PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
    );
    let setAttempts: number = 0;
    attached.client.onSet = async (on: boolean): Promise<void> =>
    {
        void on;
        setAttempts++;
        if (setAttempts === 1)
        {
            attached.client.on = false;
            if (attached.client.onChanged)
            {
                attached.client.onChanged();
            }
            return;
        }
        throw new Error("response lost");
    };
    await expect(
        harness.power.request("machine-1", "forceRestart", attached.bindingId),
    ).rejects.toThrow("response lost");
    expect(attached.client.setCalls).toEqual([false, true]);
    expect(harness.store.recordCutCalls).toHaveLength(1);
    const operation: EnergyOperation | undefined = await harness.store.operation(
        "op-1",
        harness.now,
    );
    expect(operation?.stage).toBe("cut");
    attached.client.on = true;
    if (attached.client.onChanged)
    {
        attached.client.onChanged();
    }
    await harness.power.tick();
    expect(attached.client.setCalls).toEqual([false, true]);
    expect(harness.store.recordCutCalls).toHaveLength(1);
    expect(harness.store.operations.get("op-1")?.state).toBe("succeeded");
    expect(harness.store.snapshot.online).toBe(false);
    expect(await harness.store.operation("op-1", harness.now)).toBeUndefined();
});

it("rechecks shared login during the last outlet read before cutting power", async () =>
{
    const harness: HostHarness = new HostHarness();
    harness.store.snapshot.usage = "shared";
    const attached: AttachedPlug = harness.attachPlug(true);
    await harness.power.configure(
        "machine-1",
        PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
    );
    harness.plugs.onRead = (): void =>
    {
        harness.store.snapshot.protection = "occupied";
    };
    const result: DevicePowerReceipt = await harness.power.request(
        "machine-1",
        "forceRestart",
        attached.bindingId,
    );
    expect(result).toEqual({ action: "forceRestart", state: "rejected" });
    expect(attached.client.setCalls).toHaveLength(0);
    expect(harness.store.recordCutCalls).toHaveLength(0);
});

it("does not take restore responsibility for an outlet that was already off", async () =>
{
    const harness: HostHarness = new HostHarness();
    const attached: AttachedPlug = harness.attachPlug(true);
    await harness.power.configure(
        "machine-1",
        PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
    );
    attached.client.on = false;
    const result: DevicePowerReceipt = await harness.power.request(
        "machine-1",
        "forceRestart",
        attached.bindingId,
    );
    expect(result).toEqual({ action: "forceRestart", state: "rejected" });
    await harness.power.tick();
    expect(attached.client.setCalls).toHaveLength(0);
    expect(harness.store.recordCutCalls).toHaveLength(0);
    expect(harness.store.operations.get("op-1")?.state).toBe("failed");
});

it("records metering samples on the current binding at most once per interval", async () =>
{
    const harness: HostHarness = new HostHarness();
    const attached: AttachedPlug = harness.attachPlug(true);
    attached.client.watts = 42.5;
    await harness.power.tick();
    expect(harness.store.meterCalls).toEqual([
        {
            machineId: "machine-1",
            bindingId: attached.bindingId,
            now: harness.now,
            watts: 42.5,
        },
    ]);
    harness.advance(14999);
    await harness.power.tick();
    expect(harness.store.meterCalls).toHaveLength(1);
    expect(harness.plugs.reads).toHaveLength(1);
    harness.advance(1);
    attached.client.watts = null;
    await harness.power.tick();
    expect(harness.store.meterCalls).toHaveLength(2);
    expect(harness.store.meterCalls[1]).toMatchObject({
        now: harness.now,
        watts: null,
    });
    const samples: Awaited<ReturnType<HostPower["samples"]>> =
        await harness.power.samples("machine-1", 0);
    expect(samples[0]?.watts).toBe(42.5);
    expect(samples[1]?.watts).toBeNull();
    attached.client.metered = false;
    harness.advance(15000);
    await harness.power.tick();
    expect(harness.store.meterCalls).toHaveLength(2);
});

it("abandons only a named active binding and releases retired machines without metering", async () =>
{
    const harness: HostHarness = new HostHarness();
    const attached: AttachedPlug = harness.attachPlug(true);
    const operationId: string = await harness.store.begin(
        harness.store.snapshot,
        "forceShutdown",
        "manual",
    );
    const pending: EnergyOperation | undefined = await harness.store.operation(
        operationId,
        harness.now,
    );
    expect(pending).toBeDefined();
    await harness.store.dispatch(harness.store.snapshot, pending!);
    await expect(
        harness.power.abandon("plug-1", attached.bindingId, "wrong-op", "admin"),
    ).rejects.toMatchObject({ code: "conflict" });
    const closed: PlugList = await harness.power.abandon(
        "plug-1",
        attached.bindingId,
        operationId,
        "admin",
    );
    expect(closed.plugs[0]?.machineId).toBeNull();
    expect(harness.store.abandonCalls).toEqual([
        {
            machineId: "machine-1",
            peripheralId: "plug-1",
            bindingId: attached.bindingId,
            operationId,
            actor: "admin",
            now: harness.now,
        },
    ]);
    expect(harness.store.operations.get(operationId)?.state).toBe("cancelled");

    const retired: HostHarness = new HostHarness();
    retired.attachPlug(true);
    retired.store.snapshot.retired = 1;
    await retired.power.tick();
    expect(retired.store.releaseRetiredCalls).toEqual(["machine-1"]);
    expect(retired.store.meterCalls).toHaveLength(0);
});
