import { randomUUID } from "node:crypto";
import { createServer, connect } from "node:net";
import { createServer as createHttpsServer } from "node:https";
import {
  RuntimeNetworkHttpClient,
  type RuntimeNetworkStream,
  RuntimeAgentTransportError,
} from "@hitchlet/runtime-client";
import {
  runtimeEngineWorkspaceRequestSchema,
  type RuntimeEngineWorkspaceRequest,
} from "@hitchlet/contracts/internal";
import { DeviceAuthority } from "../src/entrypoints/device-channel/authority.js";
import { DockerSshConnections } from "../src/bootstrap/providers/runtime/docker-connections.js";
import { DeviceDockerChannels } from "../src/bootstrap/providers/runtime/device-docker-channels.js";
import { DeviceProjectServices } from "../src/bootstrap/network/device-project-services.js";
import { NetBirdNetworkGateway } from "../src/bootstrap/network/netbird.js";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { defaultArtifactSourceId } from "@hitchlet/contracts";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer, createWebSocketStream } from "ws";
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

async function setup(active: boolean, retireOnSync = false, network = false) {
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

it("binds only the original peer to the configured NetBird service and rejects delayed authorization", async () => {
  const target = createServer((socket) => {
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const address = target.address();
  if (!address || typeof address === "string")
    throw Error("missing test service");
  const device = await setup(false);
  const endpoint = {
    nodeId: randomUUID(),
    hostname: "h-test",
    image: "netbirdio/netbird@sha256:" + "a".repeat(64),
    allocationId: randomUUID(),
    generation: 1,
    launcherSha256: "1".repeat(64),
    origin: "https://127.0.0.1:" + address.port,
    deviceRelay: true as const,
    isolated: { remoteIpv4: "192.0.2.3", port: 40000 },
    workloadId: "b".repeat(64),
    peerContainerId: "c".repeat(64),
  };
  const row = {
    ticketId: randomUUID(),
    consumerId: randomUUID(),
    installationId: randomUUID(),
    runtimeId: randomUUID(),
    engineId: randomUUID(),
    enrollmentId: device.enrollment,
    origin: endpoint.origin,
    gatewayId: randomUUID(),
    groupId: "group",
    endpoint,
  };
  let live = true;
  const gateway = new NetBirdNetworkGateway(
    {
      gatewayId: row.gatewayId,
      managementOrigin: row.origin,
      tokenFile: "unused",
      routingPeerId: "unused",
      consumers: { [row.consumerId]: row.groupId },
      nodes: { [endpoint.nodeId]: ["192.0.2.0/24"] },
      dockerEndpoints: {
        [endpoint.nodeId]: { ...endpoint, launcherFile: "unused" },
      },
    },
    async () => {
      throw Error("no API credential for device");
    },
    async () => false,
  );
  const service = new DeviceProjectServices(
    { deviceServiceTargets: async () => (live ? [row] : []) },
    gateway,
    device.relay,
  );
  const open = async () => {
    const command = once(device.control, "message");
    const bound = service.bind(
      row.ticketId,
      endpoint.workloadId,
      endpoint.peerContainerId,
    );
    const frame = JSON.parse(String((await command)[0]));
    expect(frame).toMatchObject({
      type: "docker.project.open",
      engineId: row.engineId,
      port: address.port,
      installationId: row.installationId,
      runtimeId: row.runtimeId,
      peerId: endpoint.peerContainerId,
      workloadId: endpoint.workloadId,
      allocationId: endpoint.allocationId,
      generation: endpoint.generation,
    });
    expect(frame).not.toHaveProperty("address");
    expect(frame).not.toHaveProperty("origin");
    const listener = await device.openData(frame.id);
    return { bound, listener, serviceId: frame.serviceId };
  };
  try {
    expect(gateway.endpoints.usesDeviceRelay).toBe(true);
    expect(
      gateway.endpoints.acceptsDeviceRelay(
        endpoint.nodeId,
        "https://127.0.0.2",
        endpoint.image,
      ),
    ).toBe(false);
    await expect(
      service.bind(row.ticketId, "other", endpoint.peerContainerId),
    ).rejects.toThrow("changed");
    const late = await open();
    live = false;
    late.listener.send(Buffer.from('{"ready":true}\n'));
    await expect(late.bound).rejects.toThrow("changed");
    await device.refused(late.serviceId);
    live = true;
    const { listener, bound, serviceId } = await open();
    listener.send(Buffer.from('{"ready":true}\n'));
    await bound;
    const socket = await device.open(serviceId);
    const received = once(socket, "message");
    const message = Buffer.from("inner TLS bytes");
    socket.send(message);
    expect((await received)[0]).toEqual(message);
    // An endpoint exit ends its command stream while control stays live.
    const ended = once(socket, "close", { signal: AbortSignal.timeout(1500) });
    listener.terminate();
    await ended;
    await device.refused(serviceId);
    const originalPeer = endpoint.peerContainerId;
    const obsolete = await open();
    endpoint.peerContainerId = "d".repeat(64);
    obsolete.listener.send(Buffer.from('{"ready":true}\n'));
    await expect(obsolete.bound).rejects.toThrow("changed");
    await device.refused(obsolete.serviceId);
    const successor = await open();
    successor.listener.send(Buffer.from('{"ready":true}\n'));
    await successor.bound;
    await expect(
      service.bind(row.ticketId, endpoint.workloadId, originalPeer),
    ).rejects.toThrow("changed");
    const liveStream = await device.open(successor.serviceId);
    const reply = once(liveStream, "message");
    liveStream.send(message);
    expect((await reply)[0]).toEqual(message);
    const restored = once(device.control, "message");
    endpoint.peerContainerId = "e".repeat(64);
    await service.reconcile();
    const next = JSON.parse(String((await restored)[0]));
    expect(next.peerId).toBe(endpoint.peerContainerId);
    await device.refused(successor.serviceId);
    const nextListener = await device.openData(next.id);
    nextListener.send(Buffer.from('{"ready":true}\n'));
    await service.bind(
      row.ticketId,
      endpoint.workloadId,
      endpoint.peerContainerId,
    );
    live = false;
    await service.reconcile();
    await device.refused(next.serviceId);
  } finally {
    service.close();
    await device.close();
    target.close();
  }
});

it.each([false, true])(
  "uses the declared Linux Runtime capability during normal and cleanup-only sessions (%s)",
  async (supported) => {
    const device = await setup(false, true, supported);
    try {
      const channels = new DeviceDockerChannels(device.relay);
      const route = (cleanup: boolean) =>
        channels.networkStream(
          device.enrollment,
          "engine",
          { id: "agent", port: 8443 },
          cleanup,
        );
      expect(Boolean(route(false))).toBe(supported);
      const retired = once(device.control, "message");
      device.control.send(JSON.stringify({ type: "sync" }));
      expect(JSON.parse(String((await retired)[0])).cleanupOnly).toBe(true);
      expect(
        device.relay.commandState(device.enrollment, ["docker.network.open"]),
      ).toBe("offline");
      expect(Boolean(route(true))).toBe(supported);
      const closed = once(device.control, "close");
      device.control.close();
      await closed;
      // Without evidence of an old driver, a lost session must not cause a local dial.
      expect(route(false)).toBeTypeOf("function");
    } finally {
      await device.close();
    }
  },
);

it.each([false, true])(
  "routes the workspace lifecycle over device streams with inner mTLS (active=%s)",
  async (active) => {
    const identity = {
      installationId: randomUUID(),
      runtimeIdentityId: randomUUID(),
      nativeEngineId: "engine",
    };
    const authority = await DeviceAuthority.open(identity.installationId, {
      get: async () => {
        throw Object.assign(new Error(), { code: "ENOENT" });
      },
      getOrCreate: async (_ref, data) => data(),
    });
    const credentials = await authority.controller();
    const token = randomUUID();
    const location = { kind: "local" as const, path: "/private-engine" };
    const storage = {
      ...location,
      revisionId: randomUUID(),
      backingId: "f".repeat(64),
    };
    const owner = {
      name: "hitchlet-test-workspace",
      allocationId: randomUUID(),
      generation: 1,
      contractHash: "contract",
    };
    let present = false;
    const runtime = createHttpsServer(
      {
        ...(await authority.controller("127.0.0.1")),
        requestCert: true,
        rejectUnauthorized: true,
      },
      async (req, res) => {
        if (
          req.url !== "/v1/engine-workspaces" ||
          req.headers.authorization !== "Bearer " + token
        )
          return res.writeHead(403).end();
        const data = [];
        for await (const part of req) data.push(part);
        const payload = runtimeEngineWorkspaceRequestSchema.parse(
          JSON.parse(Buffer.concat(data).toString()),
        );
        const receipt = {
          ...identity,
          requestId: payload.requestId,
          action: payload.action,
        };
        if (payload.action === "probe")
          return res.end(
            JSON.stringify({
              ...receipt,
              location: { ...payload.location, backingId: storage.backingId },
              availableMiB: 8000,
            }),
          );
        if (
          payload.storage.backingId !== storage.backingId ||
          payload.owner.name !== owner.name
        )
          return res.writeHead(409).end();
        if (payload.action === "prepare") present = true;
        if (payload.action === "remove") present = false;
        return res.end(
          JSON.stringify({
            ...receipt,
            name: owner.name,
            backingId: storage.backingId,
            present,
          }),
        );
      },
    );
    const device = await setup(active, true, true);
    try {
      runtime.listen(0, "127.0.0.1");
      await once(runtime, "listening");
      const listener = runtime.address();
      if (!listener || typeof listener === "string")
        throw Error("missing Runtime listener");
      const agent = {
        id: randomUUID(),
        baseUrl: "https://127.0.0.1:" + listener.port,
      };
      const revision = randomUUID();
      const connections = new DockerSshConnections(
        { connectDockerOverSsh: vi.fn(), activateDockerSshRevision: vi.fn() },
        {
          dockerDeviceRevision: async (id) =>
            id === revision
              ? {
                  enrollmentId: device.enrollment,
                  engineId: identity.nativeEngineId,
                }
              : undefined,
          dockerSshRevision: vi.fn(),
          dockerImageCacheRevision: vi.fn(),
          hyperVGuestDockerTarget: vi.fn(),
          recoveryRevision: vi.fn(),
        },
        { get: vi.fn() },
        undefined,
        new DeviceDockerChannels(device.relay),
      );
      const client = (networkStream: RuntimeNetworkStream | undefined) => {
        if (!networkStream) throw Error("missing Runtime stream");
        return new RuntimeNetworkHttpClient({
          baseUrl: agent.baseUrl,
          networkStream,
          loadCredentials: async () => ({
            token,
            cert: Buffer.from(credentials.cert),
            ca: Buffer.from(credentials.ca),
            key: Buffer.from(credentials.key),
          }),
        });
      };
      const forAllocation = async (cleanup: boolean) => {
        const native = await connections.forRuntimeRevision(
          revision,
          cleanup,
          undefined,
          agent,
        );
        return client(
          "networkStream" in native ? native.networkStream : undefined,
        );
      };
      const invoke = async (
        runtimeClient: RuntimeNetworkHttpClient,
        action: RuntimeEngineWorkspaceRequest["action"],
      ) => {
        const command = once(device.control, "message", {
          signal: AbortSignal.timeout(1500),
        });
        const id = { ...identity, requestId: randomUUID() };
        const [receipt] = await Promise.all([
          runtimeClient.engineWorkspace(
            action === "probe"
              ? { ...id, action, location }
              : { ...id, action, storage, owner },
          ),
          command.then(async ([message]) => {
            const frame = JSON.parse(String(message));
            expect(frame).toEqual({
              type: "docker.network.open",
              id: expect.any(String),
              engineId: identity.nativeEngineId,
              expectedPort: listener.port,
              installationId: identity.installationId,
              runtimeIdentityId: identity.runtimeIdentityId,
              agentId: agent.id,
            });
            const relay = createWebSocketStream(
              await device.commandData(frame.id),
            );
            const socket = connect(listener.port, "127.0.0.1");
            relay.once("close", () => socket.destroy());
            socket.once("close", () => relay.destroy());
            relay.pipe(socket).pipe(relay);
          }),
        ]);
        return receipt;
      };
      await expect(
        connections.runtimeStreamForRevision(randomUUID(), agent),
      ).rejects.toThrow("unavailable");
      await expect(
        connections.runtimeStreamForRevision(revision, {
          ...agent,
          baseUrl: "https://runtime.test",
        }),
      ).resolves.toBeUndefined();
      const probe = client(
        await connections.runtimeStreamForRevision(revision, agent),
      );
      await expect(invoke(probe, "probe")).resolves.toMatchObject({
        location: { ...location, backingId: storage.backingId },
      });
      const provision = await forAllocation(false);
      await expect(invoke(provision, "prepare")).resolves.toMatchObject({
        present: true,
      });
      const sync = once(device.control, "message");
      device.control.send(JSON.stringify({ type: "sync" }));
      expect(JSON.parse(String((await sync)[0])).cleanupOnly).toBe(true);
      const cleanup = await forAllocation(true);
      await expect(
        cleanup.engineWorkspace({
          ...identity,
          requestId: randomUUID(),
          action: "prepare",
          storage,
          owner,
        }),
      ).rejects.toBeInstanceOf(RuntimeAgentTransportError);
      await expect(
        cleanup.engineWorkspace({
          ...identity,
          requestId: randomUUID(),
          action: "remove",
          storage,
          owner,
          nativeEngineId: "other",
        }),
      ).rejects.toBeInstanceOf(RuntimeAgentTransportError);
      await expect(invoke(cleanup, "inspect")).resolves.toMatchObject({
        present: true,
      });
      await expect(invoke(cleanup, "remove")).resolves.toMatchObject({
        present: false,
      });
      await expect(invoke(cleanup, "inspect")).resolves.toMatchObject({
        present: false,
      });
    } finally {
      await device.close();
      runtime.closeAllConnections();
      await new Promise<void>((resolve) => runtime.close(() => resolve()));
    }
  },
);

it("bounds a missing Docker data channel without expiring an established request", async () => {
  const device = await setup(false, false, true);
  const claim = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const docker = new DeviceDockerChannels(device.relay).transport(
      device.enrollment,
      "engine",
      true,
    );
    const open = () =>
      docker.send({ method: "GET", path: "info", signal: claim.signal });
    const lost = new AbortController(),
      established = new AbortController();
    timeout.mockReturnValueOnce(lost.signal);
    const frame = once(device.control, "message");
    const failed = expect(open()).rejects.toThrow("pairing expired");
    await frame;
    lost.abort(new Error("pairing expired"));
    await failed;
    expect(claim.signal.aborted).toBe(false);

    timeout.mockReturnValueOnce(established.signal);
    const next = once(device.control, "message");
    const response = open();
    const { id } = JSON.parse(String((await next)[0]));
    // The upgrade and first HTTP frame can arrive in the same read.
    const channel = device.dataSocket(id);
    const [request] = await once(channel, "message");
    expect(String(request)).toMatch(/^GET \/info HTTP\/1\.1/);
    established.abort();
    channel.send(
      Buffer.from(
        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      ),
    );
    expect(await (await response).text()).toBe("{}");
    expect(claim.signal.aborted).toBe(false);
  } finally {
    timeout.mockRestore();
    claim.abort();
    await device.close();
  }
});
