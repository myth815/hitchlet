import type { DeviceChannelState } from "@hitchlet/contracts/admin";
import type {
    DeviceSessionInput,
    DeviceSessionPorts,
    DeviceSessionResult,
} from "./ports.js";

/**
 * Decide the reply and connection binding without owning the socket.
 * @param ports - Enrollment and sampling actions.
 * @param input - Validated message and connection context.
 * @returns Reply and binding for this connection.
 */
export async function processDeviceMessage(
    ports: DeviceSessionPorts,
    input: DeviceSessionInput,
): Promise<DeviceSessionResult>
{
    const message: DeviceSessionInput["message"] = input.message;
    const credentialHash: string = input.credentialHash;
    const enrollmentId: string | undefined = input.enrollmentId;
    const nowMs: number = input.nowMs;
    let state: DeviceChannelState;
    let binding: string | undefined;
    if (message.type === "hello" && enrollmentId === undefined)
    {
        if (input.expectedIdentity !== undefined && input.expectedIdentity !== message.identity)
        {
            return { state: { type: "denied" } };
        }
        const result: DeviceSessionResult = await ports.connectDevice(
            message.identity,
            credentialHash,
            message.inventory,
            message.name ?? message.inventory.name,
            nowMs,
            message.host,
            input.allowFirstEnrollment ?? true,
        );
        if (result.state.type === "denied")
        {
            return { state: result.state };
        }
        state = result.state;
        binding = result.enrollmentId;
    }
    else if (message.type === "sync" && enrollmentId !== undefined)
    {
        state = await ports.syncDevice(
            enrollmentId,
            credentialHash,
            nowMs,
            message.host,
            message.engines,
        );
        binding = enrollmentId;
    }
    else
    {
        return { state: { type: "denied" } };
    }
    if (state.type !== "state")
    {
        return createResult(state, binding);
    }
    if (state.cleanupOnly === true)
    {
        return createResult(state, binding);
    }
    const profile: Awaited<ReturnType<DeviceSessionPorts["deviceSettings"]>> =
        await ports.deviceSettings(state.machineId);
    if (
        profile !== undefined &&
        message.type === "sync" &&
        message.profile !== undefined &&
        message.profile.revision === profile.revision
    )
    {
        await ports.recordDevice(state.machineId, message.profile, nowMs);
    }
    return createResult(
        profile === undefined ? state : { ...state, profile },
        binding,
    );
}

/**
 * Combine a reply with the socket binding when one is known.
 * @param state - Reply for the device.
 * @param enrollmentId - Enrollment bound to the connection, if any.
 * @returns Result that omits an absent binding.
 */
function createResult(
    state: DeviceChannelState,
    enrollmentId: string | undefined,
): DeviceSessionResult
{
    return enrollmentId === undefined ? { state } : { state, enrollmentId };
}
