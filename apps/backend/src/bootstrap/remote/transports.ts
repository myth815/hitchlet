import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import { createWebSocketStream, type RawData, type WebSocket } from "ws";
import { z } from "zod";
import { bytes, connectTcp } from "./network.js";
import { address } from "../../workflows/manage-remote/address.js";
import { negotiateRdp } from "./rdcleanpath.js";
import type { RemoteEndpoint } from "@hitchlet/lease-remote";

export async function remoteDesktop(
  ws: WebSocket,
  endpoint: RemoteEndpoint,
  sessionId: string,
  protocol: "rdp" | "vnc",
  signal: AbortSignal,
  tunnelVnc?: (
    bridge: (channel: Duplex) => Promise<void>,
    signal: AbortSignal,
  ) => Promise<boolean>,
) {
  const handshake = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  const stream = () => {
    const browser = createWebSocketStream(ws, { highWaterMark: 64 * 1024 });
    browser.on("error", () => {});
    ws.prependListener("message", rejectText);
    return browser;
  };
  // VNC sends RFB directly. Its initial bytes can arrive while TCP connects.
  let browser = protocol === "vnc" ? stream() : undefined;
  const bridge = async (upstream: Duplex) => {
    browser ??= stream();
    try {
      await Promise.all([
        pipeline(browser, upstream, { signal }),
        pipeline(upstream, browser, { signal }),
      ]);
    } finally {
      upstream.destroy();
    }
  };
  try {
    if (endpoint.relay) {
      const firstMessage =
        protocol === "rdp"
          ? once(ws, "message", { signal: handshake })
          : undefined;
      void firstMessage?.catch(() => undefined);
      await endpoint.relay(async (socket) => {
        const upstream =
          protocol === "rdp"
            ? await negotiateRdp(
                ws,
                address(endpoint),
                sessionId,
                handshake,
                async () => socket,
                firstMessage,
              )
            : socket;
        await bridge(upstream);
      }, signal);
      return;
    }
    if (protocol === "vnc" && (await tunnelVnc?.(bridge, signal))) return;
    const upstream =
      protocol === "rdp"
        ? await negotiateRdp(
            ws,
            address(endpoint),
            sessionId,
            handshake,
            (signal) => connectTcp(endpoint, signal),
          )
        : endpoint.dial
          ? await endpoint.dial(handshake)
          : await connectTcp(endpoint, handshake);
    await bridge(upstream);
  } finally {
    ws.off("message", rejectText);
    browser?.destroy();
  }
  function rejectText(_data: RawData, binary: boolean) {
    if (!binary) ws.close(1003, "Binary protocol required");
  }
}

const size = {
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(2).max(300),
};
const init = z.object(size).strict();

export async function sshTerminal(
  ws: WebSocket,
  endpoint: RemoteEndpoint,
  signal: AbortSignal,
  getCredentials: () => Promise<Pick<ConnectConfig, "username" | "privateKey">>,
) {
  const client = new Client();
  let terminal: ClientChannel | undefined;
  const stop = () => {
    terminal?.destroy();
    client.destroy();
  };
  signal.addEventListener("abort", stop, { once: true });
  client.on("error", () => ws.close(1011, "SSH connection failed"));
  try {
    const wait = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const [data, binary] = await once(ws, "message", { signal: wait });
    if (binary) throw new Error("Invalid SSH initialization");
    const { cols, rows } = init.parse(JSON.parse(bytes(data).toString("utf8")));
    const account = await getCredentials();
    signal.throwIfAborted();
    const upstream = await endpoint.dial?.(wait);
    if (upstream)
      signal.addEventListener("abort", () => upstream.destroy(), {
        once: true,
      });
    client.connect({
      ...account,
      ...(upstream ? { sock: upstream } : {}),
      host: endpoint.host,
      port: endpoint.port,
      readyTimeout: 12000,
      ...(endpoint.generation === undefined
        ? { algorithms: { serverHostKey: ["ssh-ed25519"] as const } }
        : {}),
      hostVerifier: (key: Buffer) =>
        "SHA256:" +
          createHash("sha256")
            .update(key)
            .digest("base64")
            .replace(/=+$/, "") ===
        endpoint.hostKeyFingerprint,
    });
    await once(client, "ready", { signal: wait });
    terminal = await new Promise<ClientChannel>((resolve, reject) => {
      client.shell({ term: "xterm-256color", cols, rows }, (error, channel) => {
        if (error) reject(error);
        else resolve(channel);
      });
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
    signal.throwIfAborted();
    const channel = terminal;
    channel.on("error", () => ws.close(1011, "SSH channel failed"));
    const write = (data: Buffer) => {
      channel.pause();
      ws.send(data, { binary: true }, (error) => {
        if (error) ws.close(1011, "SSH output failed");
        else if (ws.bufferedAmount <= 1024 * 1024) channel.resume();
        else ws.close(1009, "SSH output overflow");
      });
    };
    channel.on("data", write);
    channel.stderr.on("data", write);
    const receive = (data: RawData, binary: boolean) => {
      if (binary) {
        if (channel.writableLength > 1024 * 1024)
          ws.close(1009, "SSH input overflow");
        else channel.write(bytes(data));
        return;
      }
      try {
        const dimensions = z
          .object(size)
          .parse(JSON.parse(bytes(data).toString("utf8")));
        channel.setWindow(dimensions.rows, dimensions.cols, 0, 0);
      } catch {
        ws.close(1003, "Invalid SSH input");
      }
    };
    ws.on("message", receive);
    ws.send("ready");
    try {
      await once(channel, "close", { signal });
    } finally {
      ws.off("message", receive);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}
