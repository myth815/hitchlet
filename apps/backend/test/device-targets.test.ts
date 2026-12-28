import {
  DeviceAuthority,
  deviceKeyBinding,
} from "../src/entrypoints/device-channel/authority.js";
import { createServer as createHttpsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeviceConnections,
  type DeviceSessionPorts,
} from "@hitchlet/device-session";
import { FileDeviceTargets } from "../src/entrypoints/device-channel/target-file.js";
import { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import { followDeviceTarget } from "../src/entrypoints/device-channel/dial-target.js";

it("buffers the first data frame of each reverse relay and consumes its ready notification only once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "device-target-test-"));
  const identity = randomUUID(),
    enrollment = randomUUID(),
    machine = randomUUID();
  const issuer = await DeviceAuthority.open(randomUUID(), {
    get: async () => {
      throw Object.assign(new Error(), { code: "ENOENT" });
    },
    getOrCreate: async (_ref, data) => data(),
  });
  const key = join(directory, "key");
  const request = execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-subj",
      "/CN=" + identity,
      "-keyout",
      key,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const trust = await issuer.device({ identity, request }, "127.0.0.1");
  const listener = createHttpsServer({
    ca: trust.ca,
    cert: trust.certificate,
    key: await readFile(key),
    requestCert: true,
    rejectUnauthorized: true,
  });
  const server = new WebSocketServer({ server: listener });
  listener.listen(0, "127.0.0.1");
  let connections: DeviceConnections | undefined;
  const channels = new DeviceChannels();
  const dataConnections = new Set<string>();
  const stale = randomUUID();
  server.on("connection", (socket, req) => {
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
    await once(listener, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const targets = join(directory, "targets.json");
    await writeFile(
      targets,
      JSON.stringify([
        {
          identity,
          binding: deviceKeyBinding(trust.certificate),
          origin: "https://127.0.0.1:" + address.port,
        },
      ]),
      { mode: 0o600 },
    );
    const session: DeviceSessionPorts = {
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
    };
    connections = new DeviceConnections(
      new FileDeviceTargets(targets),
      (target) =>
        followDeviceTarget(
          target,
          session,
          channels,
          () => {},
          undefined,
          async () => issuer,
        ),
    );
    await connections.start();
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
    await connections?.close();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    listener.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("schedules one jittered, capped redial per failed upgrade and cancels it when the target is removed", async () => {
  const issuer = await DeviceAuthority.open(randomUUID(), {
    get: async () => {
      throw Object.assign(new Error(), { code: "ENOENT" });
    },
    getOrCreate: async (_ref, data) => data(),
  });
  const directory = await mkdtemp(join(tmpdir(), "device-target-test-"));
  const tls = await issuer.controller("127.0.0.1");
  const server = createHttpsServer(tls);
  let attempts = 0;
  server.on("upgrade", (_request, socket) => {
    attempts++;
    socket.end(
      "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const warn = vi.fn();
  const session: DeviceSessionPorts = {
    connectDevice: vi.fn(),
    syncDevice: vi.fn(),
    deviceSettings: vi.fn(),
    recordDevice: vi.fn(),
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const scheduled = vi.spyOn(globalThis, "setTimeout");
  let stop: (() => void) | undefined;
  try {
    const identity = randomUUID();
    const key = join(directory, "key");
    const request = execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-subj",
        "/CN=" + identity,
        "-keyout",
        key,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const trust = await issuer.device({ identity, request }, "127.0.0.1");
    server.setSecureContext({
      cert: trust.certificate,
      key: await readFile(key),
    });
    stop = followDeviceTarget(
      {
        identity,
        binding: deviceKeyBinding(trust.certificate),
        origin: "https://127.0.0.1:" + address.port,
      },
      session,
      new DeviceChannels(),
      warn,
      undefined,
      async () => issuer,
    );
    const delays = [4500, 9000, 18000, 22500, 22500];
    for (const [index, delay] of delays.entries()) {
      const deadline = Date.now() + 2000;
      while (
        !scheduled.mock.calls.some((call) => call[1] === delay) &&
        Date.now() < deadline
      )
        await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        scheduled.mock.calls.filter((call) => call[1] === delay),
      ).toHaveLength(1);
      expect(attempts).toBe(index + 1);
      scheduled.mockClear();
      if (index === delays.length - 1) stop();
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(warn).toHaveBeenCalledOnce();
    expect(attempts).toBe(delays.length);
  } finally {
    stop?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
