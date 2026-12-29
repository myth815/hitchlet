import { describe, expect, it, vi, type Mocked } from "vitest";
import type {
    DeviceChannelState,
    DeviceEngineInventory,
    DeviceHostState,
    DeviceProfileSample,
    HostInventorySnapshot,
} from "@hitchlet/contracts/admin";
import type {
    DeviceSessionInput,
    DeviceSessionPorts,
    DeviceSessionResult,
} from "../src/ports.js";
import { processDeviceMessage } from "../src/session.js";

/** Active sampling settings read for an enrolled machine. */
type ProfileSettings = Awaited<
    ReturnType<DeviceSessionPorts["deviceSettings"]>
>;

const identity: string = "00000000-0000-4000-8000-000000000001";
const machineId: string = "00000000-0000-4000-8000-000000000002";
const bootId: string = "00000000-0000-4000-8000-000000000003";
const binding: string = "a".repeat(64);
const enrollmentId: string = "enrollment-1";
const nowMs: number = 1_700_000_000_000;
const inventory: HostInventorySnapshot = {
    name: "inventory-host",
    os: "linux",
    version: "24.04",
    architecture: "amd64",
    cpu: "AMD EPYC",
    logicalCpu: 8,
    memoryMiB: 8192,
    diskMiB: 102400,
    addresses: ["192.0.2.10"],
    backends: ["docker"],
    collectedAt: "2026-01-01T00:00:00.000Z",
};
const host: DeviceHostState = { presence: "present" };
const engines: DeviceEngineInventory = { backends: ["docker", "tart"] };
const sample: DeviceProfileSample = {
    revision: 4,
    bootId,
    uptimeMs: 1234,
    metrics: { cpuUsageMicros: 10 },
};
const liveState: DeviceChannelState = {
    type: "state",
    machineId,
    admission: "enabled",
};
const cleanupState: DeviceChannelState = {
    type: "state",
    machineId,
    admission: "draining",
    cleanupOnly: true,
};

/**
 * Create typed fake ports with one mock per action.
 * @returns Ports whose actions expose their Vitest mocks.
 */
function createPorts(): Mocked<DeviceSessionPorts>
{
    return {
        connectDevice: vi.fn<DeviceSessionPorts["connectDevice"]>(),
        syncDevice: vi.fn<DeviceSessionPorts["syncDevice"]>(),
        deviceSettings: vi.fn<DeviceSessionPorts["deviceSettings"]>(),
        recordDevice: vi.fn<DeviceSessionPorts["recordDevice"]>(),
    };
}

/**
 * Build a validated-shape hello message for one test case.
 * @param name - Explicit display name to include, if any.
 * @returns Hello message for the session.
 */
function createHello(name?: string): DeviceSessionInput["message"]
{
    return name === undefined
        ? { type: "hello", identity, inventory, host }
        : { type: "hello", identity, inventory, host, name };
}

/**
 * Build a validated-shape sync message for one test case.
 * @param profile - Sample to include, if any.
 * @returns Sync message for the session.
 */
function createSync(profile?: DeviceProfileSample): DeviceSessionInput["message"]
{
    return profile === undefined
        ? { type: "sync", host, engines }
        : { type: "sync", host, engines, profile };
}

/**
 * Build the connection context for one test case.
 * @param message - Validated device message.
 * @param boundEnrollmentId - Enrollment currently bound to the socket.
 * @returns Session input for the message.
 */
function createInput(
    message: DeviceSessionInput["message"],
    boundEnrollmentId: string | undefined,
): DeviceSessionInput
{
    return {
        message,
        binding,
        enrollmentId: boundEnrollmentId,
        nowMs,
    };
}

describe("device session message processing", () =>
{
    it("enrolls a hello with the inventory name when no name is provided", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        ports.connectDevice.mockResolvedValue({
            state: liveState,
            enrollmentId,
        });

        await expect(
            processDeviceMessage(ports, createInput(createHello(), undefined)),
        ).resolves.toEqual({ state: liveState, enrollmentId });

        expect(ports.connectDevice).toHaveBeenCalledExactlyOnceWith(
            identity,
            binding,
            inventory,
            inventory.name,
            nowMs,
            host,
            true,
            undefined,
        );
        expect(ports.syncDevice).not.toHaveBeenCalled();
        expect(ports.deviceSettings).toHaveBeenCalledExactlyOnceWith(machineId);
        expect(ports.recordDevice).not.toHaveBeenCalled();
    });

    it("enrolls a hello with an explicit display name", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        ports.connectDevice.mockResolvedValue({
            state: liveState,
            enrollmentId,
        });

        await expect(
            processDeviceMessage(
                ports,
                createInput(createHello("studio-mac"), undefined),
            ),
        ).resolves.toEqual({ state: liveState, enrollmentId });

        expect(ports.connectDevice).toHaveBeenCalledExactlyOnceWith(
            identity,
            binding,
            inventory,
            "studio-mac",
            nowMs,
            host,
            true,
            undefined,
        );
    });

    it("returns a denied hello with no binding and no settings lookup", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        ports.connectDevice.mockResolvedValue({
            state: { type: "denied" },
            enrollmentId,
        });

        await expect(
            processDeviceMessage(ports, createInput(createHello(), undefined)),
        ).resolves.toEqual({ state: { type: "denied" } });

        expect(ports.deviceSettings).not.toHaveBeenCalled();
        expect(ports.recordDevice).not.toHaveBeenCalled();
    });

    it("denies a hello when the socket already has a binding", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();

        await expect(
            processDeviceMessage(
                ports,
                createInput(createHello(), enrollmentId),
            ),
        ).resolves.toEqual({ state: { type: "denied" } });

        expect(ports.connectDevice).not.toHaveBeenCalled();
        expect(ports.syncDevice).not.toHaveBeenCalled();
        expect(ports.deviceSettings).not.toHaveBeenCalled();
        expect(ports.recordDevice).not.toHaveBeenCalled();
    });

    it("denies a sync when the socket has no binding", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();

        await expect(
            processDeviceMessage(ports, createInput(createSync(), undefined)),
        ).resolves.toEqual({ state: { type: "denied" } });

        expect(ports.connectDevice).not.toHaveBeenCalled();
        expect(ports.syncDevice).not.toHaveBeenCalled();
        expect(ports.deviceSettings).not.toHaveBeenCalled();
        expect(ports.recordDevice).not.toHaveBeenCalled();
    });

    it("syncs the bound enrollment and preserves its binding", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        ports.syncDevice.mockResolvedValue(liveState);

        await expect(
            processDeviceMessage(
                ports,
                createInput(createSync(), enrollmentId),
            ),
        ).resolves.toEqual({ state: liveState, enrollmentId });

        expect(ports.connectDevice).not.toHaveBeenCalled();
        expect(ports.syncDevice).toHaveBeenCalledExactlyOnceWith(
            enrollmentId,
            nowMs,
            host,
            engines,
            undefined,
        );
    });

    it("returns denied and retired sync states without settings or recording", async () =>
    {
        const deniedPorts: Mocked<DeviceSessionPorts> = createPorts();
        deniedPorts.syncDevice.mockResolvedValue({ type: "denied" });

        await expect(
            processDeviceMessage(
                deniedPorts,
                createInput(createSync(sample), enrollmentId),
            ),
        ).resolves.toEqual({
            state: { type: "denied" },
            enrollmentId,
        });
        expect(deniedPorts.deviceSettings).not.toHaveBeenCalled();
        expect(deniedPorts.recordDevice).not.toHaveBeenCalled();

        const retiredPorts: Mocked<DeviceSessionPorts> = createPorts();
        retiredPorts.syncDevice.mockResolvedValue({ type: "retired" });

        await expect(
            processDeviceMessage(
                retiredPorts,
                createInput(createSync(sample), enrollmentId),
            ),
        ).resolves.toEqual({
            state: { type: "retired" },
            enrollmentId,
        });
        expect(retiredPorts.deviceSettings).not.toHaveBeenCalled();
        expect(retiredPorts.recordDevice).not.toHaveBeenCalled();
    });

    it("skips profile lookup and recording for cleanup-only states", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        ports.syncDevice.mockResolvedValue(cleanupState);
        ports.deviceSettings.mockResolvedValue({
            revision: sample.revision,
            intervalSeconds: 15,
        });

        await expect(
            processDeviceMessage(
                ports,
                createInput(createSync(sample), enrollmentId),
            ),
        ).resolves.toEqual({ state: cleanupState, enrollmentId });

        expect(ports.deviceSettings).not.toHaveBeenCalled();
        expect(ports.recordDevice).not.toHaveBeenCalled();
    });

    it("records a matching profile sample with the Controller time and attaches the profile", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        const profile: ProfileSettings = {
            revision: sample.revision,
            intervalSeconds: 15,
        };
        ports.syncDevice.mockResolvedValue({
            ...liveState,
            admission: "draining",
        } as DeviceChannelState);
        ports.deviceSettings.mockResolvedValue(profile);
        ports.recordDevice.mockResolvedValue(undefined);

        const result: DeviceSessionResult = await processDeviceMessage(
            ports,
            createInput(createSync(sample), enrollmentId),
        );

        expect(result).toEqual({
            state: {
                type: "state",
                machineId,
                admission: "draining",
                profile,
            },
            enrollmentId,
        });
        expect(ports.deviceSettings).toHaveBeenCalledExactlyOnceWith(machineId);
        expect(ports.recordDevice).toHaveBeenCalledExactlyOnceWith(
            machineId,
            sample,
            nowMs,
        );
    });

    it("attaches settings without recording when the profile revision differs", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        const profile: ProfileSettings = {
            revision: sample.revision + 1,
            intervalSeconds: 15,
        };
        ports.syncDevice.mockResolvedValue(liveState);
        ports.deviceSettings.mockResolvedValue(profile);

        await expect(
            processDeviceMessage(
                ports,
                createInput(createSync(sample), enrollmentId),
            ),
        ).resolves.toEqual({
            state: { ...liveState, profile },
            enrollmentId,
        });

        expect(ports.recordDevice).not.toHaveBeenCalled();
    });

    it("returns the state unchanged when no profile settings exist", async () =>
    {
        const ports: Mocked<DeviceSessionPorts> = createPorts();
        ports.syncDevice.mockResolvedValue(liveState);
        ports.deviceSettings.mockResolvedValue(undefined);

        await expect(
            processDeviceMessage(
                ports,
                createInput(createSync(sample), enrollmentId),
            ),
        ).resolves.toEqual({ state: liveState, enrollmentId });

        expect(ports.recordDevice).not.toHaveBeenCalled();
    });

    it("propagates errors from every port action", async () =>
    {
        const connectPorts: Mocked<DeviceSessionPorts> = createPorts();
        connectPorts.connectDevice.mockRejectedValue(new Error("connect failed"));
        await expect(
            processDeviceMessage(
                connectPorts,
                createInput(createHello(), undefined),
            ),
        ).rejects.toThrow("connect failed");

        const syncPorts: Mocked<DeviceSessionPorts> = createPorts();
        syncPorts.syncDevice.mockRejectedValue(new Error("sync failed"));
        await expect(
            processDeviceMessage(
                syncPorts,
                createInput(createSync(), enrollmentId),
            ),
        ).rejects.toThrow("sync failed");

        const settingsPorts: Mocked<DeviceSessionPorts> = createPorts();
        settingsPorts.syncDevice.mockResolvedValue(liveState);
        settingsPorts.deviceSettings.mockRejectedValue(
            new Error("settings failed"),
        );
        await expect(
            processDeviceMessage(
                settingsPorts,
                createInput(createSync(), enrollmentId),
            ),
        ).rejects.toThrow("settings failed");

        const recordPorts: Mocked<DeviceSessionPorts> = createPorts();
        recordPorts.syncDevice.mockResolvedValue(liveState);
        recordPorts.deviceSettings.mockResolvedValue({
            revision: sample.revision,
            intervalSeconds: 15,
        });
        recordPorts.recordDevice.mockRejectedValue(
            new Error("record failed"),
        );
        await expect(
            processDeviceMessage(
                recordPorts,
                createInput(createSync(sample), enrollmentId),
            ),
        ).rejects.toThrow("record failed");
    });
});
