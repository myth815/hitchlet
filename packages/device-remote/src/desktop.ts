import { randomBytes, randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import {
    DesktopPackSchema,
    DesktopSetupReasonSchema,
    type DesktopPack,
} from "@hitchlet/contracts";
import {
    HostManagedAccountSchema,
    type HostManagedAccount,
} from "@hitchlet/contracts/admin";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import {
    enrollmentManagementKey,
    hostDesktopSecretRefs,
    hostEnrollmentSecretRef,
    type HostEnrollmentRecord,
} from "@hitchlet/inventory";
import { z } from "zod";
import type {
    DesktopConfiguration,
    DesktopEndpoint,
    DesktopProtocol,
    DesktopResult,
    DeviceDesktopAccess,
    DeviceRemotePorts,
} from "./ports.js";

const command: string = "device.desktop";
const managedCommand: string = "device.desktop.managed";
const relayCommand: string = "device.desktop.relay";

/** Reason reported when a device desktop cannot be configured. */
type Reason = z.infer<typeof DesktopSetupReasonSchema>;

/** Registered machine resolved for desktop operations. */
interface RegisteredDevice
{
    /** Current enrollment of the machine. */
    readonly record: HostEnrollmentRecord;
    /** Operating system used for protocol selection. */
    readonly platform: NonNullable<HostEnrollmentRecord["platform"]>;
}

/** Registered machine with an authorized managed account attachment. */
interface ManagedDevice
{
    /** Enrollment carrying the authorized SSH attachment. */
    readonly record: HostEnrollmentRecord;
    /** Validated account of the authorized attachment. */
    readonly account: HostManagedAccount;
}

/** Verified desktop binding decoded from the protected configured marker. */
interface ConfiguredDesktopBinding
{
    /** Local desktop listener port. */
    readonly port: number;
    /** Selected desktop pack. */
    readonly desktop?: DesktopPack | undefined;
    /** Managed account owning the published desktop. */
    readonly account?: HostManagedAccount | undefined;
    /** Binding that changes for each verified desktop. */
    readonly binding: string;
}

/** Validated response from a device desktop command. */
type DesktopReceipt =
    | {
        /** Current desktop is ready for connection. */
        readonly state: "ready";
        /** Local desktop listener port. */
        readonly port: number;
        /** Managed account owning the desktop. */
        readonly account?: HostManagedAccount | undefined;
        /** Selected desktop pack. */
        readonly desktop?: DesktopPack | undefined;
        /** Available desktop packs. */
        readonly desktops?: DesktopPack[] | undefined;
    }
    | {
        /** Desktop is not currently ready. */
        readonly state: "available" | "manual" | "unsupported" | "unavailable";
        /** Reason the desktop cannot be enabled. */
        readonly reason?: Reason | undefined;
        /** Selected desktop pack. */
        readonly desktop?: DesktopPack | undefined;
        /** Available desktop packs. */
        readonly desktops?: DesktopPack[] | undefined;
    };

const portSchema: z.ZodNumber = z.number().int().min(1).max(65535);
const configuredDesktop: z.ZodType<ConfiguredDesktopBinding> = z.object({
    port: portSchema,
    desktop: DesktopPackSchema.optional(),
    account: HostManagedAccountSchema.optional(),
    binding: z.uuid(),
});
const receipt: z.ZodType<DesktopReceipt> = z.discriminatedUnion("state", [
    z.object({
        state: z.literal("ready"),
        port: portSchema,
        account: HostManagedAccountSchema.optional(),
        desktop: DesktopPackSchema.optional(),
        desktops: z.array(DesktopPackSchema).optional(),
    }),
    z.object({
        state: z.enum(["available", "manual", "unsupported", "unavailable"]),
        reason: DesktopSetupReasonSchema.optional(),
        desktop: DesktopPackSchema.optional(),
        desktops: z.array(DesktopPackSchema).optional(),
    }),
]);

/**
 * Select the desktop protocol for an operating system platform.
 * @param platform - Operating system reported by the device.
 * @returns Protocol supported by that platform.
 */
export function protocolFor(platform: string): DesktopProtocol
{
    return platform === "windows" ? "rdp" : "vnc";
}

/** Coordinates per-machine desktop setup, publication and remote access. */
export class DeviceDesktop implements DeviceDesktopAccess
{
    /** Serialized desktop setup operations keyed by machine identifier. */
    private readonly enabling: Map<string, Promise<unknown>> = new Map<string, Promise<unknown>>();

    /**
     * Creates the coordinator with its lookup, secret, channel and native ports.
     * @param ports - Dependencies for registration lookup, storage and native work.
     */
    public constructor(private readonly ports: DeviceRemotePorts)
    {
    }

    /**
     * Resolve a terminal with the selected attachment's account and key.
     * @param id - Machine identifier.
     * @param signal - Cancellation for the current operation.
     * @returns Account and authorized private key.
     */
    public async terminal(
        id: string,
        signal: AbortSignal,
    ): Promise<Awaited<ReturnType<DeviceDesktopAccess["terminal"]>>>
    {
        const device: ManagedDevice = await this.device(id);
        const privateKey: string = await this.managementKey(device.record);
        return this.ports.transport.terminal(device.record, privateKey, signal);
    }

    /**
     * Read the published endpoint and its current binding.
     * @param id - Machine identifier.
     * @returns Published endpoint, when available.
     */
    public async configuredEndpoint(id: string): Promise<DesktopEndpoint | undefined>
    {
        const found: RegisteredDevice | undefined = await this.registeredDevice(id);
        if (!found)
        {
            return undefined;
        }
        const record: HostEnrollmentRecord = found.record;
        const platform: NonNullable<HostEnrollmentRecord["platform"]> = found.platform;
        const ref: string = hostDesktopSecretRefs(record.id).configured;
        const stored: string = await this.ports.secrets.get(ref).catch(() => "");
        const protocol: DesktopProtocol = protocolFor(platform);
        const managed: boolean = !record.attachment?.account;
        const parsed: ReturnType<typeof portSchema.safeParse> = portSchema.safeParse(Number(stored));
        if (!managed && parsed.success)
        {
            return { protocol, port: parsed.data };
        }
        if (stored.startsWith("{"))
        {
            try
            {
                const endpoint: z.ZodSafeParseResult<ConfiguredDesktopBinding> =
                    configuredDesktop.safeParse(JSON.parse(stored));
                if (endpoint.success && (!managed || endpoint.data.account?.platform === platform))
                {
                    const { port, binding, desktop, account }: ConfiguredDesktopBinding = endpoint.data;
                    return {
                        protocol,
                        port,
                        binding,
                        ...(desktop ? { desktop } : {}),
                        ...(account ? { account } : {}),
                    };
                }
            }
            catch
            {
                return undefined;
            }
        }
        return undefined;
    }

    /**
     * Read the protocol of the published endpoint.
     * @param id - Machine identifier.
     * @returns Current protocol or null.
     */
    public async configuredProtocol(id: string): Promise<DesktopProtocol | null>
    {
        const endpoint: DesktopEndpoint | undefined = await this.configuredEndpoint(id);
        return endpoint?.protocol ?? null;
    }

    /**
     * Reconcile the registered desktop with current native facts.
     * @param id - Machine identifier.
     * @param protocol - Protocol requested for the desktop.
     * @returns Current desktop status.
     */
    public async configuration(
        id: string,
        protocol: DesktopProtocol,
    ): Promise<DesktopConfiguration>
    {
        const found: RegisteredDevice | undefined = await this.registeredDevice(id);
        if (!found)
        {
            throw notFound();
        }
        const record: HostEnrollmentRecord = found.record;
        const configured: DesktopEndpoint | undefined = await this.configuredEndpoint(id);
        const reason: Reason | undefined = this.setupAvailability(record);
        if (reason)
        {
            return {
                protocol: configured?.protocol ?? null,
                setupProtocol: protocol,
                reason,
            };
        }
        try
        {
            const current: DesktopReceipt = await this.call(record, { action: "inspect" }, 7000);
            if (current.state === "ready")
            {
                return {
                    protocol:
                        configured !== undefined &&
                        configured.port === current.port &&
                        configured.desktop === current.desktop &&
                        configured.account?.principal === current.account?.principal &&
                        configured.account?.marker === current.account?.marker
                            ? protocol
                            : null,
                    setupProtocol: protocol,
                    ...(current.desktop ? { desktop: current.desktop } : {}),
                    ...(current.desktops ? { desktops: current.desktops } : {}),
                };
            }
            return {
                protocol: null,
                setupProtocol: current.state === "unsupported" ? null : protocol,
                ...(current.reason ? { reason: current.reason } : {}),
                ...(current.desktops ? { desktops: current.desktops } : {}),
            };
        }
        catch
        {
            return { protocol: null, setupProtocol: protocol, reason: "offline" };
        }
    }

    /**
     * Return credentials only for the matching registered protocol.
     * @param id - Machine identifier.
     * @param protocol - Protocol requested for the desktop.
     * @returns Credentials for the verified protocol, when available.
     */
    public async credentials(
        id: string,
        protocol: DesktopProtocol,
    ): Promise<Awaited<ReturnType<DeviceDesktopAccess["credentials"]>>>
    {
        const found: RegisteredDevice | undefined = await this.registeredDevice(id);
        if (!found)
        {
            return undefined;
        }
        const record: HostEnrollmentRecord = found.record;
        const platform: NonNullable<HostEnrollmentRecord["platform"]> = found.platform;
        const configured: DesktopEndpoint | undefined = await this.configuredEndpoint(id);
        if (configured?.protocol !== protocol)
        {
            return undefined;
        }
        const account: HostManagedAccount | undefined =
            configured.account ?? record.attachment?.account;
        if (!account)
        {
            return undefined;
        }
        const password: string = await this.ports.secrets
            .get(hostDesktopSecretRefs(record.id).password)
            .catch(() => "");
        if (!password)
        {
            return undefined;
        }
        return {
            username: platform === "linux" ? "" : account.username,
            password,
        };
    }

    /**
     * Enable a desktop or switch to the requested pack.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Result of the setup.
     */
    public enable(id: string, desktop?: DesktopPack): Promise<DesktopResult>
    {
        return this.serialize(id, () => this.configure(id, desktop));
    }

    /**
     * Remove the selected Linux desktop and its authorization.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Configuration after the removal.
     */
    public disable(id: string, desktop: DesktopPack): Promise<DesktopConfiguration>
    {
        return this.serialize(id, this.disableLocked.bind(this, id, desktop));
    }

    /**
     * Resolve the binding for the selected desktop in the same serialized action.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Binding of the selected pack, when verified.
     */
    public openDesktop(id: string, desktop: DesktopPack): Promise<string | undefined>
    {
        return this.serialize(id, this.openDesktopLocked.bind(this, id, desktop));
    }

    /**
     * Relay a verified endpoint through its device channel.
     * @param enrollmentId - Target enrollment identifier.
     * @param port - Local desktop listener port.
     * @param signal - Cancellation for the current operation.
     * @param use - Callback owning the stream lifetime.
     */
    public relay(
        enrollmentId: string,
        port: number,
        signal: AbortSignal,
        use: (socket: Duplex) => Promise<void>,
    ): Promise<void>
    {
        if (!this.ports.channels?.openStream)
        {
            throw notFound();
        }
        return this.ports.channels.openStream(
            enrollmentId,
            (id: string) => ({ type: relayCommand, id, port }),
            signal,
            use,
            false,
            AbortSignal.timeout(10000),
        );
    }

    /**
     * Connect to an attached Linux VNC service.
     * @param id - Machine identifier.
     * @param bridge - Callback owning the stream lifetime.
     * @param signal - Cancellation for the current operation.
     * @returns Whether an attached Linux VNC connection was used.
     */
    public async tunnelVnc(
        id: string,
        bridge: (channel: Duplex) => Promise<void>,
        signal: AbortSignal,
    ): Promise<boolean>
    {
        const device: ManagedDevice = await this.device(id);
        if (device.account.platform !== "linux")
        {
            return false;
        }
        const key: string = await this.managementKey(device.record);
        await this.ports.transport.tunnelVnc(device.record, key, bridge, signal);
        return true;
    }

    /**
     * Run one desktop operation in sequence with other work for the same machine.
     * @param id - Machine identifier.
     * @param action - Operation executed after earlier work settles.
     * @returns The operation outcome.
     */
    private async serialize<T>(id: string, action: () => Promise<T>): Promise<T>
    {
        const previous: Promise<unknown> | undefined = this.enabling.get(id);
        const pending: Promise<T> = (
            previous?.catch((): undefined => undefined) ?? Promise.resolve()
        ).then(action);
        this.enabling.set(id, pending);
        try
        {
            return await pending;
        }
        finally
        {
            if (this.enabling.get(id) === pending)
            {
                this.enabling.delete(id);
            }
        }
    }

    /**
     * Remove the selected desktop pack while serialized for its machine.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Configuration after the removal.
     */
    private async disableLocked(id: string, desktop: DesktopPack): Promise<DesktopConfiguration>
    {
        const found: RegisteredDevice | undefined = await this.registeredDevice(id);
        if (!found || found.platform !== "linux")
        {
            throw notFound();
        }
        const record: HostEnrollmentRecord = found.record;
        if (this.setupAvailability(record))
        {
            throw conflict("access_material_unavailable");
        }
        const configured: DesktopEndpoint | undefined = await this.configuredEndpoint(id);
        const configuredDesktopPack: DesktopPack | undefined = configured?.desktop;
        if (configuredDesktopPack && configuredDesktopPack !== desktop)
        {
            return this.configuration(id, "vnc");
        }
        let result: DesktopReceipt;
        try
        {
            result = await this.call(record, { action: "disable", desktop }, 20000);
        }
        catch
        {
            throw conflict("access_material_unavailable");
        }
        if (result.state === "ready" && result.desktop !== desktop)
        {
            return this.configuration(id, "vnc");
        }
        if (result.state !== "available")
        {
            throw conflict("access_material_unavailable");
        }
        const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(record.id);
        await this.ports.secrets.remove(refs.configured);
        await this.ports.secrets.remove(refs.password);
        return {
            protocol: null,
            setupProtocol: "vnc",
            ...(result.desktops ? { desktops: result.desktops } : {}),
        };
    }

    /**
     * Open the selected desktop pack while serialized for its machine.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Binding of the selected pack, when verified.
     */
    private async openDesktopLocked(
        id: string,
        desktop: DesktopPack,
    ): Promise<string | undefined>
    {
        const result: DesktopResult = await this.configure(id, desktop);
        if (result.state !== "ready" || result.desktop !== desktop)
        {
            return undefined;
        }
        const endpoint: DesktopEndpoint | undefined = await this.configuredEndpoint(id);
        if (endpoint !== undefined && endpoint.desktop === desktop)
        {
            return endpoint.binding;
        }
        return undefined;
    }

    /**
     * Enable or switch a desktop from the current native device facts.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Result of the setup.
     */
    private async configure(id: string, desktop?: DesktopPack): Promise<DesktopResult>
    {
        const found: RegisteredDevice | undefined = await this.registeredDevice(id);
        if (!found)
        {
            throw notFound();
        }
        const record: HostEnrollmentRecord = found.record;
        const platform: NonNullable<HostEnrollmentRecord["platform"]> = found.platform;
        const protocol: DesktopProtocol = protocolFor(platform);
        const managed: boolean = !record.attachment?.account;
        const unavailable: DesktopResult = { protocol, state: "unavailable" };
        if (desktop && platform !== "linux")
        {
            return unavailable;
        }
        const reason: Reason | undefined = this.setupAvailability(record);
        if (reason)
        {
            return { ...unavailable, reason };
        }
        const refs: ReturnType<typeof hostDesktopSecretRefs> = hostDesktopSecretRefs(record.id);
        try
        {
            const before: DesktopReceipt = await this.call(record, { action: "inspect" }, 7000);
            if (before.state === "manual" || before.state === "unsupported")
            {
                return {
                    protocol,
                    state: before.state,
                    ...(before.reason ? { reason: before.reason } : {}),
                };
            }
            if (before.state === "unavailable")
            {
                return {
                    ...unavailable,
                    ...(before.reason ? { reason: before.reason } : {}),
                };
            }
            if (desktop && before.desktops && !before.desktops.includes(desktop))
            {
                return { ...unavailable, reason: "desktop_tool_unavailable" };
            }
            const configured: DesktopEndpoint | undefined = await this.configuredEndpoint(id);
            if (
                desktop &&
                before.state === "ready" &&
                before.desktop === desktop &&
                configured?.port === before.port &&
                configured.desktop === desktop
            )
            {
                return { protocol, state: "ready", desktop };
            }
            const password: string = await this.ports.secrets.getOrCreate(
                refs.password,
                () =>
                    randomBytes(platform === "linux" ? 6 : 24).toString("base64url") +
                    (platform === "linux" ? "" : "aA1!"),
            );
            const previous: DesktopPack | undefined =
                desktop && before.state === "ready" && before.desktop !== desktop
                    ? before.desktop
                    : undefined;
            if (previous)
            {
                await this.ports.secrets.remove(refs.configured);
            }
            const apply: (selected?: DesktopPack) => Promise<DesktopResult> = async (
                selected?: DesktopPack,
            ): Promise<DesktopResult> =>
            {
                if ((await this.registeredDevice(id))?.record.id !== record.id)
                {
                    throw notFound();
                }
                const result: DesktopReceipt = await this.call(
                    record,
                    {
                        action: "enable",
                        password,
                        ...(selected ? { desktop: selected } : {}),
                    },
                    235000,
                );
                if (result.state === "available")
                {
                    return unavailable;
                }
                if (result.state !== "ready")
                {
                    return {
                        protocol,
                        state: result.state,
                        ...(result.reason ? { reason: result.reason } : {}),
                    };
                }
                if (
                    (selected && result.desktop !== selected) ||
                    (managed && result.account?.platform !== platform)
                )
                {
                    return unavailable;
                }
                try
                {
                    const endpoint: DesktopEndpoint = { protocol, port: result.port };
                    const relay: (
                        signal: AbortSignal,
                        bridge: (stream: Duplex) => Promise<void>,
                    ) => Promise<void> = async (
                        signal: AbortSignal,
                        bridge: (stream: Duplex) => Promise<void>,
                    ): Promise<void> =>
                    {
                        if (record.attachment?.account && platform === "linux")
                        {
                            const privateKey: string = await this.managementKey(record);
                            await this.ports.transport.tunnelVnc(record, privateKey, bridge, signal);
                            return;
                        }
                        await this.relay(record.id, result.port, signal, bridge);
                    };
                    await this.ports.transport.verifyConnection(record, endpoint, relay);
                }
                catch
                {
                    if (result.desktop && before.state !== "ready")
                    {
                        const cleanup: DesktopReceipt | undefined = await this.call(
                            record,
                            { action: "disable", desktop: result.desktop },
                            20000,
                        ).catch(() => undefined);
                        if (cleanup?.state === "available")
                        {
                            await this.ports.secrets.remove(refs.configured);
                            await this.ports.secrets.remove(refs.password);
                        }
                    }
                    return { ...unavailable, reason: "desktop_unreachable" };
                }
                try
                {
                    if ((await this.registeredDevice(id))?.record.id !== record.id)
                    {
                        throw notFound();
                    }
                    const stored: DesktopEndpoint | undefined = await this.configuredEndpoint(id);
                    if (
                        stored === undefined ||
                        stored.port !== result.port ||
                        stored.desktop !== result.desktop ||
                        stored.account?.principal !== result.account?.principal ||
                        stored.account?.marker !== result.account?.marker
                    )
                    {
                        if (stored)
                        {
                            await this.ports.secrets.remove(refs.configured);
                        }
                        await this.ports.secrets.getOrCreate(refs.configured, () =>
                            result.desktop || result.account
                                ? JSON.stringify({
                                    port: result.port,
                                    desktop: result.desktop,
                                    account: result.account,
                                    binding: randomUUID(),
                                })
                                : String(result.port),
                        );
                    }
                    if ((await this.registeredDevice(id))?.record.id !== record.id)
                    {
                        throw notFound();
                    }
                }
                catch
                {
                    await this.ports.secrets.remove(refs.configured);
                    await this.ports.secrets.remove(refs.password);
                    return unavailable;
                }
                return {
                    protocol,
                    state: "ready",
                    ...(result.desktop ? { desktop: result.desktop } : {}),
                };
            };
            const result: DesktopResult = await apply(desktop).catch(() => unavailable);
            if (previous && result.state !== "ready")
            {
                await apply(previous).catch(() => undefined);
            }
            return result;
        }
        catch
        {
            return unavailable;
        }
    }

    /**
     * Determine whether the device service can perform desktop commands.
     * @param record - Current enrollment of the machine.
     * @returns Setup blocker, when the service is unavailable.
     */
    private setupAvailability(record: HostEnrollmentRecord): Reason | undefined
    {
        if (!record.deviceService)
        {
            return "device_service_required";
        }
        const state: "ready" | "offline" | "driver_unavailable" | undefined =
            this.ports.channels?.commandState(
                record.id,
                record.attachment?.account ? [command] : [managedCommand, relayCommand],
            );
        if (state === "offline")
        {
            return "offline";
        }
        if (state !== "ready")
        {
            return "device_service_update";
        }
        return undefined;
    }

    /**
     * Send a desktop command and decode its bounded receipt.
     * @param record - Current enrollment of the machine.
     * @param request - Request payload for the device.
     * @param timeoutMs - Command deadline in milliseconds.
     * @returns Validated command receipt.
     */
    private call(
        record: HostEnrollmentRecord,
        request: object,
        timeoutMs: number,
    ): Promise<DesktopReceipt>
    {
        const account: HostManagedAccount | undefined = record.attachment?.account;
        return this.ports.channels!.call(
            record.id,
            (requestId: string) => ({
                type: account ? command : managedCommand,
                id: requestId,
            }),
            AbortSignal.timeout(timeoutMs),
            {
                request: { ...request, ...(account ? { account } : {}) },
                maxBytes: 1024,
                decode: (value: unknown): DesktopReceipt => receipt.parse(value),
            },
        );
    }

    /**
     * Resolve a registered, non-retiring machine for desktop operations.
     * @param machineId - Registered machine identifier.
     * @returns Current enrollment and selected platform.
     */
    private async registeredDevice(machineId: string): Promise<RegisteredDevice | undefined>
    {
        const record: HostEnrollmentRecord | undefined = await this.ports.findMachine(machineId);
        const platform: NonNullable<HostEnrollmentRecord["platform"]> | undefined =
            record?.attachment?.account?.platform ?? record?.platform;
        if (record?.machineId === machineId && !record.retirement && platform)
        {
            return { record, platform };
        }
        return undefined;
    }

    /**
     * Resolve a registered device with an existing authorized SSH attachment.
     * @param machineId - Registered machine identifier.
     * @returns Enrollment and validated attachment account.
     */
    private async device(machineId: string): Promise<ManagedDevice>
    {
        const record: HostEnrollmentRecord | undefined = await this.ports.findMachine(machineId);
        const account: ReturnType<typeof HostManagedAccountSchema.safeParse> =
            HostManagedAccountSchema.safeParse(record?.attachment?.account);
        if (
            !record?.attachment ||
            record.machineId !== machineId ||
            record.retirement ||
            !account.success
        )
        {
            throw notFound();
        }
        return {
            record: { ...record, attachment: record.attachment },
            account: account.data,
        };
    }

    /**
     * Resolve the management private key of a registered enrollment.
     * @param record - Enrollment holding the management credential reference.
     * @returns Private key material for native work.
     */
    private async managementKey(record: Pick<HostEnrollmentRecord, "id" | "managementSecretRef">): Promise<string>
    {
        const serialized: string = await this.ports.secrets.get(
            record.managementSecretRef ?? hostEnrollmentSecretRef(record.id),
        );
        return enrollmentManagementKey(serialized);
    }
}
