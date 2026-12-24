import type { OpenRemoteSession, RemoteTarget } from "@hitchlet/contracts";
import type {
    HostEnrollmentAttachment,
    HostManagedAccount,
    HostRetirement,
} from "@hitchlet/contracts/admin";
import type { Principal } from "@hitchlet/identity";
import type { HostEnrollmentRecord } from "@hitchlet/inventory";
import { describe, expect, it } from "vitest";
import type { DesktopEndpoint, DeviceEndpoint, DeviceTargetPorts } from "../src/ports.js";
import { DeviceTargets } from "../src/targets.js";

/** Callback shape of a relayed device transport stream. */
type RelayUse = Parameters<NonNullable<DeviceEndpoint["relay"]>>[0];

/** Desktop ports available to target resolution. */
type DesktopPorts = NonNullable<DeviceTargetPorts["desktop"]>;

/** Desktop fake whose prototype relay depends on its receiver state. */
class PrototypeRelayDesktop implements DesktopPorts
{
    /** Marker proving the prototype method still owns its receiver. */
    private readonly marker: string = "prototype-relay";
    /** Endpoint returned by configuredEndpoint. */
    private readonly configured: DesktopEndpoint;
    /** Enrollment identifier observed by the relay call. */
    public enrollmentId: string | undefined;
    /** Port observed by the relay call. */
    public port: number | undefined;
    /** Signal observed by the relay call. */
    public signal: AbortSignal | undefined;
    /** Callback observed by the relay call. */
    public use: RelayUse | undefined;

    /**
     * Creates a prototype relay desktop fake.
     * @param configured - Configured endpoint returned by the desktop port.
     */
    public constructor(configured: DesktopEndpoint)
    {
        this.configured = configured;
    }

    /**
     * Return the configured endpoint for the requested device.
     * @returns Configured endpoint fixture.
     */
    public async configuredEndpoint(): Promise<DesktopEndpoint | undefined>
    {
        return this.configured;
    }

    /**
     * Relay while relying on the prototype receiver state.
     * @param enrollmentId - Target enrollment identifier.
     * @param port - Local desktop listener port.
     * @param signal - Cancellation for the current operation.
     * @param use - Callback owning the stream lifetime.
     */
    public async relay(
        enrollmentId: string,
        port: number,
        signal: AbortSignal,
        use: RelayUse,
    ): Promise<void>
    {
        if (this.marker !== "prototype-relay")
        {
            throw new Error("relay receiver was lost");
        }
        this.enrollmentId = enrollmentId;
        this.port = port;
        this.signal = signal;
        this.use = use;
        await Promise.resolve(this.marker);
    }
}

const admin: Principal = {
    principalId: "principal-admin",
    consumerId: "consumer-admin",
    consumerStatus: "active",
    role: "admin",
    scopes: ["devices:manage"],
    source: "session",
};

const viewer: Principal = {
    principalId: "principal-viewer",
    consumerId: "consumer-viewer",
    consumerStatus: "active",
    role: "viewer",
    scopes: [],
    source: "session",
};

const expectedFingerprint: string = "SHA256:cJ6AyISHokEeHuTfufIqhhSS0gxHZRUMDHlKvXD4FHw";

const sshMachine: string = "11111111-1111-4111-8111-111111111111";
const goLinuxMachine: string = "22222222-2222-4222-8222-222222222222";
const windowsMachine: string = "33333333-3333-4333-8333-333333333333";
const retiredMachine: string = "44444444-4444-4444-8444-444444444444";
const drainingMachine: string = "55555555-5555-4555-8555-555555555555";
const noProtocolsMachine: string = "66666666-6666-4666-8666-666666666666";
const missingMachine: string = "77777777-7777-4777-8777-777777777777";

const sshAttachment: HostEnrollmentAttachment = {
    identity: "88888888-8888-4888-8888-888888888888",
    host: "192.0.2.10",
    port: 2222,
    hostKey: "ssh-ed25519 AAAA",
};

const windowsAccount: HostManagedAccount = {
    username: "hitchlet",
    platform: "windows",
    principal: "hitchlet-windows",
    marker: "99999999-9999-4999-8999-999999999999",
};

const windowsAttachment: HostEnrollmentAttachment = {
    ...sshAttachment,
    identity: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    account: windowsAccount,
};

/**
 * Builds an enrollment record for target tests.
 * @param id - Enrollment identifier.
 * @param machineId - Published machine identifier.
 * @param attachment - Authorized SSH attachment when present.
 * @param platform - Platform reported by the device service.
 * @param deviceService - Whether the installed device service owns the enrollment.
 * @returns Enrollment record fixture.
 */
function enrollment(
    id: string,
    machineId: string,
    attachment: HostEnrollmentAttachment | null,
    platform?: HostEnrollmentRecord["platform"],
    deviceService?: boolean,
): HostEnrollmentRecord
{
    return {
        id,
        machineId,
        attachment,
        ...(platform ? { platform } : {}),
        ...(deviceService ? { deviceService } : {}),
    };
}

/**
 * Builds a retirement projection for target tests.
 * @param machineId - Published machine identifier.
 * @param state - Current retirement state.
 * @param name - Display name of the machine.
 * @returns Retirement projection fixture.
 */
function retirement(
    machineId: string,
    state: HostRetirement["state"],
    name: string,
): HostRetirement
{
    return {
        machineId,
        name,
        mode: null,
        state,
        affectedTickets: [],
        pendingAllocations: 0,
    };
}

/**
 * Builds administrative device target ports for tests.
 * @param devices - Enrollment records visible to the fake store.
 * @param retirements - Retirement projections returned by listDevices.
 * @param desktop - Desktop access available on the Controller.
 * @returns Fake ports for DeviceTargets.
 */
function createPorts(
    devices: readonly HostEnrollmentRecord[],
    retirements: readonly HostRetirement[] = [],
    desktop?: DesktopPorts,
): DeviceTargetPorts
{
    const records: Map<string, HostEnrollmentRecord> = new Map<string, HostEnrollmentRecord>();
    for (const record of devices)
    {
        if (record.machineId)
        {
            records.set(record.machineId, record);
        }
    }
    return {
        findMachine: async (machineId: string): Promise<HostEnrollmentRecord | undefined> =>
            records.get(machineId),
        listDevices: async (): Promise<HostRetirement[]> => [...retirements],
        isAdmin: (actor: Principal): boolean => actor.role === "admin",
        ...(desktop ? { desktop } : {}),
    };
}

describe("DeviceTargets", () =>
{
    it("lists registered non-retired admin devices with their protocols", async () =>
    {
        const records: HostEnrollmentRecord[] = [
            enrollment("e-ssh", sshMachine, sshAttachment),
            enrollment("e-go", goLinuxMachine, null, "linux", true),
            enrollment("e-attached", windowsMachine, windowsAttachment, "linux"),
            enrollment("e-draining", drainingMachine, sshAttachment),
            {
                ...enrollment("e-retired", retiredMachine, null, "linux", true),
                retirement: "retired",
            },
            enrollment("e-empty", noProtocolsMachine, null),
        ];
        const retirements: HostRetirement[] = [
            retirement(sshMachine, "registered", "SSH only"),
            retirement(goLinuxMachine, "registered", "Go Linux"),
            retirement(windowsMachine, "registered", "Attached Windows"),
            retirement(drainingMachine, "draining", "Draining"),
            retirement(retiredMachine, "registered", "Retired record"),
            retirement(noProtocolsMachine, "registered", "No protocols"),
            retirement(missingMachine, "registered", "Missing record"),
        ];
        const targets: DeviceTargets = new DeviceTargets(createPorts(records, retirements));
        const result: RemoteTarget[] = await targets.list(admin);
        expect(result).toEqual([
            {
                kind: "device",
                id: sshMachine,
                name: "SSH only",
                protocols: ["ssh"],
            },
            {
                kind: "device",
                id: goLinuxMachine,
                name: "Go Linux",
                protocols: ["vnc"],
            },
            {
                kind: "device",
                id: windowsMachine,
                name: "Attached Windows",
                protocols: ["ssh", "rdp"],
            },
        ]);
    });

    it("returns no targets for non-admin callers", async () =>
    {
        const records: HostEnrollmentRecord[] = [
            enrollment("e-ssh", sshMachine, sshAttachment),
        ];
        const retirements: HostRetirement[] = [
            retirement(sshMachine, "registered", "SSH only"),
        ];
        const targets: DeviceTargets = new DeviceTargets(createPorts(records, retirements));
        expect(await targets.list(viewer)).toEqual([]);
    });

    it("resolves an SSH attachment with its fingerprint, port and binding", async () =>
    {
        const record: HostEnrollmentRecord = enrollment("e-ssh", sshMachine, sshAttachment);
        const desktop: DesktopPorts = {
            configuredEndpoint: async (id: string): Promise<DesktopEndpoint | undefined> =>
            {
                throw new Error("configuredEndpoint must not run for SSH: " + id);
            },
        };
        const targets: DeviceTargets = new DeviceTargets(createPorts([record], [], desktop));
        const input: OpenRemoteSession = {
            kind: "device",
            id: sshMachine,
            protocol: "ssh",
        };
        const endpoint: DeviceEndpoint | undefined = await targets.resolve(admin, input);
        expect(endpoint).toEqual({
            host: "192.0.2.10",
            port: 2222,
            binding: "e-ssh",
            hostKeyFingerprint: expectedFingerprint,
        });
        const unsupported: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: sshMachine,
            protocol: "rdp",
        });
        expect(unsupported).toBeUndefined();
    });

    it("resolves a configured VNC pack when it matches and rejects a mismatch", async () =>
    {
        const record: HostEnrollmentRecord = enrollment("e-vnc", sshMachine, sshAttachment, "linux");
        const configured: DesktopEndpoint = {
            protocol: "vnc",
            port: 5901,
            desktop: "xfce",
            binding: "binding-vnc",
        };
        const desktop: DesktopPorts = {
            configuredEndpoint: async (): Promise<DesktopEndpoint | undefined> => configured,
        };
        const targets: DeviceTargets = new DeviceTargets(createPorts([record], [], desktop));
        const matched: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: sshMachine,
            protocol: "vnc",
            desktop: "xfce",
        });
        expect(matched).toEqual({
            host: "192.0.2.10",
            port: 5901,
            binding: "binding-vnc",
            hostKeyFingerprint: expectedFingerprint,
        });
        const mismatched: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: sshMachine,
            protocol: "vnc",
            desktop: "gnome",
        });
        expect(mismatched).toBeUndefined();
    });

    it("resolves a configured RDP pack when it matches and rejects a mismatch", async () =>
    {
        const record: HostEnrollmentRecord = enrollment("e-rdp", windowsMachine, windowsAttachment);
        const configured: DesktopEndpoint = {
            protocol: "rdp",
            port: 3390,
            desktop: "basic",
            binding: "binding-rdp",
        };
        const desktop: DesktopPorts = {
            configuredEndpoint: async (): Promise<DesktopEndpoint | undefined> => configured,
        };
        const targets: DeviceTargets = new DeviceTargets(createPorts([record], [], desktop));
        const matched: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: windowsMachine,
            protocol: "rdp",
            desktop: "basic",
        });
        expect(matched).toEqual({
            host: "192.0.2.10",
            port: 3390,
            binding: "binding-rdp",
            hostKeyFingerprint: expectedFingerprint,
        });
        const mismatched: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: windowsMachine,
            protocol: "rdp",
            desktop: "gnome",
        });
        expect(mismatched).toBeUndefined();
    });

    it("resolves a managed account through the local relay in argument order", async () =>
    {
        const record: HostEnrollmentRecord = enrollment(
            "e-managed",
            windowsMachine,
            null,
            "windows",
            true,
        );
        let relayedEnrollmentId: string | undefined;
        let relayedPort: number | undefined;
        let relayedSignal: AbortSignal | undefined;
        let relayedUse: RelayUse | undefined;
        const relay: NonNullable<DesktopPorts["relay"]> = async (
            enrollmentId: string,
            port: number,
            signal: AbortSignal,
            use: RelayUse,
        ): Promise<void> =>
        {
            relayedEnrollmentId = enrollmentId;
            relayedPort = port;
            relayedSignal = signal;
            relayedUse = use;
        };
        const configured: DesktopEndpoint = {
            protocol: "rdp",
            port: 4100,
            binding: "binding-managed",
            account: windowsAccount,
        };
        const desktop: DesktopPorts = {
            configuredEndpoint: async (): Promise<DesktopEndpoint | undefined> => configured,
            relay,
        };
        const targets: DeviceTargets = new DeviceTargets(createPorts([record], [], desktop));
        const endpoint: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: windowsMachine,
            protocol: "rdp",
        });
        if (!endpoint)
        {
            throw new Error("expected a managed relay endpoint");
        }
        expect(endpoint).toMatchObject({
            host: "127.0.0.1",
            port: 4100,
            binding: "binding-managed",
        });
        expect(Object.keys(endpoint).sort()).toEqual(["binding", "host", "port", "relay"]);
        if (!endpoint.relay)
        {
            throw new Error("expected a relay handler");
        }
        const controller: AbortController = new AbortController();
        const use: RelayUse = async (): Promise<void> => undefined;
        await endpoint.relay(use, controller.signal);
        expect(relayedEnrollmentId).toBe("e-managed");
        expect(relayedPort).toBe(4100);
        expect(relayedSignal).toBe(controller.signal);
        expect(relayedUse).toBe(use);
    });

    it("keeps the desktop receiver when invoking a prototype relay method", async () =>
    {
        const record: HostEnrollmentRecord = enrollment(
            "e-prototype",
            windowsMachine,
            null,
            "windows",
            true,
        );
        const configured: DesktopEndpoint = {
            protocol: "rdp",
            port: 4101,
            binding: "binding-prototype",
            account: windowsAccount,
        };
        const desktop: PrototypeRelayDesktop = new PrototypeRelayDesktop(configured);
        const targets: DeviceTargets = new DeviceTargets(createPorts([record], [], desktop));
        const endpoint: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: windowsMachine,
            protocol: "rdp",
        });
        if (!endpoint)
        {
            throw new Error("expected a managed relay endpoint");
        }
        expect(endpoint).toMatchObject({
            host: "127.0.0.1",
            port: 4101,
            binding: "binding-prototype",
        });
        if (!endpoint.relay)
        {
            throw new Error("expected a relay handler");
        }
        const controller: AbortController = new AbortController();
        const use: RelayUse = async (): Promise<void> => undefined;
        await endpoint.relay(use, controller.signal);
        expect(desktop.enrollmentId).toBe("e-prototype");
        expect(desktop.port).toBe(4101);
        expect(desktop.signal).toBe(controller.signal);
        expect(desktop.use).toBe(use);
    });

    it("uses fallback ports without a desktop service", async () =>
    {
        const records: HostEnrollmentRecord[] = [
            enrollment("e-vnc", sshMachine, sshAttachment, "linux"),
            enrollment("e-rdp", windowsMachine, windowsAttachment),
        ];
        const targets: DeviceTargets = new DeviceTargets(createPorts(records));
        const vnc: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: sshMachine,
            protocol: "vnc",
        });
        expect(vnc).toEqual({
            host: "192.0.2.10",
            port: 5900,
            binding: "e-vnc",
            hostKeyFingerprint: expectedFingerprint,
        });
        const rdp: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: windowsMachine,
            protocol: "rdp",
        });
        expect(rdp).toEqual({
            host: "192.0.2.10",
            port: 3389,
            binding: "e-rdp",
            hostKeyFingerprint: expectedFingerprint,
        });
    });

    it("falls back for VNC and rejects RDP when the desktop service has no configured endpoint", async () =>
    {
        const records: HostEnrollmentRecord[] = [
            enrollment("e-vnc", sshMachine, sshAttachment, "linux"),
            enrollment("e-rdp", windowsMachine, windowsAttachment),
        ];
        const desktop: DesktopPorts = {
            configuredEndpoint: async (): Promise<DesktopEndpoint | undefined> => undefined,
        };
        const targets: DeviceTargets = new DeviceTargets(createPorts(records, [], desktop));
        const vnc: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: sshMachine,
            protocol: "vnc",
        });
        expect(vnc).toEqual({
            host: "192.0.2.10",
            port: 5900,
            binding: "e-vnc",
            hostKeyFingerprint: expectedFingerprint,
        });
        const rdp: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: windowsMachine,
            protocol: "rdp",
        });
        expect(rdp).toBeUndefined();
    });

    it("falls back to the enrollment binding when the configured endpoint has no binding", async () =>
    {
        const record: HostEnrollmentRecord = enrollment("e-binding", sshMachine, sshAttachment, "linux");
        const configured: DesktopEndpoint = {
            protocol: "vnc",
            port: 5902,
        };
        const desktop: DesktopPorts = {
            configuredEndpoint: async (): Promise<DesktopEndpoint | undefined> => configured,
        };
        const targets: DeviceTargets = new DeviceTargets(createPorts([record], [], desktop));
        const endpoint: DeviceEndpoint | undefined = await targets.resolve(admin, {
            kind: "device",
            id: sshMachine,
            protocol: "vnc",
        });
        expect(endpoint).toEqual({
            host: "192.0.2.10",
            port: 5902,
            binding: "e-binding",
            hostKeyFingerprint: expectedFingerprint,
        });
    });

    it("returns undefined for lease targets", async () =>
    {
        const record: HostEnrollmentRecord = enrollment("e-vnc", sshMachine, sshAttachment, "linux");
        const targets: DeviceTargets = new DeviceTargets(createPorts([record]));
        const input: OpenRemoteSession = {
            kind: "lease",
            id: sshMachine,
            protocol: "vnc",
        };
        expect(await targets.resolve(admin, input)).toBeUndefined();
    });

    it("rejects non-admin and retired devices during resolution", async () =>
    {
        const records: HostEnrollmentRecord[] = [
            enrollment("e-active", sshMachine, sshAttachment),
            {
                ...enrollment("e-retired", retiredMachine, sshAttachment),
                retirement: "retired",
            },
            {
                ...enrollment("e-draining", drainingMachine, sshAttachment),
                retirement: "draining",
            },
        ];
        const targets: DeviceTargets = new DeviceTargets(createPorts(records));
        const input: OpenRemoteSession = {
            kind: "device",
            id: sshMachine,
            protocol: "ssh",
        };
        expect(await targets.resolve(viewer, input)).toBeUndefined();
        expect(
            await targets.resolve(admin, {
                kind: "device",
                id: retiredMachine,
                protocol: "ssh",
            }),
        ).toBeUndefined();
        expect(
            await targets.resolve(admin, {
                kind: "device",
                id: drainingMachine,
                protocol: "ssh",
            }),
        ).toBeUndefined();
    });

    it("reports the desktop setup protocol only for visible admin devices", async () =>
    {
        const records: HostEnrollmentRecord[] = [
            enrollment("e-go", goLinuxMachine, null, "linux", true),
            enrollment("e-attached", windowsMachine, windowsAttachment),
            enrollment("e-ssh", sshMachine, sshAttachment),
            {
                ...enrollment("e-retired", retiredMachine, null, "linux", true),
                retirement: "retired",
            },
        ];
        const targets: DeviceTargets = new DeviceTargets(createPorts(records));
        expect(await targets.desktopSetupProtocol(admin, goLinuxMachine)).toBe("vnc");
        expect(await targets.desktopSetupProtocol(admin, windowsMachine)).toBe("rdp");
        expect(await targets.desktopSetupProtocol(admin, sshMachine)).toBeNull();
        expect(await targets.desktopSetupProtocol(admin, retiredMachine)).toBeUndefined();
        expect(await targets.desktopSetupProtocol(admin, missingMachine)).toBeUndefined();
        expect(await targets.desktopSetupProtocol(viewer, goLinuxMachine)).toBeUndefined();
    });
});
