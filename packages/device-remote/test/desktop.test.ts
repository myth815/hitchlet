import { PassThrough } from "node:stream";
import type { Duplex } from "node:stream";
import { expect, it, vi, type Mock } from "vitest";
import type { DesktopPack } from "@hitchlet/contracts";
import type { HostManagedAccount } from "@hitchlet/contracts/admin";
import {
    hostDesktopSecretRefs,
    hostEnrollmentSecretRef,
    type HostEnrollmentRecord,
} from "@hitchlet/inventory";
import { DeviceDesktop, protocolFor } from "../src/desktop.js";
import type {
    DesktopChannel,
    DesktopEndpoint,
    DesktopResult,
    DesktopTransport,
    DeviceRemotePorts,
} from "../src/ports.js";

const id: string = "109465ec-e723-4cab-b085-f6958c26b32a";
const otherId: string = "00000000-0000-4000-8000-000000000002";
const principal: string = "be975922-4291-44da-a64c-f645fd8c669a";
const managedAccount: HostManagedAccount = {
    username: "hitchlet-2",
    platform: "macos",
    principal,
    marker: id,
};
const linuxAccount: HostManagedAccount = {
    username: "hitchlet",
    platform: "linux",
    principal: "1000",
    marker: id,
};
const windowsAccount: HostManagedAccount = {
    username: "hitchlet",
    platform: "windows",
    principal: "S-1-5-21-1000",
    marker: id,
};
const managementSecret: string = JSON.stringify({
    publicKey: "ssh-ed25519 YWJj",
    privateKey: "fixture-private-key",
});

const makeRecord: (
    platform: NonNullable<HostEnrollmentRecord["platform"]>,
    attachment: HostEnrollmentRecord["attachment"],
    deviceService: boolean,
) => HostEnrollmentRecord = (
    platform: NonNullable<HostEnrollmentRecord["platform"]>,
    attachment: HostEnrollmentRecord["attachment"],
    deviceService: boolean,
): HostEnrollmentRecord => ({
    id,
    machineId: id,
    platform,
    deviceService,
    attachment,
});

const makeAttachment: (
    account: HostManagedAccount,
) => NonNullable<HostEnrollmentRecord["attachment"]> = (
    account: HostManagedAccount,
): NonNullable<HostEnrollmentRecord["attachment"]> => ({
    identity: id,
    host: "192.0.2.1",
    port: 22,
    hostKey: "ssh-ed25519 YWJj",
    account,
});

/** Mutable device state and observed requests for the standard channel double. */
interface ChannelModel
{
    /** Whether a desktop is currently ready. */
    ready: boolean;
    /** Active desktop pack, when one is selected. */
    desktop: DesktopPack | undefined;
    /** Desktop packs offered by the device. */
    desktops: DesktopPack[];
    /** Managed account returned with ready responses. */
    account: HostManagedAccount | undefined;
    /** Desktop packs whose enable request fails. */
    readonly failing: Set<DesktopPack>;
    /** Command types sent by the coordinator. */
    readonly commands: string[];
    /** Request payloads sent by the coordinator. */
    readonly requests: Record<string, unknown>[];
    /** Relay ports opened through the channel. */
    readonly relays: number[];
    /**
     * Optionally hold a command reply until an external gate opens.
     * @param request - Request payload about to be handled.
     * @returns Pending gate promise, when the reply must wait.
     */
    beforeReply?(request: Record<string, unknown>): Promise<void> | undefined;
}

const modelFor: (
    ready: boolean,
    desktop: DesktopPack | undefined,
    desktops: DesktopPack[],
    account: HostManagedAccount | undefined,
) => ChannelModel = (
    ready: boolean,
    desktop: DesktopPack | undefined,
    desktops: DesktopPack[],
    account: HostManagedAccount | undefined,
): ChannelModel => ({
    ready,
    desktop,
    desktops,
    account,
    failing: new Set<DesktopPack>(),
    commands: [],
    requests: [],
    relays: [],
});

/**
 * Create a programmable device channel over one mutable model.
 * @param model - Device state and observed requests.
 * @returns Channel implementation for the coordinator.
 */
function standardChannel(model: ChannelModel): DesktopChannel
{
    const commandState: DesktopChannel["commandState"] = (
        _enrollmentId: string,
        _commands: readonly string[],
    ): "ready" | "offline" | "driver_unavailable" => "ready";
    const call: DesktopChannel["call"] = async <T>(
        _enrollmentId: string,
        command: Parameters<DesktopChannel["call"]>[1],
        _signal: AbortSignal,
        options: Parameters<DesktopChannel["call"]>[3],
    ): Promise<T> =>
    {
        const frame: ReturnType<typeof command> = command("request");
        model.commands.push(frame.type);
        const request: Record<string, unknown> = options.request as Record<string, unknown>;
        model.requests.push(request);
        if (model.beforeReply)
        {
            const pending: Promise<void> | undefined = model.beforeReply(request);
            if (pending)
            {
                await pending;
            }
        }
        const action: unknown = request.action;
        const selected: DesktopPack | undefined = request.desktop as DesktopPack | undefined;
        let response: unknown;
        if (action === "inspect")
        {
            response = model.ready
                ? {
                    state: "ready",
                    port: 5900,
                    ...(model.desktop ? { desktop: model.desktop } : {}),
                    ...(model.desktops.length ? { desktops: model.desktops } : {}),
                    ...(model.account ? { account: model.account } : {}),
                }
                : {
                    state: "available",
                    ...(model.desktops.length ? { desktops: model.desktops } : {}),
                };
        }
        else if (action === "enable")
        {
            if (selected && model.failing.has(selected))
            {
                response = { state: "unavailable" };
            }
            else
            {
                model.ready = true;
                model.desktop = selected;
                response = {
                    state: "ready",
                    port: 5900,
                    ...(selected ? { desktop: selected } : {}),
                    ...(model.desktops.length ? { desktops: model.desktops } : {}),
                    ...(model.account ? { account: model.account } : {}),
                };
            }
        }
        else if (action === "disable")
        {
            model.ready = false;
            model.desktop = undefined;
            response = {
                state: "available",
                ...(model.desktops.length ? { desktops: model.desktops } : {}),
            };
        }
        else
        {
            response = { state: "unsupported", reason: "device_service_update" };
        }
        return options.decode(response) as T;
    };
    const openStream: NonNullable<DesktopChannel["openStream"]> = async (
        _enrollmentId: string,
        command: Parameters<NonNullable<DesktopChannel["openStream"]>>[1],
        _signal: AbortSignal,
        use: Parameters<NonNullable<DesktopChannel["openStream"]>>[3],
    ): Promise<void> =>
    {
        const frame: ReturnType<typeof command> = command("request");
        const port: number = Number((frame as unknown as Record<string, unknown>).port);
        model.relays.push(port);
        const socket: PassThrough = new PassThrough();
        socket.write("RFB 003.008\n");
        await use(socket);
    };
    return { commandState, call, openStream };
}

/** Observable desktop coordinator fixture. */
interface DesktopHarness
{
    /** Coordinator under test. */
    readonly desktop: DeviceDesktop;
    /** In-memory durable secrets. */
    readonly secrets: Map<string, string>;
    /** Native verification double. */
    readonly verifyConnection: Mock<DesktopTransport["verifyConnection"]>;
    /** Native terminal double. */
    readonly terminal: Mock<DesktopTransport["terminal"]>;
    /** Native Linux VNC tunnel double. */
    readonly tunnelVnc: Mock<DesktopTransport["tunnelVnc"]>;
}

/** Optional command channel and native transport behavior for a harness. */
interface HarnessOptions
{
    /** Command channel exposed to the coordinator. */
    readonly channels?: DesktopChannel | undefined;
    /** Native verification replacement. */
    readonly verifyConnection?: DesktopTransport["verifyConnection"] | undefined;
    /** Native terminal replacement. */
    readonly terminal?: DesktopTransport["terminal"] | undefined;
    /** Native VNC tunnel replacement. */
    readonly tunnelVnc?: DesktopTransport["tunnelVnc"] | undefined;
    /** Fail protected configured marker writes. */
    readonly failConfiguredWrite?: boolean | undefined;
}

const verifyDefault: DesktopTransport["verifyConnection"] = async (
    record: HostEnrollmentRecord,
    _endpoint: DesktopEndpoint,
    relay: Parameters<DesktopTransport["verifyConnection"]>[2],
): Promise<void> =>
{
    const platform: HostEnrollmentRecord["platform"] =
        record.attachment?.account?.platform ?? record.platform;
    if (!record.attachment?.account || platform === "linux")
    {
        await relay(AbortSignal.timeout(1000), async (): Promise<void> => undefined);
    }
};

const terminalDefault: DesktopTransport["terminal"] = async (
    record: HostEnrollmentRecord,
    privateKey: string,
): Promise<Awaited<ReturnType<DesktopTransport["terminal"]>>> =>
{
    const account: HostManagedAccount | undefined = record.attachment?.account;
    if (!account)
    {
        throw new Error("Missing managed account");
    }
    return { username: account.username, privateKey };
};

const tunnelDefault: DesktopTransport["tunnelVnc"] = async (
    _record: HostEnrollmentRecord,
    _privateKey: string,
    _bridge: Parameters<DesktopTransport["tunnelVnc"]>[2],
    _signal: AbortSignal,
): Promise<void> => undefined;

/**
 * Build a desktop coordinator with in-memory secrets and native doubles.
 * @param record - Registration returned by the machine lookup.
 * @param options - Optional channel and transport replacements.
 * @returns Coordinator and observable doubles.
 */
function createHarness(
    record: HostEnrollmentRecord | undefined,
    options?: HarnessOptions,
): DesktopHarness
{
    const secrets: Map<string, string> = new Map<string, string>();
    const secretStore: DeviceRemotePorts["secrets"] = {
        get: async (ref: string): Promise<string> =>
        {
            const value: string | undefined = secrets.get(ref);
            if (value === undefined)
            {
                throw new Error("Missing secret");
            }
            return value;
        },
        getOrCreate: async (ref: string, create: () => string): Promise<string> =>
        {
            if (options?.failConfiguredWrite && ref === hostDesktopSecretRefs(id).configured)
            {
                throw new Error("Secret write failed");
            }
            const current: string | undefined = secrets.get(ref);
            if (current !== undefined)
            {
                return current;
            }
            const created: string = create();
            secrets.set(ref, created);
            return created;
        },
        remove: async (ref: string): Promise<void> =>
        {
            secrets.delete(ref);
        },
    };
    const verifyConnection: Mock<DesktopTransport["verifyConnection"]> =
        vi.fn<DesktopTransport["verifyConnection"]>(
            options?.verifyConnection ?? verifyDefault,
        );
    const terminal: Mock<DesktopTransport["terminal"]> =
        vi.fn<DesktopTransport["terminal"]>(options?.terminal ?? terminalDefault);
    const tunnelVnc: Mock<DesktopTransport["tunnelVnc"]> =
        vi.fn<DesktopTransport["tunnelVnc"]>(options?.tunnelVnc ?? tunnelDefault);
    const transport: DesktopTransport = { verifyConnection, terminal, tunnelVnc };
    const ports: DeviceRemotePorts = {
        findMachine: async (
            _machineId: string,
        ): Promise<HostEnrollmentRecord | undefined> => record,
        secrets: secretStore,
        ...(options?.channels ? { channels: options.channels } : {}),
        transport,
    };
    return {
        desktop: new DeviceDesktop(ports),
        secrets,
        verifyConnection,
        terminal,
        tunnelVnc,
    };
}

/** Controllable async gate used to hold a test operation open. */
interface ManualGate
{
    /** Promise awaiting the gate. */
    readonly promise: Promise<void>;
    /**
     * Release the gate.
     */
    open(): void;
}

/**
 * Create an initially closed manual gate.
 * @returns Gate promise and opener.
 */
function manualGate(): ManualGate
{
    let open: (() => void) | undefined;
    const promise: Promise<void> = new Promise<void>(
        (resolve: () => void): void =>
        {
            open = resolve;
        },
    );
    return {
        promise,
        open: (): void =>
        {
            if (!open)
            {
                throw new Error("Gate is not ready");
            }
            open();
        },
    };
}

it("selects RDP only for Windows", () =>
{
    expect(protocolFor("windows")).toBe("rdp");
    expect(protocolFor("linux")).toBe("vnc");
    expect(protocolFor("macos")).toBe("vnc");
    expect(protocolFor("unknown")).toBe("vnc");
});

it("enables and relays a Go-managed desktop without SSH", async () =>
{
    const record: HostEnrollmentRecord = makeRecord("macos", null, true);
    const model: ChannelModel = modelFor(false, undefined, [], managedAccount);
    const harness: DesktopHarness = createHarness(record, {
        channels: standardChannel(model),
    });
    expect(await harness.desktop.configuration(id, "vnc")).toEqual({
        setupProtocol: "vnc",
        protocol: null,
    });
    expect(model.commands).toEqual(["device.desktop.managed"]);
    expect(model.requests[0]).not.toHaveProperty("account");
    expect(await harness.desktop.enable(id)).toEqual({
        protocol: "vnc",
        state: "ready",
    });
    expect(model.commands.slice(1)).toEqual(["device.desktop.managed", "device.desktop.managed"]);
    for (const request of model.requests)
    {
        expect(request).not.toHaveProperty("account");
    }
    expect(model.relays).toEqual([5900]);
    expect(harness.tunnelVnc).not.toHaveBeenCalled();
    const endpoint: DesktopEndpoint | undefined = await harness.desktop.configuredEndpoint(id);
    expect(endpoint).toMatchObject({ protocol: "vnc", port: 5900, account: managedAccount });
    expect(endpoint?.binding).toEqual(expect.any(String));
    expect(await harness.desktop.configuredProtocol(id)).toBe("vnc");
    expect(await harness.desktop.configuration(id, "vnc")).toEqual({
        protocol: "vnc",
        setupProtocol: "vnc",
    });
    const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    const password: string | undefined = harness.secrets.get(refs.password);
    expect(password).toHaveLength(36);
    expect(password?.endsWith("aA1!")).toBe(true);
    expect(await harness.desktop.credentials(id, "vnc")).toEqual({
        username: managedAccount.username,
        password,
    });
    expect(await harness.desktop.credentials(id, "rdp")).toBeUndefined();
});

it("delegates terminal credentials to the native transport with the resolved management key", async () =>
{
    const signal: AbortSignal = AbortSignal.timeout(1000);
    const attachment: NonNullable<HostEnrollmentRecord["attachment"]> =
        makeAttachment(linuxAccount);
    let commands: number = 0;
    const terminal: DesktopTransport["terminal"] = async (
        record: HostEnrollmentRecord,
        privateKey: string,
    ): Promise<Awaited<ReturnType<DesktopTransport["terminal"]>>> =>
    {
        if (!record.deviceService)
        {
            commands += 1;
        }
        return { username: linuxAccount.username, privateKey };
    };
    const goRecord: HostEnrollmentRecord = makeRecord("linux", attachment, true);
    const goHarness: DesktopHarness = createHarness(goRecord, { terminal });
    goHarness.secrets.set(hostEnrollmentSecretRef(id), managementSecret);
    expect(await goHarness.desktop.terminal(id, signal)).toEqual({
        username: linuxAccount.username,
        privateKey: "fixture-private-key",
    });
    expect(commands).toBe(0);
    expect(goHarness.terminal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ deviceService: true, attachment }),
        "fixture-private-key",
        signal,
    );
    const managedRecord: HostEnrollmentRecord = {
        ...makeRecord("linux", attachment, false),
        managementSecretRef: "secret:custom-management",
    };
    const managedHarness: DesktopHarness = createHarness(managedRecord, { terminal });
    managedHarness.secrets.set(
        "secret:custom-management",
        JSON.stringify({ privateKey: "override-key" }),
    );
    expect(await managedHarness.desktop.terminal(id, signal)).toEqual({
        username: linuxAccount.username,
        privateKey: "override-key",
    });
    expect(commands).toBe(1);
    expect(managedHarness.terminal).toHaveBeenCalledWith(
        expect.objectContaining({ deviceService: false }),
        "override-key",
        signal,
    );
});

it("serializes different desktop pack requests for the same machine", async () =>
{
    const record: HostEnrollmentRecord = makeRecord("linux", null, true);
    const model: ChannelModel = modelFor(false, undefined, ["xfce", "lxqt"], linuxAccount);
    const started: ManualGate = manualGate();
    const release: ManualGate = manualGate();
    model.beforeReply = (request: Record<string, unknown>): Promise<void> | undefined =>
    {
        if (request.action === "enable" && request.desktop === "xfce")
        {
            started.open();
            return release.promise;
        }
        return undefined;
    };
    const harness: DesktopHarness = createHarness(record, {
        channels: standardChannel(model),
    });
    const xfce: Promise<DesktopResult> = harness.desktop.enable(id, "xfce");
    const lxqt: Promise<DesktopResult> = harness.desktop.enable(id, "lxqt");
    await started.promise;
    const enabledBeforeRelease: DesktopPack[] = model.requests.flatMap(
        (request: Record<string, unknown>): DesktopPack[] =>
            request.action === "enable" && typeof request.desktop === "string"
                ? [request.desktop as DesktopPack]
                : [],
    );
    expect(enabledBeforeRelease).toEqual(["xfce"]);
    release.open();
    expect(await xfce).toEqual({ protocol: "vnc", state: "ready", desktop: "xfce" });
    expect(await lxqt).toEqual({ protocol: "vnc", state: "ready", desktop: "lxqt" });
    const enabledAfterRelease: DesktopPack[] = model.requests.flatMap(
        (request: Record<string, unknown>): DesktopPack[] =>
            request.action === "enable" && typeof request.desktop === "string"
                ? [request.desktop as DesktopPack]
                : [],
    );
    expect(enabledAfterRelease).toEqual(["xfce", "lxqt"]);
});

it("restores the previous desktop pack after a failed switch", async () =>
{
    const record: HostEnrollmentRecord = makeRecord("linux", null, true);
    const model: ChannelModel = modelFor(false, undefined, ["xfce", "lxqt"], linuxAccount);
    const harness: DesktopHarness = createHarness(record, {
        channels: standardChannel(model),
    });
    expect(await harness.desktop.enable(id, "xfce")).toEqual({
        protocol: "vnc",
        state: "ready",
        desktop: "xfce",
    });
    const first: DesktopEndpoint | undefined = await harness.desktop.configuredEndpoint(id);
    expect(first?.desktop).toBe("xfce");
    const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    const password: string | undefined = harness.secrets.get(refs.password);
    expect(password?.length).toBe(8);
    model.failing.add("lxqt");
    expect(await harness.desktop.enable(id, "lxqt")).toEqual({
        protocol: "vnc",
        state: "unavailable",
    });
    const restored: DesktopEndpoint | undefined = await harness.desktop.configuredEndpoint(id);
    expect(restored).toMatchObject({
        protocol: "vnc",
        port: 5900,
        desktop: "xfce",
        account: linuxAccount,
    });
    expect(restored?.binding).not.toBe(first?.binding);
    expect(harness.secrets.get(refs.password)).toBe(password);
});

it("removes desktop secrets on disable and preserves them for another pack", async () =>
{
    const record: HostEnrollmentRecord = makeRecord("linux", null, true);
    const model: ChannelModel = modelFor(false, undefined, ["xfce", "lxqt"], linuxAccount);
    const harness: DesktopHarness = createHarness(record, {
        channels: standardChannel(model),
    });
    expect(await harness.desktop.enable(id, "xfce")).toEqual({
        protocol: "vnc",
        state: "ready",
        desktop: "xfce",
    });
    const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    expect(harness.secrets.has(refs.configured)).toBe(true);
    expect(harness.secrets.get(refs.password)?.length).toBe(8);
    expect(await harness.desktop.disable(id, "lxqt")).toEqual({
        protocol: "vnc",
        setupProtocol: "vnc",
        desktop: "xfce",
        desktops: ["xfce", "lxqt"],
    });
    expect(harness.secrets.has(refs.configured)).toBe(true);
    expect(await harness.desktop.disable(id, "xfce")).toEqual({
        protocol: null,
        setupProtocol: "vnc",
        desktops: ["xfce", "lxqt"],
    });
    expect(harness.secrets.has(refs.configured)).toBe(false);
    expect(harness.secrets.has(refs.password)).toBe(false);
});

it("cleans a newly enabled desktop when native verification is unreachable", async () =>
{
    const record: HostEnrollmentRecord = makeRecord("linux", null, true);
    const model: ChannelModel = modelFor(false, undefined, ["xfce"], linuxAccount);
    const unreachable: DesktopTransport["verifyConnection"] = async (): Promise<void> =>
    {
        throw new Error("Desktop unreachable");
    };
    const harness: DesktopHarness = createHarness(record, {
        channels: standardChannel(model),
        verifyConnection: unreachable,
    });
    expect(await harness.desktop.enable(id, "xfce")).toEqual({
        protocol: "vnc",
        state: "unavailable",
        reason: "desktop_unreachable",
    });
    const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    expect(harness.secrets.has(refs.configured)).toBe(false);
    expect(harness.secrets.has(refs.password)).toBe(false);
    const actions: string[] = model.requests.map(
        (request: Record<string, unknown>): string => String(request.action),
    );
    expect(actions).toEqual(["inspect", "enable", "disable"]);
    expect(model.requests[2]).toMatchObject({ action: "disable", desktop: "xfce" });
    expect(model.ready).toBe(false);
});

it("removes published and password secrets when persisting the binding fails", async () =>
{
    const record: HostEnrollmentRecord = makeRecord("linux", null, true);
    const model: ChannelModel = modelFor(false, undefined, ["xfce"], linuxAccount);
    const harness: DesktopHarness = createHarness(record, {
        channels: standardChannel(model),
        failConfiguredWrite: true,
    });
    expect(await harness.desktop.enable(id, "xfce")).toEqual({
        protocol: "vnc",
        state: "unavailable",
    });
    const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    expect(harness.secrets.has(refs.configured)).toBe(false);
    expect(harness.secrets.has(refs.password)).toBe(false);
});

it("rejects the retired configured marker and validates current desktop bindings", async () =>
{
    const record: HostEnrollmentRecord = makeRecord(
        "linux",
        makeAttachment(linuxAccount),
        false,
    );
    const harness: DesktopHarness = createHarness(record);
    const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    harness.secrets.set(refs.configured, "configured");
    expect(await harness.desktop.configuredEndpoint(id)).toBeUndefined();
    harness.secrets.set(refs.configured, "5901");
    expect(await harness.desktop.configuredEndpoint(id)).toEqual({
        protocol: "vnc",
        port: 5901,
    });
    harness.secrets.set(
        refs.configured,
        JSON.stringify({ port: 5902, desktop: "xfce", account: managedAccount, binding: id }),
    );
    expect(await harness.desktop.configuredEndpoint(id)).toEqual({
        protocol: "vnc",
        port: 5902,
        desktop: "xfce",
        account: managedAccount,
        binding: id,
    });
    harness.secrets.set(
        refs.configured,
        JSON.stringify({ port: 5902, desktop: "xfce", account: linuxAccount, binding: id }),
    );
    expect(await harness.desktop.configuredEndpoint(id)).toEqual({
        protocol: "vnc",
        port: 5902,
        desktop: "xfce",
        account: linuxAccount,
        binding: id,
    });
    expect(await harness.desktop.configuredProtocol(id)).toBe("vnc");
    harness.secrets.set(refs.configured, "{broken");
    expect(await harness.desktop.configuredEndpoint(id)).toBeUndefined();
    harness.secrets.set(refs.configured, JSON.stringify({ port: 70000, binding: id }));
    expect(await harness.desktop.configuredEndpoint(id)).toBeUndefined();
    harness.secrets.set(
        refs.configured,
        JSON.stringify({ port: 5902, binding: "not-a-uuid" }),
    );
    expect(await harness.desktop.configuredEndpoint(id)).toBeUndefined();
    const goRecord: HostEnrollmentRecord = makeRecord("macos", null, true);
    const goHarness: DesktopHarness = createHarness(goRecord);
    const goRefs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    goHarness.secrets.set(goRefs.configured, "configured");
    expect(await goHarness.desktop.configuredEndpoint(id)).toBeUndefined();
    goHarness.secrets.set(goRefs.configured, "5901");
    expect(await goHarness.desktop.configuredEndpoint(id)).toBeUndefined();
    goHarness.secrets.set(
        goRefs.configured,
        JSON.stringify({ port: 5902, desktop: "xfce", account: windowsAccount, binding: id }),
    );
    expect(await goHarness.desktop.configuredEndpoint(id)).toBeUndefined();
    goHarness.secrets.set(
        goRefs.configured,
        JSON.stringify({ port: 5902, desktop: "xfce", account: managedAccount, binding: id }),
    );
    expect(await goHarness.desktop.configuredEndpoint(id)).toEqual({
        protocol: "vnc",
        port: 5902,
        desktop: "xfce",
        account: managedAccount,
        binding: id,
    });
    const windowsRecord: HostEnrollmentRecord = makeRecord("windows", null, true);
    const windowsHarness: DesktopHarness = createHarness(windowsRecord);
    const windowsRefs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    windowsHarness.secrets.set(
        windowsRefs.configured,
        JSON.stringify({ port: 3389, account: windowsAccount, binding: id }),
    );
    expect(await windowsHarness.desktop.configuredEndpoint(id)).toEqual({
        protocol: "rdp",
        port: 3389,
        account: windowsAccount,
        binding: id,
    });
    expect(await windowsHarness.desktop.configuredProtocol(id)).toBe("rdp");
});

it("relays through the device channel and tunnels only attached Linux VNC", async () =>
{
    const signal: AbortSignal = AbortSignal.timeout(1000);
    const record: HostEnrollmentRecord = makeRecord(
        "linux",
        makeAttachment(linuxAccount),
        false,
    );
    const model: ChannelModel = modelFor(false, undefined, ["xfce"], linuxAccount);
    const harness: DesktopHarness = createHarness(record, {
        channels: standardChannel(model),
    });
    harness.secrets.set(hostEnrollmentSecretRef(id), managementSecret);
    let used: number = 0;
    const use: (socket: Duplex) => Promise<void> = async (
        _socket: Duplex,
    ): Promise<void> =>
    {
        used += 1;
    };
    await harness.desktop.relay(id, 5903, signal, use);
    expect(model.relays).toEqual([5903]);
    expect(used).toBe(1);
    const bridge: (socket: Duplex) => Promise<void> = async (
        _socket: Duplex,
    ): Promise<void> => undefined;
    expect(await harness.desktop.tunnelVnc(id, bridge, signal)).toBe(true);
    expect(harness.tunnelVnc).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
            id,
            attachment: expect.objectContaining({ account: linuxAccount }),
        }),
        "fixture-private-key",
        bridge,
        signal,
    );
    const macHarness: DesktopHarness = createHarness(
        makeRecord("macos", makeAttachment(managedAccount), false),
    );
    expect(await macHarness.desktop.tunnelVnc(id, bridge, signal)).toBe(false);
    expect(macHarness.tunnelVnc).not.toHaveBeenCalled();
    const noChannel: DesktopHarness = createHarness(makeRecord("linux", null, true));
    expect(() => noChannel.desktop.relay(id, 5900, signal, use)).toThrow("not_found");
});

it("uses account commands and attached probes for managed desktops", async () =>
{
    const linuxRecord: HostEnrollmentRecord = makeRecord(
        "linux",
        makeAttachment(linuxAccount),
        true,
    );
    const linuxModel: ChannelModel = modelFor(
        false,
        undefined,
        ["xfce", "lxqt"],
        linuxAccount,
    );
    const linuxHarness: DesktopHarness = createHarness(linuxRecord, {
        channels: standardChannel(linuxModel),
    });
    linuxHarness.secrets.set(hostEnrollmentSecretRef(id), managementSecret);
    expect(await linuxHarness.desktop.enable(id, "xfce")).toEqual({
        protocol: "vnc",
        state: "ready",
        desktop: "xfce",
    });
    expect(linuxModel.commands).toEqual(["device.desktop", "device.desktop"]);
    expect(linuxModel.requests[0]).toMatchObject({
        action: "inspect",
        account: linuxAccount,
    });
    expect(linuxModel.relays).toEqual([]);
    expect(linuxHarness.tunnelVnc).toHaveBeenCalledTimes(1);
    const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(id);
    expect(linuxHarness.secrets.get(refs.password)?.length).toBe(8);
    const windowsRecord: HostEnrollmentRecord = makeRecord(
        "windows",
        makeAttachment(windowsAccount),
        true,
    );
    const windowsModel: ChannelModel = modelFor(false, undefined, [], windowsAccount);
    const windowsHarness: DesktopHarness = createHarness(windowsRecord, {
        channels: standardChannel(windowsModel),
    });
    windowsHarness.secrets.set(hostEnrollmentSecretRef(id), managementSecret);
    expect(await windowsHarness.desktop.enable(id)).toEqual({
        protocol: "rdp",
        state: "ready",
    });
    expect(windowsModel.commands).toEqual(["device.desktop", "device.desktop"]);
    expect(windowsModel.requests[0]).toMatchObject({
        action: "inspect",
        account: windowsAccount,
    });
    expect(windowsModel.relays).toEqual([]);
    expect(windowsHarness.tunnelVnc).not.toHaveBeenCalled();
    const windowsPassword: string | undefined = windowsHarness.secrets.get(refs.password);
    expect(windowsPassword).toHaveLength(36);
    expect(windowsPassword?.endsWith("aA1!")).toBe(true);
});

it("rejects invalid device registrations for terminal and tunnel access", async () =>
{
    const signal: AbortSignal = AbortSignal.timeout(1000);
    const bridge: (socket: Duplex) => Promise<void> = async (
        _socket: Duplex,
    ): Promise<void> => undefined;
    const validRecord: HostEnrollmentRecord = makeRecord(
        "linux",
        makeAttachment(linuxAccount),
        false,
    );
    const cases: HostEnrollmentRecord[] = [
        { ...validRecord, retirement: "draining" },
        { ...validRecord, machineId: otherId },
        { ...validRecord, attachment: null },
        {
            ...validRecord,
            attachment: {
                identity: id,
                host: "192.0.2.1",
                port: 22,
                hostKey: "ssh-ed25519 YWJj",
            },
        },
        {
            ...validRecord,
            attachment: {
                ...makeAttachment(linuxAccount),
                account: { ...linuxAccount, marker: "invalid" },
            },
        },
    ];
    for (const record of cases)
    {
        const harness: DesktopHarness = createHarness(record);
        await expect(harness.desktop.terminal(id, signal)).rejects.toMatchObject({
            code: "not_found",
        });
        await expect(harness.desktop.tunnelVnc(id, bridge, signal)).rejects.toMatchObject({
            code: "not_found",
        });
        expect(await harness.desktop.configuredEndpoint(id)).toBeUndefined();
    }
    const missing: DesktopHarness = createHarness(undefined);
    await expect(missing.desktop.terminal(id, signal)).rejects.toMatchObject({
        code: "not_found",
    });
    await expect(missing.desktop.tunnelVnc(id, bridge, signal)).rejects.toMatchObject({
        code: "not_found",
    });
    await expect(missing.desktop.enable(id)).rejects.toMatchObject({
        code: "not_found",
    });
    expect(await missing.desktop.configuredEndpoint(id)).toBeUndefined();
    const noService: DesktopHarness = createHarness(makeRecord("linux", null, false));
    expect(await noService.desktop.configuration(id, "vnc")).toEqual({
        protocol: null,
        setupProtocol: "vnc",
        reason: "device_service_required",
    });
});
