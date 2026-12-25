import {
  DeviceChannelMessageSchema,
  DeviceChannelStateSchema,
  DeviceStreamReadySchema,
} from "@hitchlet/contracts/admin";
import {
  processDeviceMessage,
  type DeviceSessionPorts,
} from "@hitchlet/device-session";
import type { WebSocket } from "ws";
import type { DeviceChannels, DialDeviceStream } from "./device-channels.js";

export function bindDeviceControl(
  socket: WebSocket,
  credential: string,
  session: DeviceSessionPorts,
  channels: DeviceChannels,
  warn: () => void,
  target?: { identity: string; dialStream: DialDeviceStream },
) {
  let enrollmentId: string | undefined;
  let busy = false;
  let heartbeat: NodeJS.Timeout | undefined;
  const firstMessage = setTimeout(
    () => socket.close(1008, "Device hello required"),
    target ? 25_000 : 10_000,
  );
  firstMessage.unref();
  socket.once("close", () => {
    clearTimeout(firstMessage);
    clearTimeout(heartbeat);
  });
  socket.on("message", (raw, binary) => {
    if (binary || Array.isArray(raw) || raw.byteLength > 16_384) {
      socket.close(1008, "Invalid device message");
      return;
    }
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString("utf8"));
    } catch {
      socket.close(1008, "Invalid device message");
      return;
    }
    if (target && enrollmentId) {
      const ready = DeviceStreamReadySchema.safeParse(frame);
      if (ready.success) {
        channels.openDeviceStream(enrollmentId, socket, ready.data.id);
        return;
      }
    }
    const message = DeviceChannelMessageSchema.safeParse(frame);
    if (
      busy ||
      !message.success ||
      (target &&
        message.data.type === "hello" &&
        message.data.identity !== target.identity)
    ) {
      socket.close(1008, "Invalid device message");
      return;
    }
    busy = true;
    if (message.data.type === "hello" && !enrollmentId)
      clearTimeout(firstMessage);
    void processDeviceMessage(session, {
      message: message.data,
      credentialHash: credential,
      enrollmentId,
      nowMs: Date.now(),
    })
      .then(({ state, enrollmentId: binding }) => {
        enrollmentId = binding;
        if (socket.readyState !== socket.OPEN) return;
        socket.send(JSON.stringify(DeviceChannelStateSchema.parse(state)));
        if (
          state.type === "state" &&
          message.data.type === "hello" &&
          message.data.commands?.length &&
          enrollmentId
        )
          channels.connect(
            enrollmentId,
            credential,
            socket,
            message.data.commands,
            state.cleanupOnly === true,
            target?.dialStream,
          );
        else if (state.type === "state" && enrollmentId)
          channels.update(enrollmentId, socket, state.cleanupOnly === true);
        if (state.type !== "state") socket.close(1000);
        else if (target) {
          clearTimeout(heartbeat);
          heartbeat = setTimeout(() => socket.terminate(), 30_000);
          heartbeat.unref();
        }
      })
      .catch(() => {
        warn();
        socket.close(1011, "Device state unavailable");
      })
      .finally(() => {
        busy = false;
      });
  });
}
