import { fixtureSeedLogto } from "./fixtures/logto.js";
import { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import WebSocket from "ws";
import {
  DeviceChannelStateSchema,
  DeviceDockerOpenSchema,
  MachineDependencyViewSchema,
} from "@hitchlet/contracts/admin";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";

import { DeviceDockerChannels } from "../src/bootstrap/providers/runtime/device-docker-channels.js";

it("reconnects one device, fences other credentials, and returns current admission", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-device-service-"));
  const storage = await openStorage(directory);
  const users = await fixtureSeedLogto(
    storage,
    directory,
    await initializeSimulatorLedger(storage),
  );
  const origin = "http://hitchlet.test:14301";
  const deviceChannels = new DeviceChannels();
  const dockerChannels = new DeviceDockerChannels(deviceChannels);
  const app = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      HITCHLET_LOGTO_FILE: users.logto.configFile,
      GUI_DIR: directory,
      HITCHLET_ENROLLMENT_ORIGIN: origin,
      HITCHLET_DEVICE_INSECURE_WS: "true",
      HITCHLET_DEVICE_BIN_DIR: directory,
      LOG_LEVEL: "silent",
    }),
    { storage, deviceChannels },
  );
  const headers = { authorization: "Bearer " + users.adminToken };
  const identity = randomUUID();
  const credential = randomBytes(32).toString("base64url");
  const message = {
    type: "hello",
    commands: ["docker.open", "fixture.inspect", "device.power"],
    identity,
    inventory: {
      name: "ubuntu-device",
      os: "linux",
      architecture: "arm64",
      version: "Ubuntu 24.04",
      cpu: "fixture",
      logicalCpu: 4,
      memoryMiB: 4096,
      diskMiB: 8192,
      acRecovery: "always",
      addresses: [],
      backends: ["docker"],
      collectedAt: new Date().toISOString(),
    },
  };
  try {
    const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace(
      "http:",
      "ws:",
    );
    const connect = (path: string, credential: string) =>
      new WebSocket(address + path, {
        headers: { authorization: "Bearer " + credential },
      });
    const setup = await app.inject({
      url: "/v1/host-enrollments/setup",
      headers,
    });
    const enrollmentSetup = (deviceOrigin: string) => ({
      deviceOrigin,
      insecureWs: true,
      cleanup: {
        sh: deviceOrigin + "/join/CleanMachine.sh",
        cmd: deviceOrigin + "/join/CleanMachine.cmd",
      },
    });
    expect(setup.statusCode).toBe(200);
    expect(setup.json()).toEqual(enrollmentSetup(origin));
    const settingsUrl = "/v1/admin/controller-address";
    const settings = () => app.inject({ url: settingsUrl, headers });
    const save = (value: string | null) =>
      app.inject({
        method: "PUT",
        url: settingsUrl,
        headers,
        payload: { origin: value },
      });
    expect(
      (
        await app.inject({
          method: "PUT",
          url: settingsUrl,
          payload: { origin: null },
        })
      ).statusCode,
    ).toBe(401);
    expect((await settings()).json()).toEqual({
      origin: null,
      deploymentOrigin: origin,
    });
    expect((await save("https://hitchlet.test/join")).statusCode).toBe(422);
    const configured = "http://devices.hitchlet.test:16443";
    expect((await save("http://Devices.Hitchlet.test:16443/")).json()).toEqual({
      origin: configured,
      deploymentOrigin: origin,
    });
    expect((await settings()).json().origin).toBe(configured);
    expect(
      (await app.inject({ url: "/v1/host-enrollments/setup", headers })).json(),
    ).toEqual(enrollmentSetup(configured));
    await writeFile(join(directory, "hitchlet-linux-arm64"), "binary fixture");
    const binary = await app.inject({ url: "/join/device/linux/aarch64" });
    expect(binary.body).toBe("binary fixture");
    expect(binary.headers["content-type"]).toMatch("application/octet-stream");
    const windows = "/join/device/windows/AMD64";
    await writeFile(join(directory, "hitchlet-windows-amd64.exe"), "installer");
    await writeFile(
      join(directory, "hitchlet-windows-amd64.exe.pwsh.zip"),
      "runtime",
    );
    expect((await app.inject(windows)).body).toBe("installer");
    expect((await app.inject(windows + "?runtime=pwsh")).body).toBe("runtime");
    expect(
      (await app.inject("/join/device/linux/aarch64?runtime=pwsh")).statusCode,
    ).toBe(404);
    async function handshake(secret: string, name?: string, hello = message) {
      const socket = await app.injectWS("/v1/devices/connect", {
        headers: { authorization: "Bearer " + secret },
      });
      const response = once(socket, "message");
      socket.send(JSON.stringify({ ...hello, name }));
      const [bytes] = await response;
      const state = DeviceChannelStateSchema.parse(JSON.parse(String(bytes)));
      return { socket, state };
    }
    const connectionsUrl = "/v1/host-enrollments/device-connections";
    const unknown = await app.inject({
      method: "PUT",
      url: connectionsUrl + "/" + identity,
      headers,
      payload: { direction: "controller", origin: "https://127.0.0.1:9443" },
    });
    expect(unknown.statusCode).toBe(422);
    const first = await handshake(credential);
    await expect
      .poll(async () =>
        (await app.inject({ url: connectionsUrl, headers })).json(),
      )
      .toEqual([]);
    expect(first.state).toMatchObject({ type: "state", admission: "enabled" });
    if (first.state.type !== "state")
      throw new Error("Missing device identity");
    const machineId = first.state.machineId;
    const powerSettings = async () =>
      (
        await app.inject({
          url: `/v1/machines/${machineId}/power-settings`,
          headers,
        })
      ).json();
    expect(await powerSettings()).toMatchObject({
      reportedAcRecovery: "always",
      acRecoveryFallback: null,
    });
    const powerUrl = `/v1/machines/${machineId}/device-power`;
    expect((await app.inject({ url: powerUrl, headers })).json()).toMatchObject(
      {
        connected: true,
        shutdown: true,
        restart: true,
        wake: false,
      },
    );
    const power = (action: string, authenticated = true) =>
      app.inject({
        method: "POST",
        url: powerUrl,
        headers: authenticated ? headers : {},
        payload: { action },
      });
    expect((await power("shutdown", false)).statusCode).toBe(401);
    expect((await power("shell")).statusCode).toBe(422);
    expect((await power("wake")).statusCode).toBe(409);
    for (const [action, state] of [
      ["restart", "rejected"],
      ["shutdown", "rejected"],
    ] as const) {
      const frame = once(first.socket, "message");
      const response = power(action);
      const [raw] = await frame;
      const command = JSON.parse(String(raw));
      expect(command).toMatchObject({
        type: "device.power",
        id: expect.any(String),
      });
      const stream = connect("/v1/devices/streams/" + command.id, credential);
      const [payload] = await once(stream, "message");
      expect(JSON.parse(String(payload))).toEqual({ action });
      stream.send(Buffer.from(JSON.stringify({ action, state })));
      stream.close();
      expect((await response).json()).toEqual({ action, state });
    }
    async function viewMachine() {
      const response = await app.inject({
        url: "/v1/machines",
        headers,
      });
      expect(response.statusCode).toBe(200);
      const payload: unknown = response.json();
      const machine = MachineDependencyViewSchema.array()
        .parse(payload)
        .find((entry) => entry.machineId === machineId);
      if (!machine) throw new Error("Registered machine is missing");
      return machine;
    }
    const hostPhase = (machine: Awaited<ReturnType<typeof viewMachine>>) =>
      machine.dependencyTree.find((node) => node.key === `machine:${machineId}`)
        ?.status;
    const machine = await viewMachine();
    expect(hostPhase(machine)).toMatchObject({
      kind: "host",
      state: "running",
      phase: "running",
    });
    expect(machine.usageMode).toBe("dedicated");
    expect(machine.humanPresence).toBe("unknown");
    const useModeUrl = `/v1/machines/${machineId}/usage-mode`;
    const changeMode = (usageMode: string, authorised = true) =>
      app.inject({
        method: "PUT",
        url: useModeUrl,
        headers: authorised ? headers : {},
        payload: { usageMode },
      });
    expect((await changeMode("shared", false)).statusCode).toBe(401);
    expect((await changeMode("invalid")).statusCode).toBe(422);
    const shared = await changeMode("shared");
    expect(shared.statusCode).toBe(200);
    expect(shared.json()).toEqual({ machineId, usageMode: "shared" });
    const sharedView = await viewMachine();
    expect(sharedView.version).toBe(machine.version + 1);
    expect((await changeMode("shared")).statusCode).toBe(200);
    expect((await viewMachine()).version).toBe(sharedView.version);
    expect(machine.canAdmitTenants).toBe(false);
    const replaced = once(first.socket, "close");
    const impostor = await handshake(randomBytes(32).toString("base64url"));
    expect(impostor.state).toEqual({ type: "denied" });
    impostor.socket.close();
    const reconnect = await handshake(credential, "ignored registration name", {
      ...message,
      inventory: {
        ...message.inventory,
        physicalCores: 2,
        acRecovery: "lastState",
      },
    });
    const inventory = await app.inject({
      url: `/v1/machines/${machineId}/device-inventory`,
      headers,
    });
    expect(inventory.statusCode).toBe(200);
    expect(inventory.json().snapshot).toMatchObject({
      physicalCores: 2,
      logicalCpu: 4,
    });
    expect(await powerSettings()).toMatchObject({
      reportedAcRecovery: "lastState",
      acRecoveryFallback: null,
    });
    expect(reconnect.state).toEqual(first.state);
    expect((await replaced)[0]).toBe(1000);
    await storage.run("UPDATE machines SET admission='disabled' WHERE id=?", [
      machineId,
    ]);
    await storage.run(
      "UPDATE host_enrollments SET device_last_seen_at_ms=? WHERE machine_id=?",
      [Date.now() - 31_000, machineId],
    );
    for (const detailed of [false, true]) {
      expect(hostPhase(await viewMachine(detailed))).toMatchObject({
        kind: "host",
        state: null,
        phase: "device_unreachable",
      });
    }
    const sync = once(reconnect.socket, "message");
    reconnect.socket.send(JSON.stringify({ type: "sync" }));
    expect(JSON.parse(String((await sync)[0]))).toEqual({
      type: "state",
      machineId,
      admission: "disabled",
    });
    const recovered = await viewMachine();
    expect(hostPhase(recovered)).toMatchObject({ phase: "running" });
    expect(recovered.admission).toBe("disabled");
    expect(recovered.usageMode).toBe("shared");
    expect((await changeMode("dedicated")).statusCode).toBe(200);
    expect((await viewMachine()).usageMode).toBe("dedicated");
    expect(recovered.canAdmitTenants).toBe(false);
    const enrollment = await storage.get<{ id: string }>(
      "SELECT id FROM host_enrollments WHERE machine_id=?",
      [machineId],
    );
    const command = once(reconnect.socket, "message");
    const responsePromise = dockerChannels
      .transport(enrollment!.id, "fixture-engine")
      .send({
        method: "GET",
        path: "version",
        timeoutMs: 3_000,
      });
    void responsePromise.catch(() => {});
    const [frame] = await command;
    const open = DeviceDockerOpenSchema.parse(JSON.parse(String(frame)));
    expect(open.engineId).toBe("fixture-engine");
    const endpoint = "/v1/devices/streams/" + open.id;
    async function rejected(token: string) {
      const denied = connect(endpoint, token);
      expect((await once(denied, "close"))[0]).toBe(1008);
    }
    await rejected(randomBytes(32).toString("base64url"));
    const stream = connect(endpoint, credential);
    const engineRequest = once(stream, "message");
    const [request, isBinary] = await engineRequest;
    expect(isBinary).toBe(true);
    expect(String(request)).toContain("GET /version HTTP/1.1");
    // Handover must leave a started stream with its original owner and send
    // all later requests through the replacement control socket.
    const drained = once(reconnect.socket, "close");
    const replacement = await handshake(credential);
    expect(replacement.state).toMatchObject({ type: "state", machineId });
    expect(reconnect.socket.readyState).toBe(WebSocket.OPEN);
    expect(deviceChannels.commandState(enrollment!.id, ["docker.open"])).toBe(
      "ready",
    );
    stream.send(
      Buffer.from(
        "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nnative",
      ),
    );
    expect(await (await responsePromise).text()).toBe("native");
    await drained;
    await rejected(credential);
    const aborted = new AbortController();
    const pendingFrame = once(replacement.socket, "message");
    const pendingReceipt = deviceChannels.call(
      enrollment!.id,
      (id) => ({ type: "fixture.inspect", id }),
      aborted.signal,
      { request: {}, maxBytes: 8192, decode: (value) => value },
    );
    const result = expect(pendingReceipt).rejects.toThrow("fixture cancelled");
    const [pendingBytes] = await pendingFrame;
    const { id: cancelledId } = JSON.parse(String(pendingBytes));
    aborted.abort(new Error("fixture cancelled"));
    await result;
    const cancelled = connect("/v1/devices/streams/" + cancelledId, credential);
    expect((await once(cancelled, "close"))[0]).toBe(1008);

    const other = await handshake(credential, undefined, {
      ...message,
      identity: randomUUID(),
      commands: ["fixture.inspect"],
      inventory: {
        ...message.inventory,
        name: "macos-fixture",
        os: "macos",
        backends: [],
      },
    });
    if (other.state.type !== "state")
      throw new Error("Missing macOS device identity");
    const otherEnrollment = await storage.get<{ id: string }>(
      "SELECT id FROM host_enrollments WHERE machine_id=?",
      [other.state.machineId],
    );
    expect(otherEnrollment).toBeDefined();
    const receipt = { payload: "x".repeat(6000) };
    const frameOnMac = once(other.socket, "message");
    const macResult = deviceChannels.call(
      otherEnrollment!.id,
      (id) => ({ type: "fixture.inspect", id }),
      AbortSignal.timeout(3000),
      {
        request: { payload: "r".repeat(17000) },
        maxBytes: 8192,
        decode: (value) => value,
      },
    );
    void macResult.catch(() => {});
    const [macBytes] = await frameOnMac;
    const streamId: string = JSON.parse(String(macBytes)).id;
    const receiptStream = connect(
      "/v1/devices/streams/" + streamId,
      credential,
    );
    const [requestData, requestBinary] = await once(receiptStream, "message");
    expect(requestBinary).toBe(true);
    expect(JSON.parse(String(requestData))).toEqual({
      payload: "r".repeat(17000),
    });
    receiptStream.send(Buffer.from(JSON.stringify(receipt)));
    receiptStream.close(1000);
    expect(await macResult).toEqual(receipt);
    expect((await save(null)).json()).toEqual({
      origin: null,
      deploymentOrigin: origin,
    });
    expect(
      (await app.inject({ url: "/v1/host-enrollments/setup", headers })).json(),
    ).toEqual(enrollmentSetup(origin));
    other.socket.close();
    replacement.socket.close();
    expect(
      await storage.all(
        "SELECT m.name,e.attachment_json FROM host_enrollments e JOIN machines m ON m.id=e.machine_id WHERE e.host_identity=?",
        [identity],
      ),
    ).toEqual([{ name: "ubuntu-device", attachment_json: null }]);
  } finally {
    await app.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("delivers WOL through a different device's authenticated stream without reporting a boot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-wol-stream-"));
  const storage = await openStorage(directory);
  const users = await fixtureSeedLogto(
    storage,
    directory,
    await initializeSimulatorLedger(storage),
  );
  const headers = { authorization: "Bearer " + users.adminToken };
  const app = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      HITCHLET_LOGTO_FILE: users.logto.configFile,
      GUI_DIR: directory,
      HITCHLET_ENROLLMENT_ORIGIN: "http://controller.test:14301",
      HITCHLET_DEVICE_INSECURE_WS: "true",
      HITCHLET_DEVICE_BIN_DIR: directory,
      LOG_LEVEL: "silent",
    }),
    { storage },
  );
  const sockets: WebSocket[] = [];
  try {
    const ws = (await app.listen({ host: "127.0.0.1", port: 0 })).replace(
      "http:",
      "ws:",
    );
    const connect = (path: string, key: string) => {
      const client = new WebSocket(ws + path, {
        headers: { authorization: "Bearer " + key },
      });
      sockets.push(client);
      return client;
    };
    async function enroll(
      name: string,
      ip: string,
      mac: string,
      commands: string[],
    ) {
      const key = randomBytes(32).toString("base64url");
      const socket = connect("/v1/devices/connect", key);
      await once(socket, "open");
      const state = once(socket, "message");
      socket.send(
        JSON.stringify({
          type: "hello",
          identity: randomUUID(),
          commands,
          inventory: {
            name,
            os: "linux",
            architecture: "arm64",
            version: "test",
            cpu: "test",
            logicalCpu: 2,
            memoryMiB: 2048,
            diskMiB: 4096,
            addresses: [ip],
            backends: [],
            collectedAt: new Date().toISOString(),
            wolInterfaces: [
              {
                name: "eth0",
                address: ip,
                prefix: 24,
                macAddress: mac,
                magic: name !== "Studio",
              },
            ],
          },
        }),
      );
      const hello = DeviceChannelStateSchema.parse(
        JSON.parse(String((await state)[0])),
      );
      if (hello.type !== "state") throw new Error("Missing hello");
      return { socket, key, id: hello.machineId };
    }
    const target = await enroll("target", "192.0.2.30", "02:00:00:00:00:30", [
      "device.power",
    ]);
    const sender = await enroll("Studio", "192.0.2.31", "02:00:00:00:00:31", [
      "device.wol",
    ]);
    const url = "/v1/machines/" + target.id;
    const configured = await app.inject({
      method: "PUT",
      url: url + "/power-settings",
      headers,
      payload: { wol: { mode: "auto" } },
    });
    expect(configured.json().wolOptions[0].relayName).toBe("Studio");
    const closed = once(target.socket, "close");
    target.socket.close();
    await closed;
    const frame = once(sender.socket, "message", {
      signal: AbortSignal.timeout(3000),
    });
    const pending = app.inject({
      method: "POST",
      url: url + "/device-power",
      headers,
      payload: { action: "wake" },
    });
    const command = JSON.parse(String((await frame)[0]));
    expect(command.type).toBe("device.wol");
    const stream = connect("/v1/devices/streams/" + command.id, sender.key);
    const [payload] = await once(stream, "message");
    expect(JSON.parse(String(payload))).toEqual({
      interfaceAddress: "192.0.2.31",
      prefix: 24,
      macAddress: "02:00:00:00:00:30",
    });
    stream.send(Buffer.from(JSON.stringify({ state: "sent" })));
    stream.close();
    expect((await pending).json()).toEqual({
      action: "wake",
      state: "accepted",
    });
    expect(
      (await app.inject({ url: url + "/device-power", headers })).json(),
    ).toMatchObject({ connected: false, policyStatus: "transition" });
  } finally {
    for (const socket of sockets) socket.terminate();
    await app.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([true, false])(
  "preserves first node-initiated enrollment with explicit target configuration %s and no artifact directory",
  async (configured) => {
    const directory = await mkdtemp(
      join(tmpdir(), "hitchlet-first-enrollment-"),
    );
    const storage = await openStorage(directory);
    await initializeSimulatorLedger(storage);
    const targetPath = join(directory, "targets.json");
    if (configured) await writeFile(targetPath, "[]", { mode: 0o600 });
    const app = await buildApp(
      loadConfig({
        DATA_DIR: directory,
        GUI_DIR: join(directory, "unused-gui"),
        LOG_LEVEL: "silent",
        HITCHLET_DEVICE_INSECURE_WS: "true",
        ...(configured ? { HITCHLET_DEVICE_TARGETS_FILE: targetPath } : {}),
      }),
      { storage },
    );
    const identity = randomUUID();
    let socket: WebSocket | undefined;
    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      socket = new WebSocket(
        origin.replace("http:", "ws:") + "/v1/devices/connect",
        {
          headers: {
            authorization: "Bearer " + randomBytes(32).toString("base64url"),
          },
        },
      );
      await once(socket, "open");
      const reply = once(socket, "message", {
        signal: AbortSignal.timeout(3000),
      });
      socket.send(
        JSON.stringify({
          type: "hello",
          identity,
          commands: ["fixture.inspect"],
          inventory: {
            name: "new-node",
            os: "linux",
            architecture: "amd64",
            version: "Ubuntu 24.04",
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
      const [bytes] = await reply;
      expect(
        DeviceChannelStateSchema.parse(JSON.parse(String(bytes))).type,
      ).toBe(configured ? "state" : "denied");
      const rows = await storage.all(
        "SELECT id FROM host_enrollments WHERE host_identity=?",
        [identity],
      );
      expect(rows).toHaveLength(configured ? 1 : 0);
    } finally {
      socket?.terminate();
      await app.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
