import { LeaseTargets } from "@hitchlet/lease-remote";
import { once } from "node:events";
import { createServer } from "node:net";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import ssh2 from "ssh2";
import WebSocket from "ws";
import { expect, it, vi } from "vitest";
import { createEd25519Fixture } from "./fixtures/ed25519.js";
import { AuthFailure } from "@hitchlet/contracts/application-errors";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import { DeviceDesktop, DeviceTargets } from "@hitchlet/device-remote";
import { NativeDesktopTransport } from "../src/bootstrap/remote/device-desktop.js";
import { registerRemoteRoutes } from "../src/bootstrap/remote/routes.js";
import type { Principal } from "../src/entrypoints/http/http-authenticator.js";

it("uses an independent SSH terminal grant without SSH management for a Go device", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const ssh = new HostEnrollmentSshConnection();
  const managed = vi.spyOn(ssh, "managedLinuxCommand");
  const { publicKey, privateKey } = createEd25519Fixture();
  const get = vi.fn(async () => JSON.stringify({ publicKey, privateKey }));
  const desktop = new DeviceDesktop({
    findMachine: async () => ({
      id,
      machineId: id,
      deviceService: true,
      attachment: {
        identity: id,
        host: "192.0.2.1",
        port: 22,
        hostKey: publicKey,
        account: {
          username: "hitchlet",
          platform: "linux",
          principal: "1000",
          marker: id,
        },
      },
    }),
    transport: new NativeDesktopTransport(ssh),
    secrets: { get, getOrCreate: vi.fn(), remove: vi.fn() },
  });
  expect(await desktop.terminal(id, AbortSignal.timeout(3000))).toEqual({
    username: "hitchlet",
    privateKey,
  });
  expect(managed).not.toHaveBeenCalled();
});

it("keeps independent browser SSH shells open for both leased and registered devices", async () => {
  const { fingerprint, privateKey, publicBlob } = createEd25519Fixture();
  const unexpectedSocketErrors: Error[] = [];
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") unexpectedSocketErrors.push(error);
    });
    client.on("authentication", (context) => {
      if (context.method === "publickey" && context.key.data.equals(publicBlob))
        context.accept();
      else context.reject();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("pty", (acceptPty) => acceptPty());
        session.on("shell", (acceptShell) => acceptShell());
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Expected SSH listener");
  const id = "00000000-0000-4000-8000-000000000001";
  const app = Fastify();
  await app.register(fastifyWebsocket);
  let allowTerminal = true;
  const terminalCredentials = { username: "fixture", privateKey };
  const endpoint = {
    host: "127.0.0.1",
    port: address.port,
    binding: id,
    username: terminalCredentials.username,
    hostKeyFingerprint: fingerprint,
  };
  registerRemoteRoutes(
    app,
    async () => ({
      consumerId: id,
      principalId: id,
      consumerStatus: "active",
      role: "admin",
      scopes: [],
      source: "session",
      csrfHash: "browser",
    }),
    {
      list: async () => [],
      desktopSetupProtocol: async () => null,
      resolve: async (_actor, input) =>
        input.kind === "lease" ? { ...endpoint, generation: 1 } : endpoint,
    },
    {
      get: async () => ({
        ticketId: id,
        leaseId: id,
        leaseVersion: 1,
        generation: 1,
        access: {
          host: endpoint.host,
          port: endpoint.port,
          protocol: "ssh",
          username: endpoint.username,
          hostKeyFingerprint: fingerprint,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        authentication: { kind: "ephemeral_private_key", privateKey },
      }),
    },
    {
      terminal: async () => {
        if (!allowTerminal) throw new Error("No terminal grant");
        return terminalCredentials;
      },
      openDesktop: async () => undefined,
      disable: async () => ({ protocol: null, setupProtocol: "vnc" }),
      configuration: async () => ({ protocol: null, setupProtocol: null }),
      enable: async () => ({ state: "unsupported", protocol: "vnc" }),
      credentials: async () => undefined,
      configuredProtocol: async () => null,
      tunnelVnc: async () => false,
    },
  );
  async function open(kind: "device" | "lease") {
    const response = await app.inject({
      method: "POST",
      url: "/v1/remote/sessions",
      payload: { kind, id, protocol: "ssh" },
    });
    expect(response.statusCode).toBe(201);
    const path =
      "/v1/remote/sessions/" + response.json<{ id: string }>().id + "/ws";
    const socket = new WebSocket(origin.replace("http:", "ws:") + path, {
      origin,
    });
    await once(socket, "open", { signal: AbortSignal.timeout(3000) });
    return socket;
  }
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    allowTerminal = false;
    const failed = await open("device");
    const rejected = once(failed, "close", {
      signal: AbortSignal.timeout(3000),
    });
    failed.send(JSON.stringify({ cols: 80, rows: 24 }));
    expect((await rejected)[0]).toBe(1011);
    allowTerminal = true;
    const lease = await open("lease");
    const leaseReady = once(lease, "message", {
      signal: AbortSignal.timeout(3000),
    });
    lease.send(JSON.stringify({ cols: 80, rows: 24 }));
    expect(String((await leaseReady)[0])).toBe("ready");
    const first = await open("device");
    const firstReady = once(first, "message", {
      signal: AbortSignal.timeout(3000),
    });
    first.send(JSON.stringify({ cols: 80, rows: 24 }));
    expect(String((await firstReady)[0])).toBe("ready");
    const second = await open("device");
    const secondReady = once(second, "message", {
      signal: AbortSignal.timeout(3000),
    });
    second.send(JSON.stringify({ cols: 80, rows: 24 }));
    expect(String((await secondReady)[0])).toBe("ready");
    const firstClosed = once(first, "close", {
      signal: AbortSignal.timeout(3000),
    });
    first.close();
    await firstClosed;
    expect(second.readyState).toBe(WebSocket.OPEN);
    const secondClosed = once(second, "close", {
      signal: AbortSignal.timeout(3000),
    });
    second.close();
    await secondClosed;
    const leaseClosed = once(lease, "close", {
      signal: AbortSignal.timeout(3000),
    });
    lease.close();
    await leaseClosed;
  } finally {
    await app.close();
    await new Promise<void>((resolve) => server.close(resolve));
  }
  expect(unexpectedSocketErrors).toEqual([]);
}, 10000);

it.each(["device", "lease"] as const)(
  "binds a browser VNC session to one authorized %s and closes it when access is revoked",
  async (kind) => {
    const server = createServer((socket) => socket.pipe(socket));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected a TCP listener");
    const app = Fastify();
    await app.register(fastifyWebsocket);
    const id = "00000000-0000-4000-8000-000000000001";
    const target = { id, kind, protocol: "vnc" } as const;
    const alice: Principal = {
      consumerId: id,
      principalId: id,
      consumerStatus: "active",
      role: kind === "lease" ? "consumer" : "admin",
      scopes: kind === "lease" ? ["tickets:write"] : [],
      source: "session",
      csrfHash: "browser-1",
    };
    let enabled = true;
    let graphicalSupported = true;
    const enable = vi.fn(
      async () => ({ protocol: "vnc", state: "ready" }) as const,
    );
    registerRemoteRoutes(
      app,
      async (request, write) => {
        const browser = request.headers["x-fixture"];
        if (
          typeof browser !== "string" ||
          (write && request.headers["x-csrf-token"] !== browser)
        ) {
          throw new AuthFailure("forbidden");
        }
        return { ...alice, csrfHash: browser };
      },
      {
        list: async () => [],
        desktopSetupProtocol: async (actor, machineId) =>
          actor.role !== "admin" || !enabled || machineId !== id
            ? undefined
            : graphicalSupported
              ? "vnc"
              : null,
        resolve: async (_actor, input) =>
          enabled &&
          input.id === id &&
          (input.protocol === "ssh" || graphicalSupported)
            ? {
                host: "127.0.0.1",
                port: address.port,
                binding: id,
                ...(kind === "lease" ? { generation: 1 } : {}),
              }
            : undefined,
      },
      {
        get: async (owner, ticketId, _requestId, generation) => {
          expect(kind).toBe("lease");
          expect([owner, ticketId, generation]).toEqual([id, id, 1]);
          return {
            ticketId,
            leaseId: id,
            leaseVersion: 1,
            generation: 1,
            access: {
              protocol: "vnc",
              host: "127.0.0.1",
              port: address.port,
              username: "workspace",
              hostKeyFingerprint: null,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
            authentication: {
              kind: "ephemeral_password",
              password: "fixture-password",
            },
          };
        },
      },
      {
        credentials: async () => {
          expect(kind).toBe("device");
          return { username: "", password: "fixture-password" };
        },
        configuredProtocol: async () => "vnc",
        configuration: async () => ({ protocol: "vnc", setupProtocol: "vnc" }),
        enable,
        openDesktop: async () => undefined,
        disable: async () => ({ protocol: null, setupProtocol: "vnc" }),
        terminal: async () => {
          throw new Error("Unexpected terminal");
        },
        tunnelVnc: async () => false,
      },
    );
    app.setErrorHandler((error, _request, reply) =>
      reply.code(error instanceof AuthFailure ? 403 : 404).send(),
    );
    await app.ready();
    const options = {
      method: "POST",
      url: "/v1/remote/sessions",
      payload: target,
    } as const;
    const headers = { "x-fixture": "browser-1", "x-csrf-token": "browser-1" };
    const upgrade = {
      host: "local.test",
      origin: "http://local.test",
      ...headers,
    };
    try {
      expect((await app.inject(options)).statusCode).toBe(403);
      expect(
        (
          await app.inject({
            ...options,
            headers,
            payload: { ...target, host: "localhost" },
          })
        ).statusCode,
      ).toBe(404);
      if (kind === "device") {
        const readDesktop = {
          method: "GET",
          url: "/v1/admin/devices/" + id + "/remote-desktop",
          headers,
        } as const;
        const desktop = await app.inject(readDesktop);
        expect(desktop.statusCode).toBe(200);
        expect(desktop.json()).toEqual({
          protocol: "vnc",
          setupProtocol: "vnc",
        });
        expect(
          (await app.inject({ ...readDesktop, method: "POST", payload: {} }))
            .statusCode,
        ).toBe(200);
        expect(enable).toHaveBeenCalledExactlyOnceWith(id);
        graphicalSupported = false;
        const unsupported = await app.inject(readDesktop);
        expect(unsupported.statusCode).toBe(200);
        expect(unsupported.json()).toEqual({
          protocol: null,
          setupProtocol: null,
          reason: "account_unavailable",
        });
        expect(
          (await app.inject({ ...readDesktop, method: "POST", payload: {} }))
            .statusCode,
        ).toBe(404);
        expect(enable).toHaveBeenCalledTimes(1);
        graphicalSupported = true;
      }
      const open = await app.inject({ ...options, headers });
      expect(open.statusCode).toBe(201);
      expect(open.headers["cache-control"]).toBe("no-store");
      expect(open.json().desktop).toMatchObject({
        username: kind === "lease" ? "workspace" : "",
        password: "fixture-password",
      });
      const { id: session } = open.json<{ id: string }>();
      const path = "/v1/remote/sessions/" + session + "/ws";
      await expect(
        app.injectWS(path, {
          headers: { ...upgrade, origin: "http://elsewhere.test" },
        }),
      ).rejects.toThrow("403");
      await expect(
        app.injectWS(path, {
          headers: { ...upgrade, "x-fixture": "browser-2" },
        }),
      ).rejects.toThrow("404");
      const ws = await app.injectWS(path, { headers: upgrade });
      const echoed = once(ws, "message");
      ws.send(Buffer.from("test frame"));
      expect((await echoed)[0].toString()).toBe("test frame");
      await expect(app.injectWS(path, { headers: upgrade })).rejects.toThrow(
        "404",
      );
      enabled = false;
      await once(ws, "close");
    } finally {
      await app.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
  10000,
);

it("only resolves the tenant's own live delivery and keeps devices in the administrator scope", async () => {
  const { RemoteTargets } = await import(
    "../src/workflows/manage-remote/targets.js"
  );
  const id = "00000000-0000-4000-8000-000000000001";
  const tenant: Principal = {
    consumerId: id,
    principalId: id,
    consumerStatus: "active",
    role: "consumer",
    scopes: ["tickets:write"],
    source: "session",
    csrfHash: "session",
  };
  const admin: Principal = {
    ...tenant,
    role: "admin",
    consumerId: "administrator",
  };
  const now = Date.now();
  let revoked = false;
  const amounts = { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1024 };
  const targets = new RemoteTargets(
    new DeviceTargets({
      findMachine: async () => ({
        id,
        machineId: id,
        attachment: {
          identity: id,
          host: "127.0.0.1",
          port: 22,
          hostKey: "ssh-ed25519 YWJj",
        },
      }),
      listDevices: async () => [],
      isAdmin: (actor) => actor.role === "admin",
    }),
    new LeaseTargets({
      tickets: { list: async () => ({ items: [], nextCursor: null }) },
      leases: {
        readLeaseAccessContext: async (ticketId, consumerId) => {
          if (ticketId !== id || consumerId !== tenant.consumerId) return;
          return {
            leaseId: id,
            leaseVersion: 1,
            executionMode: "docker",
            accessSecretRef: "private-key",
            facts: {
              phase: "ready",
              leaseState: "active",
              desiredState: "present",
              observedState: "running",
              claimedAtMs: now,
              generation: 2,
              expiresAtMs: now + 60000,
              networkRevoked: revoked,
              storageRevoked: false,
            },
            readDeliveryAccess: () => ({
              host: "127.0.0.1",
              port: 2022,
              username: "tenant",
              hostKeyFingerprint: "SHA256:example",
            }),
            readAcceptedRequest: () => ({
              image: { versionId: id },
              resources: {
                request: amounts,
                limit: amounts,
                scratchEnforcement: "best_effort",
                isolation: "shared_kernel",
                accelerators: [],
              },
              networkProfileId: id,
              kind: "container",
              allowedArchitectures: ["amd64"],
              allowedProviders: ["docker"],
              locality: "local_only",
              siteIds: ["lab"],
              requiredLabels: {},
              requiredCapabilities: [],
              storage: [],
              access: { protocol: "ssh" },
              lease: {
                requestedSeconds: 900,
                maximumLifetimeSeconds: 86400,
                queueTimeoutSeconds: 1800,
                provisioningTimeoutSeconds: 1200,
                expiryPolicyId: id,
                maximumTtlSeconds: 900,
              },
              labels: {},
            }),
          };
        },
      },
      hasLeaseSecrets: true,
    }),
  );
  const lease = { kind: "lease", id, protocol: "ssh" } as const;
  const device = { kind: "device", id, protocol: "ssh" } as const;
  expect(await targets.resolve(tenant, lease)).toMatchObject({
    port: 2022,
    generation: 2,
  });
  expect(
    await targets.resolve(tenant, { ...lease, protocol: "vnc" }),
  ).toBeUndefined();
  expect(await targets.resolve(tenant, device)).toBeUndefined();
  expect(await targets.resolve(admin, device)).toMatchObject({ port: 22 });
  expect(await targets.resolve(admin, lease)).toBeUndefined();
  revoked = true;
  expect(await targets.resolve(tenant, lease)).toBeUndefined();
});

it.each([
  ["linux", false, "vnc"],
  ["macos", false, "vnc"],
  ["windows", false, "rdp"],
  ["linux", true, "vnc"],
] as const)(
  "reports native desktop setup for %s (Go device: %s)",
  async (platform, deviceService, protocol) => {
    const { RemoteTargets } = await import(
      "../src/workflows/manage-remote/targets.js"
    );
    const id = "00000000-0000-4000-8000-000000000001";
    const actor: Principal = {
      consumerId: id,
      principalId: id,
      consumerStatus: "active",
      role: "admin",
      scopes: [],
      source: "session",
      csrfHash: "session",
    };
    const targets = new RemoteTargets(
      new DeviceTargets({
        findMachine: async () => ({
          id,
          machineId: id,
          deviceService,
          attachment: {
            identity: id,
            host: "127.0.0.1",
            port: 22,
            hostKey: "ssh-ed25519 YWJj",
            account: {
              platform,
              username: "hitchlet",
              principal: "fixture",
              marker: id,
            },
          },
        }),
        listDevices: async () => [],
        isAdmin: (actor) => actor.role === "admin",
      }),
      new LeaseTargets({
        tickets: { list: async () => ({ items: [], nextCursor: null }) },
        leases: { readLeaseAccessContext: async () => undefined },
        hasLeaseSecrets: false,
      }),
    );
    expect(await targets.desktopSetupProtocol(actor, id)).toBe(protocol);
    expect(
      await targets.desktopSetupProtocol({ ...actor, role: "consumer" }, id),
    ).toBeUndefined();
  },
);
