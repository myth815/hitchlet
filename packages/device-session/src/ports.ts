import type {
    DeviceChannelMessageSchema,
    DeviceChannelState,
    DeviceEngineInventory,
    DeviceHostState,
    DeviceProfileSample,
    HostInventorySnapshot,
} from "@hitchlet/contracts/admin";
import type { z } from "zod";

/** Validated hello or sync message. */
type Message = z.infer<typeof DeviceChannelMessageSchema>;
/** Discriminant of a live device response. */
type StateResponse = {
    /** Discriminator for an active or cleanup-only session. */
    type: "state";
};
/** Sampling instructions sent with a live device state. */
type ProfileSettings = NonNullable<Extract<DeviceChannelState, StateResponse>["profile"]>;

/** The transport retains the enrollment ID for this connection alone. */
export interface DeviceSessionInput
{
    /** Validated input from the device. */
    readonly message: Message;
    /** Installed identity expected when the Controller opened the socket. */
    readonly expectedIdentity?: string;
    /** Whether a new ledger identity may be bound by this hello. Existing credentials remain authoritative. */
    readonly allowFirstEnrollment?: boolean;
    /** Digest of the connecting device credential. */
    readonly credentialHash: string;
    /** Enrollment bound to the current socket, if any. */
    readonly enrollmentId: string | undefined;
    /** Controller observation time in milliseconds. */
    readonly nowMs: number;
}

/** A denied or retired response must never publish a command channel. */
export interface DeviceSessionResult
{
    /** Reply for the device. */
    readonly state: DeviceChannelState;
    /** Enrollment bound to the current socket, if any. */
    readonly enrollmentId?: string;
}

/** Enrollment and profile actions consumed by one validated device message. */
export interface DeviceSessionPorts
{
    /**
     * Register a new identity or recover its existing enrollment.
     * @param identity - Persistent device identity.
     * @param credentialHash - Digest of the connecting device credential.
     * @param snapshot - Inventory observed by the device.
     * @param displayName - Display name for the enrolled device.
     * @param nowMs - Controller observation time in milliseconds.
     * @param host - Current host observations.
     * @param allowFirstEnrollment - Whether an unregistered identity may claim its first credential.
     * @returns Enrollment and initial state.
     */
    connectDevice(
        identity: string,
        credentialHash: string,
        snapshot: HostInventorySnapshot,
        displayName: string,
        nowMs: number,
        host?: DeviceHostState,
        allowFirstEnrollment?: boolean,
    ): Promise<DeviceSessionResult>;

    /**
     * Refresh only the enrollment bound to the current connection.
     * @param enrollmentId - Target enrollment identifier.
     * @param credentialHash - Digest of the connecting device credential.
     * @param nowMs - Controller observation time in milliseconds.
     * @param host - Current host observations.
     * @param engines - Observed engine inventory.
     * @returns Current device state.
     */
    syncDevice(
        enrollmentId: string,
        credentialHash: string,
        nowMs: number,
        host?: DeviceHostState,
        engines?: DeviceEngineInventory,
    ): Promise<DeviceChannelState>;

    /**
     * Read the active sampling revision for the enrolled machine.
     * @param machineId - Registered machine identifier.
     * @returns Active settings, if sampling is enabled.
     */
    deviceSettings(machineId: string): Promise<ProfileSettings | undefined>;

    /**
     * Record a matching sample using the Controller's observation time.
     * @param machineId - Registered machine identifier.
     * @param sample - Sample for the current revision.
     * @param nowMs - Controller observation time in milliseconds.
     */
    recordDevice(machineId: string, sample: DeviceProfileSample, nowMs: number): Promise<void>;
}

/**
 * Decide the reply and connection binding without owning the socket.
 * @param ports - Enrollment and sampling actions.
 * @param input - Message and connection context.
 * @returns Reply and binding for this connection.
 */
export type ProcessDeviceMessage = (
    ports: DeviceSessionPorts,
    input: DeviceSessionInput,
) => Promise<DeviceSessionResult>;
