import { once } from "node:events";
import { connect, type Socket } from "node:net";
import type { RawData } from "ws";
import type { RemoteEndpoint } from "./targets.js";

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
