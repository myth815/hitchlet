import { once } from "node:events";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fastify from "fastify";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { DeviceChannels } from "../src/bootstrap/device-channels.js";
import { registerDeviceTargets } from "../src/bootstrap/device-targets.js";

it("buffers the first data frame of each reverse relay and consumes its ready notification only once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "device-target-test-"));
  const credential = randomBytes(32).toString("base64url");
  const identity = randomUUID(),
    enrollment = randomUUID(),
    machine = randomUUID();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const app = fastify();
  const channels = new DeviceChannels();
  const dataConnections = new Set<string>();
  const stale = randomUUID();
  const key = (role: string) =>
    "Bearer " +
    createHmac("sha256", credential)
      .update("hitchlet/device-channel/" + role)
      .digest("base64url");
  server.on("headers", (headers) =>
    headers.push("Authorization: " + key("device")),
  );
  server.on("connection", (socket, req) => {
    if (req.headers.authorization !== key("controller")) {
      socket.close();
      return;
    }
    if (req.url === "/v1/devices/connect") {
      socket.send(
        JSON.stringify({
          type: "hello",
          identity,
          commands: ["fixture.relay"],
          inventory: {
            name: "listener",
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
        }),
      );
      socket.on("message", (raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.type !== "fixture.relay") return;
        for (const id of [stale, frame.id, frame.id])
          socket.send(JSON.stringify({ type: "stream.ready", id }));
      });
    } else {
      const id = req.url?.split("/").pop();
      if (!id) throw new Error("Missing stream id");
      if (dataConnections.has(id)) throw new Error("Duplicate stream dial");
      dataConnections.add(id);
      socket.send(Buffer.from("RFB 003.008\n" + id));
      socket.close();
    }
  });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const targets = join(directory, "targets.json");
    await writeFile(
      targets,
      JSON.stringify([
        { identity, credential, origin: "http://127.0.0.1:" + address.port },
      ]),
      { mode: 0o600 },
    );
    registerDeviceTargets(
      app,
      targets,
      {
        connectDevice: async () => ({
          state: { type: "state", machineId: machine, admission: "enabled" },
          enrollmentId: enrollment,
        }),
        syncDevice: async () => ({
          type: "state",
          machineId: machine,
          admission: "enabled",
        }),
        deviceSettings: async () => undefined,
        recordDevice: async () => {},
      },
      channels,
    );
    await app.ready();
    await expect
      .poll(() => channels.commandState(enrollment, ["fixture.relay"]))
      .toBe("ready");
    async function relay() {
      let id = "";
      const greeting = await channels.openStream(
        enrollment,
        (streamId) => {
          id = streamId;
          return { type: "fixture.relay", id };
        },
        AbortSignal.timeout(3000),
        async (stream) => {
          const data: Buffer[] = [];
          for await (const chunk of stream) data.push(Buffer.from(chunk));
          return Buffer.concat(data).toString();
        },
      );
      expect(greeting).toBe("RFB 003.008\n" + id);
    }
    await Promise.all([relay(), relay()]);
    expect(dataConnections.size).toBe(2);
    expect(dataConnections.has(stale)).toBe(false);
  } finally {
    await app.close();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
