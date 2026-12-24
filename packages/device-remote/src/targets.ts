import { createHash } from "node:crypto";
import type { OpenRemoteSession, RemoteProtocol, RemoteTarget } from "@hitchlet/contracts";
import type { HostRetirement } from "@hitchlet/contracts/admin";
import type { Principal } from "@hitchlet/identity";
import type { HostEnrollmentRecord } from "@hitchlet/inventory";
import { protocolFor } from "./desktop.js";
import type
{
    DesktopEndpoint,
    DesktopProtocol,
    DeviceDesktopAccess,
    DeviceEndpoint,
    DeviceTargetAccess,
    DeviceTargetPorts,
} from "./ports.js";

/** Callback owning the lifetime of a relayed transport stream. */
type RelayBridge = Parameters<NonNullable<DeviceEndpoint["relay"]>>[0];

/** Relay operation published by the desktop access port. */
type DesktopRelay = NonNullable<DeviceDesktopAccess["relay"]>;

/**
 * Read the operating system used for protocol selection.
 * @param record - Current enrollment of the machine.
 * @returns Platform reported by the managed account or device service.
 */
function devicePlatform(record: HostEnrollmentRecord): HostEnrollmentRecord["platform"]
{
    return record.attachment?.account?.platform ?? record.platform;
}

/**
 * Collect the protocols offered by one enrollment.
 * @param record - Current enrollment of the machine.
 * @returns SSH first when attached, then the graphical protocol for the platform.
 */
function deviceProtocols(record: HostEnrollmentRecord): RemoteProtocol[]
{
    const platform: HostEnrollmentRecord["platform"] = devicePlatform(record);
    const protocols: RemoteProtocol[] = [];
    if (record.attachment)
    {
        protocols.push("ssh");
    }
    if (platform && (record.attachment || record.deviceService))
    {
        protocols.push(protocolFor(platform));
    }
    return protocols;
}

/**
 * Select the first graphical protocol from a fixed protocol list.
 * @param protocols - Protocols offered by the device.
 * @returns First graphical protocol, when present.
 */
function firstGraphical(protocols: readonly RemoteProtocol[]): DesktopProtocol | undefined
{
    for (const protocol of protocols)
    {
        if (protocol !== "ssh")
        {
            return protocol;
        }
    }
    return undefined;
}

/** Administrative device target selection independent of tenant leases. */
export class DeviceTargets implements DeviceTargetAccess
{
    /**
     * Creates administrative device target selection.
     * @param ports - Administrative device ports supplied by the Controller.
     */
    public constructor(private readonly ports: DeviceTargetPorts)
    {
    }

    /**
     * List available device protocols for this administrator.
     * @param actor - Authenticated caller.
     * @returns Visible registered devices.
     */
    public async list(actor: Principal): Promise<RemoteTarget[]>
    {
        if (!this.ports.isAdmin(actor))
        {
            return [];
        }
        const targets: RemoteTarget[] = [];
        const devices: HostRetirement[] = await this.ports.listDevices();
        for (const device of devices)
        {
            if (device.state !== "registered")
            {
                continue;
            }
            const record: HostEnrollmentRecord | undefined =
                await this.ports.findMachine(device.machineId);
            if (!record || record.retirement)
            {
                continue;
            }
            const protocols: RemoteProtocol[] = deviceProtocols(record);
            if (!protocols.length)
            {
                continue;
            }
            targets.push({
                kind: "device",
                id: device.machineId,
                name: device.name,
                protocols,
            });
        }
        return targets;
    }

    /**
     * Resolve the selected protocol against the current binding.
     * @param actor - Authenticated caller.
     * @param input - Requested device and protocol.
     * @returns Verified endpoint when access is available.
     */
    public async resolve(
        actor: Principal,
        input: OpenRemoteSession,
    ): Promise<DeviceEndpoint | undefined>
    {
        if (input.kind !== "device")
        {
            return undefined;
        }
        const record: HostEnrollmentRecord | undefined = await this.findDevice(actor, input.id);
        if (!record || !deviceProtocols(record).includes(input.protocol))
        {
            return undefined;
        }
        const desktop: DeviceTargetPorts["desktop"] = this.ports.desktop;
        const configured: DesktopEndpoint | undefined =
            input.protocol === "ssh" ? undefined : await desktop?.configuredEndpoint(input.id);
        if (input.desktop && configured?.desktop !== input.desktop)
        {
            return undefined;
        }
        const relay: DesktopRelay | undefined = desktop ? desktop.relay?.bind(desktop) : undefined;
        if (
            configured?.account &&
            configured.protocol === input.protocol &&
            configured.binding &&
            relay
        )
        {
            const configuredPort: number = configured.port;
            const configuredBinding: string = configured.binding;
            return {
                host: "127.0.0.1",
                port: configuredPort,
                binding: configuredBinding,
                relay: (use: RelayBridge, signal: AbortSignal): Promise<void> =>
                    relay(record.id, configuredPort, signal, use),
            };
        }
        if (!record.attachment)
        {
            return undefined;
        }
        const {
            host,
            port: sshPort,
            hostKey,
        }: NonNullable<HostEnrollmentRecord["attachment"]> = record.attachment;
        const port: number | undefined =
            input.protocol === "ssh"
                ? sshPort
                : configured?.protocol === input.protocol
                    ? configured.port
                    : input.protocol === "vnc"
                        ? 5900
                        : desktop
                            ? undefined
                            : 3389;
        if (!port)
        {
            return undefined;
        }
        const hostKeyFingerprint: string =
            "SHA256:" +
            createHash("sha256")
                .update(Buffer.from(hostKey.split(" ")[1] ?? "", "base64"))
                .digest("base64")
                .replace(/=+$/, "");
        return {
            host,
            port,
            binding:
                configured?.protocol === input.protocol ? (configured.binding ?? record.id) : record.id,
            hostKeyFingerprint,
        };
    }

    /**
     * Determine whether this device offers a desktop configuration.
     * @param actor - Authenticated caller.
     * @param id - Machine identifier.
     * @returns The setup protocol, null for a device without a desktop, or undefined for an unavailable device.
     */
    public async desktopSetupProtocol(
        actor: Principal,
        id: string,
    ): Promise<DesktopProtocol | null | undefined>
    {
        const device: HostEnrollmentRecord | undefined = await this.findDevice(actor, id);
        if (!device)
        {
            return undefined;
        }
        const protocol: DesktopProtocol | undefined = firstGraphical(deviceProtocols(device));
        return protocol ?? null;
    }

    /**
     * Read the current managed device for an administrator.
     * @param actor - Authenticated caller.
     * @param id - Machine identifier.
     * @returns Registered non-retiring enrollment when accessible.
     */
    private async findDevice(
        actor: Principal,
        id: string,
    ): Promise<HostEnrollmentRecord | undefined>
    {
        if (!this.ports.isAdmin(actor))
        {
            return undefined;
        }
        const record: HostEnrollmentRecord | undefined = await this.ports.findMachine(id);
        if (record?.machineId === id && !record.retirement)
        {
            return record;
        }
        return undefined;
    }
}
