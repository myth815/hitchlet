import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Duplex, PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { registerConsumerTunnel } from "../src/consumer-tunnel.js";

const upstream = vi.hoisted(() => ({ port: 0 }));
vi.mock("node:net", async (original) => {
  const net = await original<typeof import("node:net")>();
  return {
    ...net,
    connect: (_port: number, host: string) => net.connect(upstream.port, host),
  };
});

it("keeps the established tunnel open beyond its admission deadline", async () => {
  const endpoint = createTcpServer((socket) => socket.pipe(socket));
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const address = endpoint.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  upstream.port = address.port;

  const owner = {
    installationId: randomUUID(),
    runtimeIdentityId: randomUUID(),
    nativeEngineId: "fixture-engine",
  };
  const allocation = {
    allocationId: randomUUID(),
    operationId: randomUUID(),
    containerId: "a".repeat(64),
    contractHash: "b".repeat(64),
    generation: 1,
  };
  const server = createServer();
  const close = registerConsumerTunnel(server, "fixture-token", {
    ...owner,
    engine: {
      consumerContainer: async () => ({
        id: allocation.containerId,
        running: true,
        labels: {
          "io.hitchlet.purpose": "tenant",
          "io.hitchlet.installation": owner.installationId,
          "io.hitchlet.runtime": owner.runtimeIdentityId,
          "io.hitchlet.allocation": allocation.allocationId,
          "io.hitchlet.operation": allocation.operationId,
          "io.hitchlet.contract": allocation.contractHash,
          "io.hitchlet.generation": "1",
        },
        networks: { bridge: { IPAddress: "127.0.0.1" } },
      }),
    },
  });
  const fromController = new PassThrough();
  const fromRuntime = new PassThrough();
  const socket = Duplex.from({
    readable: fromController,
    writable: fromRuntime,
  });
  try {
    const expiresAtMs = Date.now() + 400;
    server.emit(
      "connect",
      {
        url: "/v1/consumer-tunnel",
        headers: {
          authorization: "Bearer fixture-token",
          "x-hitchlet-target": Buffer.from(
            JSON.stringify({
              installationId: owner.installationId,
              runtimeIdentityId: owner.runtimeIdentityId,
              ...allocation,
              engineId: owner.nativeEngineId,
              protocol: "ssh",
              expiresAtMs,
            }),
          ).toString("base64url"),
        },
      },
      socket,
      Buffer.alloc(0),
    );
    const [receipt] = await once(fromRuntime, "data", {
      signal: AbortSignal.timeout(1500),
    });
    expect(receipt.toString()).toContain("200 Connection Established");

    await delay(Math.max(0, expiresAtMs - Date.now()) + 25);
    expect(socket.destroyed).toBe(false);
    const reply = once(fromRuntime, "data", {
      signal: AbortSignal.timeout(1500),
    });
    fromController.write("still connected");
    expect((await reply)[0].toString()).toBe("still connected");
  } finally {
    close();
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
  }
});
