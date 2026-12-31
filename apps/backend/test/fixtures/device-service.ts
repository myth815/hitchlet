import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import { expect } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  DeviceChannels,
  type DeviceChannelEvent,
} from "../../src/entrypoints/device-channel/channels.js";
import { bindDeviceControl } from "../../src/entrypoints/device-channel/control.js";

export const payloadLimit = 1024 * 1024;
const credential = "installed-device";

export async function setupDeviceService(
  active: boolean,
  retireOnSync = false,
  network = false,
) {
  const connections: DeviceChannelEvent[] = [];
  const relay = new DeviceChannels((event) => connections.push(event));
  const enrollment = randomUUID();
  const state = {
    type: "state" as const,
    machineId: randomUUID(),
    admission: "enabled" as const,
  };
  const session: DeviceSessionPorts = {
    connectDevice: async () => ({ state, enrollmentId: enrollment }),
    syncDevice: async () =>
      retireOnSync ? { ...state, cleanupOnly: true } : state,
    deviceSettings: async () => undefined,
    recordDevice: async () => {},
  };
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    maxPayload: payloadLimit,
  });
  await once(server, "listening");
  const listening = server.address();
  if (typeof listening === "string" || !listening)
    throw new Error("No listener");
  const origin = "ws://127.0.0.1:" + listening.port;
  const peers = new Map<string, (socket: WebSocket) => void>();
  server.on("connection", (socket, request) => {
    if (request.url === "/control") {
      bindDeviceControl(socket, credential, session, relay, () => {}, {
        connected() {},
        ...(active && {
          dialStream(id, signal, accept) {
            const data = new WebSocket(origin + "/data/" + id, {
              maxPayload: payloadLimit,
            });
            return new Promise<void>((resolve, reject) => {
              const abort = () => data.terminate();
              signal.addEventListener("abort", abort, { once: true });
              data.on("error", reject);
              data.once("close", () => {
                signal.removeEventListener("abort", abort);
                reject(new Error("Connection closed"));
              });
              data.once("open", () => {
                signal.removeEventListener("abort", abort);
                accept(data);
                resolve();
              });
            });
          },
        }),
      });
      return;
    }
    const id = (request.url ?? "").split("/").at(-1) ?? "";
    if (active) {
      const publish = peers.get(id);
      peers.delete(id);
      if (publish) publish(socket);
      else socket.close(1008);
    } else if (
      !relay.accept(id, String(request.headers["x-fixture-device"]), socket)
    ) {
      socket.close(1008);
    }
  });
  const hello = JSON.stringify({
    type: "hello",
    identity: randomUUID(),
    commands: [
      "fixture.control",
      ...(network ? ["docker.open", "docker.network.open"] : []),
      "docker.registry.open",
      "docker.project.open",
    ],
    inventory: {
      name: "service-stream-test",
      os: "linux",
      version: "test",
      architecture: "arm64",
      cpu: "test",
      logicalCpu: 1,
      memoryMiB: 1024,
      diskMiB: 1024,
      addresses: [],
      backends: [],
      collectedAt: new Date().toISOString(),
    },
  });
  async function connect() {
    const control = new WebSocket(origin + "/control");
    await once(control, "open");
    const reply = once(control, "message");
    control.send(hello);
    await reply;
    return control;
  }
  const control = await connect();

  const sendOpen = (serviceId: string, id: string, peer = control) =>
    peer.send(JSON.stringify({ type: "service.open", serviceId, id }));
  async function refused(serviceId: string, peer = control) {
    const id = randomUUID();
    const reply = once(peer, "message");
    peer.send(JSON.stringify({ type: "service.open", serviceId, id }));
    const [raw] = await reply;
    expect(JSON.parse(String(raw))).toEqual({ type: "service.rejected", id });
  }
  async function open(serviceId: string, peer = control) {
    const id = randomUUID();
    if (active) {
      const paired = new Promise<WebSocket>((resolve) =>
        peers.set(id, resolve),
      );
      sendOpen(serviceId, id, peer);
      sendOpen(serviceId, id, peer);
      return paired;
    }
    const reply = once(peer, "message");
    sendOpen(serviceId, id, peer);
    sendOpen(serviceId, id, peer);
    const [raw] = await reply;
    expect(JSON.parse(String(raw))).toEqual({ type: "service.ready", id });
    const unrelated = new WebSocket(origin + "/data/" + id, {
      headers: { "x-fixture-device": "other-device" },
    });
    expect((await once(unrelated, "close"))[0]).toBe(1008);
    return openData(id);
  }

  function dataSocket(id: string) {
    return new WebSocket(origin + "/data/" + id, {
      maxPayload: payloadLimit,
      headers: { "x-fixture-device": credential },
    });
  }

  async function openData(id: string) {
    const socket = dataSocket(id);
    await once(socket, "open");
    return socket;
  }

  return {
    relay,
    enrollment,
    connections,
    control,
    connect,
    open,
    openData,
    dataSocket,
    commandData(id: string) {
      if (!active) return dataSocket(id);
      const paired = new Promise<WebSocket>((resolve) =>
        peers.set(id, resolve),
      );
      control.send(JSON.stringify({ type: "stream.ready", id }));
      return paired;
    },
    refused,
    async close() {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
