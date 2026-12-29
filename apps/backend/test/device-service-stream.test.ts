import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import { expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import { bindDeviceControl } from "../src/entrypoints/device-channel/control.js";

const payloadLimit = 1024 * 1024;
const credential = "installed-device";

async function setup(active: boolean, retireOnSync = false) {
  const relay = new DeviceChannels();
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
    commands: ["fixture.control"],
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

  const sendOpen = (serviceId: string, id: string) =>
    control.send(JSON.stringify({ type: "service.open", serviceId, id }));
  async function refused(serviceId: string, peer = control) {
    const id = randomUUID();
    const reply = once(peer, "message");
    peer.send(JSON.stringify({ type: "service.open", serviceId, id }));
    const [raw] = await reply;
    expect(JSON.parse(String(raw))).toEqual({ type: "service.rejected", id });
  }
  async function open(serviceId: string) {
    const id = randomUUID();
    if (active) {
      const paired = new Promise<WebSocket>((resolve) =>
        peers.set(id, resolve),
      );
      sendOpen(serviceId, id);
      sendOpen(serviceId, id);
      return paired;
    }
    const reply = once(control, "message");
    sendOpen(serviceId, id);
    sendOpen(serviceId, id);
    const [raw] = await reply;
    expect(JSON.parse(String(raw))).toEqual({ type: "service.ready", id });
    const unrelated = new WebSocket(origin + "/data/" + id, {
      headers: { "x-fixture-device": "other-device" },
    });
    expect((await once(unrelated, "close"))[0]).toBe(1008);
    const socket = new WebSocket(origin + "/data/" + id, {
      maxPayload: payloadLimit,
      headers: { "x-fixture-device": credential },
    });
    await once(socket, "open");
    return socket;
  }

  return {
    relay,
    enrollment,
    control,
    connect,
    open,
    refused,
    async close() {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

it.each([false, true])(
  "associates reverse service streams with their live control (active=%s)",
  async (active) => {
    const device = await setup(active);
    const payload = Buffer.alloc(payloadLimit * 2 + 37, "test");
    const signal = AbortSignal.timeout(5000);
    try {
      await device.refused(randomUUID());
      const serviceId = await device.relay.withService(
        device.enrollment,
        signal,
        async (stream) => {
          const [request] = await once(stream, "data", { signal });
          expect(String(request)).toBe("fixture request");
          stream.end(payload);
          await finished(stream, { readable: false, cleanup: true, signal });
        },
        async (serviceId) => {
          const socket = await device.open(serviceId);
          const chunks: Buffer[] = [];
          socket.on("message", (bytes: Buffer) => chunks.push(bytes));
          const state = once(device.control, "message", { signal });
          device.control.send(JSON.stringify({ type: "sync" }));
          expect(JSON.parse(String((await state)[0])).type).toBe("state");
          socket.send(Buffer.from("fixture request"));
          await once(socket, "close", { signal });
          expect(chunks.every((bytes) => bytes.length <= 64 * 1024)).toBe(true);
          expect(Buffer.concat(chunks).equals(payload)).toBe(true);
          return serviceId;
        },
      );
      await device.refused(serviceId);
      expect(device.control.readyState).toBe(WebSocket.OPEN);
    } finally {
      await device.close();
    }
  },
);

it("cancels a live service when its authenticated device retires", async () => {
  const device = await setup(false, true);
  const active = Promise.withResolvers<AbortSignal>();
  const signal = AbortSignal.timeout(5000);
  try {
    await device.relay.withService(
      device.enrollment,
      signal,
      async (stream, transfer) => {
        active.resolve(transfer);
        await finished(stream, { cleanup: true, signal: transfer });
      },
      async (serviceId) => {
        const socket = await device.open(serviceId);
        const closed = once(socket, "close", { signal });
        const transfer = await active.promise;
        expect(transfer.aborted).toBe(false);
        const state = once(device.control, "message", { signal });
        device.control.send(JSON.stringify({ type: "sync" }));
        expect(JSON.parse(String((await state)[0])).cleanupOnly).toBe(true);
        await closed;
        expect(transfer.aborted).toBe(true);
        await device.refused(serviceId);
        expect(device.control.readyState).toBe(WebSocket.OPEN);
      },
    );
  } finally {
    await device.close();
  }
});

it("drains an admitted operation on its original control during replacement", async () => {
  const device = await setup(false);
  const signal = AbortSignal.timeout(5000);
  const retired = once(device.control, "close", { signal });
  try {
    const replacement = await device.relay.withService(
      device.enrollment,
      signal,
      async (stream) => {
        const [request] = await once(stream, "data", { signal });
        stream.end(request);
      },
      async (serviceId) => {
        const next = await device.connect();
        await device.refused(serviceId, next);
        const socket = await device.open(serviceId);
        const reply = once(socket, "message", { signal });
        socket.send(Buffer.from("original stream"));
        expect(String((await reply)[0])).toBe("original stream");
        return next;
      },
    );
    expect((await retired)[0]).toBe(1000);
    expect(replacement.readyState).toBe(WebSocket.OPEN);
  } finally {
    await device.close();
  }
});
