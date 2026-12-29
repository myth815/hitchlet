import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { defaultArtifactSourceId } from "@hitchlet/contracts";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import { expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  DockerRegistryRelays,
  type DockerRegistryEvent,
} from "../src/bootstrap/providers/runtime/docker-registry-relays.js";
import {
  DeviceChannels,
  type DeviceChannelEvent,
} from "../src/entrypoints/device-channel/channels.js";
import { bindDeviceControl } from "../src/entrypoints/device-channel/control.js";

const payloadLimit = 1024 * 1024;
const credential = "installed-device";

async function setup(active: boolean, retireOnSync = false) {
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
    commands: ["fixture.control", "docker.registry.open"],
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
    return openData(id);
  }

  async function openData(id: string) {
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
    connections,
    control,
    connect,
    open,
    openData,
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
    let responseBytes = 0;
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
        (bytes) => {
          responseBytes += bytes;
        },
      );
      await device.refused(serviceId);
      expect(responseBytes).toBe(payload.length);
      expect(device.control.readyState).toBe(WebSocket.OPEN);
      expect(device.connections[0]?.direction).toBe(
        active ? "controller_dialled" : "device_dialled",
      );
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
    await expect
      .poll(() => device.connections.map((event) => event.state))
      .toEqual(["initial", "replacement", "replaced"]);
    expect(device.connections[2]?.connectionId).toBe(
      device.connections[0]?.connectionId,
    );
  } finally {
    await device.close();
  }
});

it("reports the observed control close and subsequent reconnection", async () => {
  const device = await setup(false);
  try {
    device.control.terminate();
    await expect
      .poll(() => device.connections[1])
      .toMatchObject({
        phase: "closed",
        state: "disconnected",
        closeCode: 1006,
      });
    const again = await device.connect();
    expect(device.connections[2]).toMatchObject({
      phase: "connected",
      state: "reconnected",
    });
    expect(device.connections[2]?.connectionId).not.toBe(
      device.connections[0]?.connectionId,
    );
    again.close(1000, "fixture peer-supplied secret message");
    await expect
      .poll(() => device.connections[3])
      .toMatchObject({
        phase: "closed",
        state: "graceful",
        closeCode: 1000,
      });
    expect(JSON.stringify(device.connections)).not.toContain(
      "fixture peer-supplied",
    );
  } finally {
    await device.close();
  }
});

it.each(["confirmed", "unconfirmed", "not_started"] as const)(
  "logs Registry bytes and only proven listener cleanup (receipt=%s)",
  async (cleanup) => {
    const device = await setup(false);
    const events: DockerRegistryEvent[] = [];
    const origin = "https://fixture-registry.example";
    const upstreamPassword = "fixture-upstream-password";
    const digest = "sha256:" + "f".repeat(64);
    const ref = `${new URL(origin).host}/fixture/private-image@${digest}`;
    const signal = AbortSignal.timeout(4000);
    const engineId = "fixture-native-engine";
    const operationId = randomUUID();
    const relays = new DockerRegistryRelays(
      {
        find: async () => ({
          source: {
            id: defaultArtifactSourceId,
            name: "Fixture",
            origin,
            cacheOrigin: null,
            version: 1,
            hasCredential: true,
          },
          credentialRef: "fixture-reference",
        }),
        save: async () => true,
      },
      {
        get: async () =>
          JSON.stringify({
            username: "fixture-user",
            password: upstreamPassword,
          }),
      },
      device.relay,
      (entry) => events.push(entry),
    );
    try {
      await relays.find(defaultArtifactSourceId);
      const relay = relays.forDevice(device.enrollment, engineId);
      relay.reportDirect?.({
        operationId,
        stage: "manifest",
        elapsedMs: 5,
        outcome: "failed",
        fallback: true,
      });
      const request = once(device.control, "message", { signal });
      let responseBytes = 0;
      const result = relay.withRegistry(
        { ref, digest, architecture: "arm64" },
        signal,
        async (_address, headers) => {
          const [raw] = await request;
          const { serviceId } = JSON.parse(String(raw));
          const socket = await device.open(serviceId);
          const chunks: Buffer[] = [];
          socket.on("message", (chunk: Buffer) => chunks.push(chunk));
          const registryAuth = headers?.["X-Registry-Auth"];
          if (!registryAuth) throw new Error("Missing daemon credential");
          const daemonAuth = JSON.parse(
            Buffer.from(registryAuth, "base64url").toString(),
          );
          const localAuth = Buffer.from(
            `${daemonAuth.username}:${daemonAuth.password}`,
          ).toString("base64");
          const closed = once(socket, "close", { signal });
          socket.send(
            Buffer.from(
              `GET /v2/ HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic ${localAuth}\r\nConnection: close\r\n\r\n`,
            ),
          );
          await closed;
          const response = Buffer.concat(chunks);
          expect(response.toString()).toContain("HTTP/1.1 200 OK");
          responseBytes = response.length;
        },
        { operationId, stage: "pull", reason: "controller_credentials" },
      );
      void result.catch(() => {});
      const [raw] = await request;
      const { id } = JSON.parse(String(raw));
      const inlet = await device.openData(id);
      if (cleanup === "not_started") {
        inlet.send(Buffer.from('{"ready":false}\n'));
        await expect(result).rejects.toThrow(
          "Docker Registry listener is unavailable",
        );
        expect(events).toHaveLength(2);
        expect(events.at(-1)).toMatchObject({
          operationId,
          phase: "finished",
          outcome: "failed",
          listenerCleanup: cleanup,
          relayedBytes: 0,
        });
        return;
      }
      const release = once(inlet, "message", { signal });
      inlet.send(Buffer.from('{"ready":true}\n'));
      expect((await release)[0]).toEqual(Buffer.of(0));
      if (cleanup === "confirmed") inlet.send(Buffer.from('{"closed":true}\n'));
      else inlet.terminate();
      await result;
      expect(events).toMatchObject([
        {
          event: "docker.registry.operation",
          service: "oci_registry",
          route: "direct",
          reason: "registry_unreachable",
          operationId,
          stage: "manifest",
          outcome: "failed",
          elapsedMs: 5,
          relayedBytes: 0,
        },
        {
          event: "docker.registry.operation",
          service: "oci_registry",
          route: "relay",
          reason: "controller_credentials",
          operationId,
          enrollmentId: device.enrollment,
          engineId,
          stage: "pull",
          phase: "ready",
          relayedBytes: 0,
        },
        {
          route: "relay",
          operationId,
          phase: "finished",
          outcome: "completed",
          relayedBytes: responseBytes,
          listenerCleanup: cleanup,
        },
      ]);
      await expect(
        relay.withRegistry(
          { ref, digest, architecture: "arm64" },
          AbortSignal.abort(),
          async () => {},
          { operationId, stage: "pull", reason: "registry_unreachable" },
        ),
      ).rejects.toBeDefined();
      expect(events.at(-1)).toMatchObject({
        outcome: "cancelled",
        listenerCleanup: "not_started",
        relayedBytes: 0,
      });
      const emitted = JSON.stringify(events);
      for (const value of [
        upstreamPassword,
        ref,
        digest,
        "X-Registry-Auth",
        "127.",
        "fixture-reference",
      ])
        expect(emitted).not.toContain(value);
    } finally {
      await device.close();
    }
  },
);
