import { createHash } from "node:crypto";
import {
  DeviceChannelStateSchema,
  DeviceStreamReadySchema,
  deviceSyncIntervalMs,
  deviceSyncTimeoutMs,
} from "@hitchlet/contracts/admin";
import {
  processDeviceMessage,
  type DeviceSessionPorts,
} from "@hitchlet/device-session";
import type { WebSocket } from "ws";
import type { DeviceChannels, DialDeviceStream } from "./channels.js";
import {
  DeviceServiceOpenSchema,
  DeviceWireMessageSchema,
  type DeviceTrustState,
} from "@hitchlet/contracts/internal";

/** The ledger and live data sockets both bind the digest of the installed credential. */
export function deviceCredentialHash(credential: string): string {
  return createHash("sha256").update(credential).digest("hex");
}

export function bindDeviceControl(
  socket: WebSocket,
  credentialHash: string,
  session: DeviceSessionPorts,
  channels: DeviceChannels,
  warn: () => void,
  peer: {
    expectedIdentity?: string;
    allowFirstEnrollment?(identity: string): boolean;
    connected(identity: string): void | (() => void);
    retired?(): void;
    trustState?(enrollmentId: string, state: DeviceTrustState): void;
    dialStream?: DialDeviceStream;
  },
) {
  let enrollmentId: string | undefined;
  let busy = false;
  let lastReply: string | undefined;
  let onAuthenticatedSync: void | (() => void);
  // A listening Go agent collects inventory after the upgrade, within its existing 25 s registration budget.
  let deadline: NodeJS.Timeout | undefined = setTimeout(
    () => socket.close(1008, "Device hello required"),
    peer.dialStream ? 25_000 : deviceSyncIntervalMs,
  );
  deadline.unref();
  socket.once("close", () => clearTimeout(deadline));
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
    if (
      enrollmentId &&
      frame &&
      typeof frame === "object" &&
      "type" in frame &&
      frame.type === "service.open"
    ) {
      const service = DeviceServiceOpenSchema.safeParse(frame);
      if (service.success) {
        channels.openServiceStream(enrollmentId, socket, service.data);
        return;
      }
    }
    if (peer.dialStream && enrollmentId) {
      const ready = DeviceStreamReadySchema.safeParse(frame);
      if (ready.success) {
        channels.openDeviceStream(enrollmentId, socket, ready.data.id);
        return;
      }
    }
    const message = DeviceWireMessageSchema.safeParse(frame);
    if (busy || !message.success) {
      socket.close(1008, "Invalid device message");
      return;
    }
    if (
      enrollmentId &&
      message.data.type === "sync" &&
      channels.isDraining(socket)
    ) {
      if (lastReply) socket.send(lastReply);
      deadline?.refresh();
      return;
    }
    busy = true;
    if (message.data.type === "hello" && !enrollmentId) {
      clearTimeout(deadline);
      deadline = undefined;
    }
    const { trust, ...report } = message.data;
    void processDeviceMessage(session, {
      message: report,
      binding: credentialHash,
      ...(peer.expectedIdentity
        ? { expectedIdentity: peer.expectedIdentity }
        : {}),
      allowFirstEnrollment:
        message.data.type !== "hello" ||
        (peer.allowFirstEnrollment?.(message.data.identity) ?? true),
      enrollmentId,
      nowMs: Date.now(),
    })
      .then(({ state, enrollmentId: binding }) => {
        enrollmentId = binding;
        if (socket.readyState !== socket.OPEN) return;
        const reply = JSON.stringify(DeviceChannelStateSchema.parse(state));
        if (state.type === "retired" && enrollmentId)
          channels.update(enrollmentId, socket, true);
        if (state.type === "retired" && peer.retired) {
          // Older devices close the TCP connection without a close frame
          // after reading the terminal reply. Keep a failed write retryable.
          socket.send(reply, (error) => {
            if (error) return;
            if (socket.readyState === socket.CLOSED) peer.retired?.();
            else socket.once("close", () => peer.retired?.());
          });
          socket.close(1000);
          return;
        }
        lastReply = reply;
        socket.send(reply);
        if (
          state.type === "state" &&
          message.data.type === "hello" &&
          message.data.commands?.length &&
          enrollmentId
        ) {
          channels.connect(
            enrollmentId,
            credentialHash,
            socket,
            message.data.commands,
            state.cleanupOnly === true,
            peer.dialStream,
          );
          onAuthenticatedSync = peer.connected(message.data.identity);
        } else if (state.type === "state" && enrollmentId) {
          channels.update(enrollmentId, socket, state.cleanupOnly === true);
          if (message.data.type === "sync") onAuthenticatedSync?.();
        }
        if (
          state.type === "state" &&
          enrollmentId &&
          !state.cleanupOnly &&
          trust
        )
          peer.trustState?.(enrollmentId, trust);
        if (state.type !== "state") socket.close(1000);
        else if (peer.dialStream) {
          // This end owns redial. A half-open socket must expire with the same sync evidence as inventory.
          if (deadline) deadline.refresh();
          else {
            deadline = setTimeout(
              () => socket.terminate(),
              deviceSyncTimeoutMs,
            );
            deadline.unref();
          }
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
