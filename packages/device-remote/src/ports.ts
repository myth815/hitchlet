import type { Duplex } from "node:stream";
import type {
    ConfiguredDesktopSchema,
    DesktopPack,
    OpenRemoteSession,
    RemoteDesktopStatusSchema,
    RemoteTarget,
} from "@hitchlet/contracts";
import type { HostManagedAccount, HostRetirement } from "@hitchlet/contracts/admin";
import type { Principal } from "@hitchlet/identity";
import type { SecretStore } from "@hitchlet/identity/secrets";
import type { HostEnrollmentRecord } from "@hitchlet/inventory";
import type { z } from "zod";

/** Protocol selected for the operating system. */
export type DesktopProtocol = "rdp" | "vnc";
/** Published configuration and setup availability. */
export type DesktopConfiguration = z.infer<typeof ConfiguredDesktopSchema>;
/** Result of a desktop setup operation. */
export type DesktopResult = z.infer<typeof RemoteDesktopStatusSchema>;
/** Verified endpoint including optional managed account and binding. */
export interface DesktopEndpoint
{
    /** Protocol requested for the desktop. */
    readonly protocol: DesktopProtocol;
    /** Local desktop listener port. */
    readonly port: number;
    /** Selected desktop pack. */
    readonly desktop?: DesktopPack;
    /** Binding of the verified desktop. */
    readonly binding?: string;
    /** Account used for the published desktop. */
    readonly account?: HostManagedAccount;
}

/**
 * Run the connection for the lifetime of the stream.
 * @param stream - Connected transport stream.
 */
type Bridge = (stream: Duplex) => Promise<void>;
/** Device command with its request identifier. */
interface CommandFrame
{
    /** Advertised device command. */
    readonly type: string;
    /** Machine identifier. */
    readonly id: string;
}
/** SSH material for a registered account. */
interface TerminalCredentials
{
    /** Account name. */
    readonly username: string;
    /** Key of the authorized SSH attachment. */
    readonly privateKey: string;
}
/** Credentials for one verified endpoint. */
interface DesktopCredentials
{
    /** Account name. */
    readonly username: string;
    /** Desktop password. */
    readonly password: string;
}
/**
 * Create the request frame for the channel.
 * @param requestId - Unique request identifier for the pending stream.
 * @returns Request frame.
 */
type Command = (requestId: string) => CommandFrame;

/** Commands and streams share the live connection for this enrollment. */
export interface DesktopChannel
{
    /**
     * Check availability without invoking the device.
     * @param enrollmentId - Target enrollment identifier.
     * @param commands - Required device capabilities.
     * @returns Current command availability.
     */
    commandState(
        enrollmentId: string,
        commands: readonly string[],
    ): "ready" | "offline" | "driver_unavailable";

    /**
     * Send a command and validate its bounded response.
     * @param enrollmentId - Target enrollment identifier.
     * @param command - Frame factory for the requested command.
     * @param signal - Cancellation for the current operation.
     * @param options - Payload and bounded response decoder.
     * @returns Validated command result.
     */
    call<T>(
        enrollmentId: string,
        command: Command,
        signal: AbortSignal,
        options: {
            /** Request payload for the device. */
            request: object;
            /** Maximum response length in bytes. */
            maxBytes: number;
            /**
             * Validate and decode the device response.
             * @param value - Raw response after the channel enforces the size limit.
             * @returns The validated command receipt.
             */
            decode: (value: unknown) => T;
        },
    ): Promise<T>;

    /**
     * Open a desktop stream for the lifetime of the supplied bridge.
     * @param enrollmentId - Target enrollment identifier.
     * @param command - Frame factory for the requested command.
     * @param signal - Cancellation for the current operation.
     * @param use - Callback owning the stream lifetime.
     * @param cleanup - Desktop traffic is never a cleanup operation.
     * @param setupSignal - Deadline for opening the stream.
     */
    openStream?(
        enrollmentId: string,
        command: Command,
        signal: AbortSignal,
        use: Bridge,
        cleanup?: false,
        setupSignal?: AbortSignal,
    ): Promise<void>;
}

/** Native work for the selected enrollment. The domain decides when to publish. */
export interface DesktopTransport
{
    /**
     * Check the selected native endpoint before publishing its binding.
     * @param record - Current enrollment of the machine.
     * @param endpoint - Native endpoint to verify.
     * @param relay - Open the channel for an unattached machine.
     */
    verifyConnection(
        record: HostEnrollmentRecord,
        endpoint: DesktopEndpoint,
        relay: (signal: AbortSignal, bridge: Bridge) => Promise<void>,
    ): Promise<void>;

    /**
     * Prepare a terminal only for a previously authorized SSH attachment.
     * @param record - Current enrollment of the machine.
     * @param privateKey - Key of the authorized SSH attachment.
     * @param signal - Cancellation for the current operation.
     * @returns Account and authorized private key.
     */
    terminal(
        record: HostEnrollmentRecord,
        privateKey: string,
        signal: AbortSignal,
    ): Promise<TerminalCredentials>;

    /**
     * Forward Linux VNC over the device's existing SSH attachment.
     * @param record - Current enrollment of the machine.
     * @param privateKey - Key of the authorized SSH attachment.
     * @param bridge - Callback owning the stream lifetime.
     * @param signal - Cancellation for the current operation.
     */
    tunnelVnc(
        record: HostEnrollmentRecord,
        privateKey: string,
        bridge: Bridge,
        signal: AbortSignal,
    ): Promise<void>;
}

/** Dependencies for the lifetime of one Controller's desktop coordinator. */
export interface DeviceRemotePorts
{
    /**
     * Resolve the current registration, including its attachment when present.
     * @param machineId - Registered machine identifier.
     * @returns Current enrollment if one exists.
     */
    findMachine(machineId: string): Promise<HostEnrollmentRecord | undefined>;
    /** Storage for account material and published bindings. */
    readonly secrets: Pick<SecretStore, "get" | "getOrCreate" | "remove">;
    /** Current device command and stream connection. */
    readonly channels?: DesktopChannel;
    /** Native terminal, desktop probe and forwarding operations. */
    readonly transport: DesktopTransport;
}

/** Operations for administrative device access, scoped by machine ID. */
export interface DeviceDesktopAccess
{
    /**
     * Resolve a terminal with the selected attachment's account and key.
     * @param id - Machine identifier.
     * @param signal - Cancellation for the current operation.
     * @returns Account and authorized private key.
     */
    terminal(id: string, signal: AbortSignal): Promise<TerminalCredentials>;
    /**
     * Read the published endpoint and its current binding.
     * @param id - Machine identifier.
     * @returns Published endpoint, when available.
     */
    configuredEndpoint(id: string): Promise<DesktopEndpoint | undefined>;
    /**
     * Read the protocol of the published endpoint.
     * @param id - Machine identifier.
     * @returns Current protocol or null.
     */
    configuredProtocol(id: string): Promise<DesktopProtocol | null>;
    /**
     * Reconcile the registered desktop with current native facts.
     * @param id - Machine identifier.
     * @param protocol - Protocol requested for the desktop.
     * @returns Current desktop status.
     */
    configuration(id: string, protocol: DesktopProtocol): Promise<DesktopConfiguration>;
    /**
     * Return credentials only for the matching registered protocol.
     * @param id - Machine identifier.
     * @param protocol - Protocol requested for the desktop.
     * @returns Credentials for the verified protocol, when available.
     */
    credentials(id: string, protocol: DesktopProtocol): Promise<DesktopCredentials | undefined>;
    /**
     * Enable a desktop or switch to the requested pack.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Result of the setup.
     */
    enable(id: string, desktop?: DesktopPack): Promise<DesktopResult>;
    /**
     * Remove the selected Linux desktop and its authorization.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Configuration after the removal.
     */
    disable(id: string, desktop: DesktopPack): Promise<DesktopConfiguration>;
    /**
     * Resolve the binding for the selected desktop in the same serialized action.
     * @param id - Machine identifier.
     * @param desktop - Selected desktop pack.
     * @returns Binding of the selected pack, when verified.
     */
    openDesktop(id: string, desktop: DesktopPack): Promise<string | undefined>;
    /**
     * Relay a verified endpoint through its device channel.
     * @param enrollmentId - Target enrollment identifier.
     * @param port - Local desktop listener port.
     * @param signal - Cancellation for the current operation.
     * @param use - Callback owning the stream lifetime.
     */
    relay(enrollmentId: string, port: number, signal: AbortSignal, use: Bridge): Promise<void>;
    /**
     * Connect to an attached Linux VNC service.
     * @param id - Machine identifier.
     * @param bridge - Callback owning the stream lifetime.
     * @param signal - Cancellation for the current operation.
     * @returns Whether an attached Linux VNC connection was used.
     */
    tunnelVnc(id: string, bridge: Bridge, signal: AbortSignal): Promise<boolean>;
}

/** A bound connection to a managed device. */
export interface DeviceEndpoint
{
    /** Local relay or attached device address. */
    readonly host: string;
    /** Port of the selected service. */
    readonly port: number;
    /** Changes when the underlying desktop or enrollment changes. */
    readonly binding: string;
    /** Verified host key for an SSH attachment. */
    readonly hostKeyFingerprint?: string;
    /**
     * Transfer traffic through the live device channel.
     * @param use - Callback owning the stream lifetime.
     * @param signal - Cancellation for the session.
     */
    relay?(use: Bridge, signal: AbortSignal): Promise<void>;
}

/** Facts available to administrative target selection. */
export interface DeviceTargetPorts
{
    /** Enrollment lookup used by desktop operations and target resolution. */
    readonly findMachine: DeviceRemotePorts["findMachine"];
    /** Desktop operations available on this Controller. */
    readonly desktop?: Pick<DeviceDesktopAccess, "configuredEndpoint"> &
        Partial<Pick<DeviceDesktopAccess, "relay">>;
    /**
     * Read the current registered and retiring machines.
     * @returns Retirement projections for all managed devices.
     */
    listDevices(): Promise<HostRetirement[]>;
    /**
     * Check the existing full administrator policy.
     * @param actor - Authenticated caller.
     * @returns Whether the caller can manage devices.
     */
    isAdmin(actor: Principal): boolean;
}

/** Administrative targets are resolved independently of tenant leases. */
export interface DeviceTargetAccess
{
    /**
     * List available device protocols for this administrator.
     * @param actor - Authenticated caller.
     * @returns Visible registered devices.
     */
    list(actor: Principal): Promise<RemoteTarget[]>;
    /**
     * Resolve the selected protocol against the current binding.
     * @param actor - Authenticated caller.
     * @param input - Requested device and protocol.
     * @returns Verified endpoint when access is available.
     */
    resolve(actor: Principal, input: OpenRemoteSession): Promise<DeviceEndpoint | undefined>;
    /**
     * Determine whether this device offers a desktop configuration.
     * @param actor - Authenticated caller.
     * @param id - Machine identifier.
     * @returns The setup protocol, null for a device without a desktop, or undefined for an unavailable device.
     */
    desktopSetupProtocol(actor: Principal, id: string): Promise<DesktopProtocol | null | undefined>;
}
