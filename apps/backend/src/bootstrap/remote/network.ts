import { once } from "node:events";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { RawData } from "ws";
import type { RemoteEndpoint } from "../../workflows/manage-remote/targets.js";

export function bytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

export function address({ host, port }: RemoteEndpoint): string {
  return (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
}

export async function connectTcp(
  endpoint: RemoteEndpoint,
  signal: AbortSignal,
): Promise<Socket> {
  const socket = connect({ host: endpoint.host, port: endpoint.port });
  // Keep errors handled between the handshake and the streaming pipeline.
  socket.on("error", () => {});
  try {
    await once(socket, "connect", { signal });
    socket.setNoDelay(true);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export function readBytes(
  socket: Duplex,
  length: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off("readable", check);
      socket.off("close", fail);
      socket.off("end", fail);
      socket.off("error", fail);
      signal.removeEventListener("abort", fail);
    };
    const fail = () => {
      cleanup();
      reject(new Error("Remote upstream closed"));
    };
    const check = () => {
      const data: Buffer | null = socket.read(length);
      if (data !== null) {
        cleanup();
        if (data.length === length) resolve(data);
        else reject(new Error("Truncated remote upstream frame"));
      }
    };
    socket.on("readable", check);
    socket.on("close", fail);
    socket.on("end", fail);
    socket.on("error", fail);
    signal.addEventListener("abort", fail, { once: true });
    if (signal.aborted || socket.destroyed || socket.readableEnded) fail();
    else check();
  });
}
