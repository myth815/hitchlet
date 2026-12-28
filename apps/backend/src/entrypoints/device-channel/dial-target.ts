import { X509Certificate } from "node:crypto";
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
import { bindDeviceControl } from "./control.js";
import {
  deviceKeyBinding,
  managedDeviceHash,
  type DeviceAuthority,
} from "./authority.js";
import type { ConnectionOptions } from "node:tls";

function dial(
  target: DeviceDialTarget,
  path: string,
  signal: AbortSignal,
  onOpen: (socket: WebSocket, peer: X509Certificate) => void,
  clientTLS: ConnectionOptions,
): Promise<void> {
  signal.throwIfAborted();
  const endpoint = new URL(path, target.origin);
  endpoint.protocol = "wss:";
  let verifiedPeer: X509Certificate | undefined;
  const socket = new WebSocket(endpoint, {
    agent: new Agent({
      ...clientTLS,
      rejectUnauthorized: true,
      checkServerIdentity(hostname, peer) {
        const error = checkServerIdentity(hostname, peer);
        if (error) return error;
        const certificate = new X509Certificate(peer.raw);
        if (
          peer.subject.CN !== target.identity ||
          deviceKeyBinding(certificate) !== target.binding
        )
          return new Error("Device identity changed");
        verifiedPeer = certificate;
        return undefined;
      },
    }),
    handshakeTimeout: deviceSyncIntervalMs,
    perMessageDeflate: false,
    maxPayload: path === "/v1/devices/connect" ? 16_384 : 1024 * 1024,
  });
  return new Promise((resolve, reject) => {
    const abort = () => socket.terminate();
    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", reject);
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("Device connection closed"));
    });
    socket.once("open", () => {
      if (!verifiedPeer || signal.aborted) {
        socket.terminate();
        reject(new Error("Device upgrade authentication failed"));
        return;
      }
      signal.removeEventListener("abort", abort);
      onOpen(socket, verifiedPeer);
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
  getAuthority?: () => Promise<Pick<DeviceAuthority, "controller" | "renew">>,
): () => void {
  const lifecycle = new AbortController();
  if (!getAuthority) throw new Error("Missing installation identity");
  const authority = getAuthority;
  const digest = managedDeviceHash(target.binding);
  const host = new URL(target.origin).hostname.replace(/^\[|\]$/g, "");
  const clientTLS = async () => (await authority()).controller();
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
    void clientTLS()
      .then((tls) =>
        dial(
          target,
          "/v1/devices/connect",
          lifecycle.signal,
          (socket, peer) => {
            control = socket;
            socket.once("close", (code, reason) => {
              control = undefined;
              if (
                code === 1000 &&
                reason.toString() === "Device channel replaced"
              )
                return;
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
                trustState: (id, state) => {
                  void authority()
                    .then((current) =>
                      current.renew(channels, id, peer, state, host),
                    )
                    .catch(() => warn("Device renewal deferred"));
                },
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
                dialStream: async (id, signal, accept) =>
                  dial(
                    target,
                    "/v1/devices/streams/" + id,
                    signal,
                    accept,
                    await clientTLS(),
                  ),
              },
            );
          },
          tls,
        ),
      )
      .catch(retry);
  }
  connect();
  return () => {
    clearTimeout(retryTimer);
    lifecycle.abort();
    control?.terminate();
  };
}
