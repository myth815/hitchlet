import { createHmac, timingSafeEqual, X509Certificate } from "node:crypto";
import { checkServerIdentity } from "node:tls";
import { Agent } from "node:https";
import {
  deviceSyncIntervalMs,
  deviceSyncTimeoutMs,
} from "@hitchlet/contracts/admin";
import type {
  DeviceDialTarget,
  DeviceSessionPorts,
} from "@hitchlet/device-session";
import WebSocket from "ws";
import type { DeviceChannels } from "./channels.js";
import { bindDeviceControl, deviceCredentialHash } from "./control.js";

function bearer(credential: string, role: "controller" | "device"): Buffer {
  return Buffer.from(
    "Bearer " +
      createHmac("sha256", credential)
        .update("hitchlet/device-channel/" + role)
        .digest("base64url"),
  );
}

function dial(
  target: DeviceDialTarget,
  path: string,
  signal: AbortSignal,
  onOpen: (socket: WebSocket) => void,
): Promise<void> {
  signal.throwIfAborted();
  const endpoint = new URL(path, target.origin);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const expected = bearer(target.credential, "device");
  if (target.certificate && endpoint.protocol !== "wss:")
    return Promise.reject(new Error("Expected WSS"));
  const certificate =
    target.certificate && new X509Certificate(target.certificate);
  const socket = new WebSocket(endpoint, {
    ...(certificate && {
      agent: new Agent({
        ca: target.certificate,
        rejectUnauthorized: true,
        checkServerIdentity(hostname, peer) {
          return (
            checkServerIdentity(hostname, peer) ??
            (certificate.raw.equals(peer.raw)
              ? undefined
              : new Error("Device certificate changed"))
          );
        },
      }),
    }),
    headers: {
      authorization: bearer(target.credential, "controller").toString(),
    },
    handshakeTimeout: deviceSyncIntervalMs,
    perMessageDeflate: false,
    maxPayload: path === "/v1/devices/connect" ? 16_384 : 1024 * 1024,
  });
  return new Promise((resolve, reject) => {
    const abort = () => socket.terminate();
    signal.addEventListener("abort", abort, { once: true });
    let authenticated = false;
    socket.once("upgrade", (res) => {
      const actual = Buffer.from(res.headers.authorization ?? "");
      authenticated =
        actual.length === expected.length && timingSafeEqual(actual, expected);
    });
    socket.on("error", reject);
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("Device connection closed"));
    });
    socket.once("open", () => {
      if (!authenticated || signal.aborted) {
        socket.terminate();
        reject(new Error("Device upgrade authentication failed"));
        return;
      }
      signal.removeEventListener("abort", abort);
      onOpen(socket);
      resolve();
    });
  });
}

// The agent uses a three-second reconnect base. Spread retries and cap the window at one sync expiry.
const reconnectBaseMs = 3_000;

export function followDeviceTarget(
  target: DeviceDialTarget,
  session: DeviceSessionPorts,
  channels: DeviceChannels,
  warn: (message: string) => void,
  retire?: () => Promise<void>,
): () => void {
  const lifecycle = new AbortController();
  const digest = deviceCredentialHash(target.credential);
  let control: WebSocket | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let windowMs = 2 * reconnectBaseMs;
  let offline = false;
  function retry() {
    if (lifecycle.signal.aborted || retryTimer) return;
    if (!offline) warn("Device connection unavailable; retrying");
    offline = true;
    const delay = windowMs * (0.5 + Math.random() / 2);
    windowMs = Math.min(deviceSyncTimeoutMs, windowMs * 2);
    retryTimer = setTimeout(connect, delay);
    retryTimer.unref();
  }
  function connect() {
    retryTimer = undefined;
    if (lifecycle.signal.aborted) return;
    void dial(target, "/v1/devices/connect", lifecycle.signal, (socket) => {
      control = socket;
      socket.once("close", () => {
        control = undefined;
        retry();
      });
      bindDeviceControl(
        socket,
        digest,
        session,
        channels,
        () => warn("Device session failed"),
        {
          expectedIdentity: target.identity,
          retired() {
            if (retire)
              void retire().catch(() =>
                warn("Device retirement will be retried"),
              );
          },
          connected() {
            windowMs = 2 * reconnectBaseMs;
            offline = false;
          },
          dialStream: (id, signal, accept) =>
            dial(target, "/v1/devices/streams/" + id, signal, accept),
        },
      );
    }).catch(retry);
  }
  connect();
  return () => {
    clearTimeout(retryTimer);
    lifecycle.abort();
    control?.terminate();
  };
}
