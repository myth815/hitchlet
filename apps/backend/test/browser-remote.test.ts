import { once } from "node:events";
import { createServer } from "node:net";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { AuthFailure } from "@hitchlet/contracts/application-errors";
import { registerRemoteRoutes } from "../src/bootstrap/remote/routes.js";
import type { Principal } from "../src/entrypoints/http/http-authenticator.js";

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
        resolve: async (_actor, input) =>
          enabled && input.id === id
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
        enable: async () => ({ protocol: "vnc", state: "ready" }),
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
        const desktop = await app.inject({
          method: "GET",
          url: "/v1/admin/devices/" + id + "/remote-desktop",
          headers,
        });
        expect(desktop.statusCode).toBe(200);
        expect(desktop.json()).toEqual({ protocol: "vnc" });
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
  const { RemoteTargets } = await import("../src/bootstrap/remote/targets.js");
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
    {
      find: async () => ({
        id,
        machineId: id,
        snapshot: null,
        attachment: {
          identity: id,
          host: "127.0.0.1",
          port: 22,
          hostKey: "ssh-ed25519 YWJj",
        },
      }),
    },
    { list: async () => [] },
    { list: async () => ({ items: [], nextCursor: null }) },
    {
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
    (actor) => actor.role === "admin",
    true,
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
