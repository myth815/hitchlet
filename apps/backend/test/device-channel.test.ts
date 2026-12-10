import { DeviceChannels } from "../src/bootstrap/device-channels.js";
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
} from "@hitchlet/contracts/admin";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { buildApp } from "../src/bootstrap/app.js";
import { loadConfig } from "../src/bootstrap/config.js";

import { DeviceDockerChannels } from "../src/bootstrap/providers/runtime/device-docker-channels.js";

it("reconnects one device, fences other credentials, and returns current admission", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-device-service-"));
  const storage = await openStorage(directory);
  const users = await initializeSimulatorLedger(storage);
  const origin = "http://hitchlet.test:14301";
  const deviceChannels = new DeviceChannels();
  const dockerChannels = new DeviceDockerChannels(deviceChannels);
  const app = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      GUI_DIR: directory,
      HITCHLET_ENROLLMENT_ORIGIN: origin,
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
    commands: ["docker.open", "fixture.inspect"],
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
    expect(setup.statusCode).toBe(200);
    expect(setup.json()).toEqual({ deviceOrigin: origin });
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
    ).toEqual({ deviceOrigin: configured });
    await writeFile(join(directory, "hitchlet-linux-arm64"), "binary fixture");
    const binary = await app.inject({ url: "/join/device/linux/aarch64" });
    expect(binary.body).toBe("binary fixture");
    expect(binary.headers["content-type"]).toMatch("application/octet-stream");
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
    const first = await handshake(credential);
    expect(first.state).toMatchObject({ type: "state", admission: "enabled" });
    if (first.state.type !== "state")
      throw new Error("Missing device identity");
    const machineId = first.state.machineId;
    first.socket.close();
    const impostor = await handshake(randomBytes(32).toString("base64url"));
    expect(impostor.state).toEqual({ type: "denied" });
    impostor.socket.close();
    const reconnect = await handshake(credential, "ignored registration name");
    expect(reconnect.state).toEqual(first.state);
    await storage.run("UPDATE machines SET admission='disabled' WHERE id=?", [
      machineId,
    ]);
    const sync = once(reconnect.socket, "message");
    reconnect.socket.send(JSON.stringify({ type: "sync" }));
    expect(JSON.parse(String((await sync)[0]))).toEqual({
      type: "state",
      machineId,
      admission: "disabled",
    });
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
    stream.send(
      Buffer.from(
        "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nnative",
      ),
    );
    expect(await (await responsePromise).text()).toBe("native");
    await rejected(credential);
    const aborted = new AbortController();
    const pendingFrame = once(reconnect.socket, "message");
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
    ).toEqual({ deviceOrigin: origin });
    other.socket.close();
    reconnect.socket.close();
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
