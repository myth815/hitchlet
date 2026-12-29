import "reflect-metadata";
import { Pkcs10CertificateRequestGenerator } from "@peculiar/x509";
import { createPrivateKey, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import WebSocket from "ws";
import { DeviceChannelStateSchema } from "@hitchlet/contracts/admin";
import { DeviceTrustMaterialSchema } from "@hitchlet/contracts/internal";
import { HitchletClient } from "@hitchlet/sdk";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { fixtureSeedLogto } from "./fixtures/logto.js";

it("reads current Hyper-V evidence through the SDK and fences a late mTLS report at retirement", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "hitchlet-hyperv-observation-"),
  );
  const storage = await openStorage(directory);
  const users = await fixtureSeedLogto(
    storage,
    directory,
    await initializeSimulatorLedger(storage),
  );
  const reportRead = Promise.withResolvers<void>();
  const allowLateReport = Promise.withResolvers<void>();
  let pauseReport = false;
  const orderedStorage: Storage = {
    ...storage,
    async get<T>(sql: string, params?: Parameters<Storage["get"]>[1]) {
      const row = await storage.get<T>(sql, params);
      // Hold the request after its real database read while retirement commits.
      if (pauseReport && sql.includes("device_cut_boot_id")) {
        pauseReport = false;
        reportRead.resolve();
        await allowLateReport.promise;
      }
      return row;
    },
  };
  const app = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      GUI_DIR: directory,
      HOST: "127.0.0.1",
      HITCHLET_LOGTO_FILE: users.logto.configFile,
      HITCHLET_DEVICE_BIN_DIR: directory,
      // Keep the IPv4 SCM fixture free to bind its own management listener.
      HITCHLET_ENROLLMENT_ORIGIN: "https://[::1]",
      LOG_LEVEL: "silent",
    }),
    { storage: orderedStorage },
  );
  const sockets = new Set<WebSocket>();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const admin = new HitchletClient(origin, {
      auth: { kind: "bearer", token: users.adminToken },
    }).admin.inventory;
    const identity = randomUUID();
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const request = await Pkcs10CertificateRequestGenerator.create({
      name: "CN=" + identity,
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    });
    const issue = await fetch(origin + "/join/device/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identity, request: request.toString("pem") }),
    });
    expect(issue.status).toBe(200);
    const trust = DeviceTrustMaterialSchema.parse(await issue.json());
    const key = createPrivateKey({
      key: Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
      format: "der",
      type: "pkcs8",
    }).export({ format: "pem", type: "pkcs8" });
    const uri = new URL("/v1/devices/connect", trust.managementOrigin);
    uri.protocol = "wss:";
    const hello = {
      type: "hello",
      identity,
      commands: ["hyperv.facts"],
      hypervRole: "unobserved",
      inventory: {
        name: "isolated Windows",
        os: "windows",
        version: "Windows Server",
        architecture: "amd64",
        cpu: "fixture",
        logicalCpu: 4,
        memoryMiB: 4096,
        diskMiB: 8192,
        addresses: [],
        backends: [],
        collectedAt: new Date().toISOString(),
      },
    };
    const exchange = async (ws: WebSocket, message: object) => {
      const reply = once(ws, "message", { signal: AbortSignal.timeout(4000) });
      ws.send(JSON.stringify(message));
      const [frame] = await reply;
      return DeviceChannelStateSchema.parse(JSON.parse(String(frame)));
    };
    const connect = async () => {
      const socket = new WebSocket(uri, {
        key,
        cert: trust.certificate,
        ca: trust.ca,
      });
      sockets.add(socket);
      await once(socket, "open", { signal: AbortSignal.timeout(4000) });
      return { socket, reply: await exchange(socket, hello) };
    };
    const first = await connect();
    if (first.reply.type !== "state")
      throw new Error("Missing first device receipt");
    const machine = first.reply.machineId;
    const sync = (socket: WebSocket, update: object) =>
      exchange(socket, { type: "sync", ...update });
    const view = async () => {
      const { installOptions, instances } = await admin.machineEngines(machine);
      return {
        option: installOptions.find(({ id }) => id === "hyperv:native"),
        instances: instances.filter(({ provider }) => provider === "hyperv"),
      };
    };
    const unknown = {
      option: { status: "available", hypervRole: "unobserved" },
      instances: [],
    };
    expect(await view()).toMatchObject(unknown);

    // An empty report and its clocks cannot certify that the native role is disabled.
    const priorAt = Date.now() - 1_000;
    await storage.run(
      `UPDATE host_enrollments
       SET snapshot_json=json_remove(json_set(snapshot_json,'$.enginesObservedAtMs',?),'$.hypervRole','$.hypervObservedAtMs')
       WHERE machine_id=?`,
      [priorAt, machine],
    );
    expect(await view()).toMatchObject(unknown);
    await storage.run(
      "UPDATE host_enrollments SET snapshot_json=json_set(snapshot_json,'$.hypervObservedAtMs',?) WHERE machine_id=?",
      [priorAt, machine],
    );
    const resume = async (previous: WebSocket) => {
      const replaced = once(previous, "close", {
        signal: AbortSignal.timeout(4000),
      });
      const next = await connect();
      expect(next.reply).toEqual(first.reply);
      await replaced;
      return next;
    };
    const pending = await resume(first.socket);
    expect(await view()).toMatchObject(unknown);
    expect(
      await sync(pending.socket, {
        hypervRole: "unobserved",
        engines: { backends: [] },
      }),
    ).toEqual(first.reply);
    expect(await view()).toMatchObject(unknown);

    expect(await sync(pending.socket, { hypervRole: "enabled" })).toEqual(
      first.reply,
    );
    expect(await view()).toMatchObject({
      option: { status: "installed", hypervRole: "enabled" },
      instances: [{ state: "discovered", canAdopt: true }],
    });
    const expiredAt = Date.now() - 121_000;
    await storage.run(
      "UPDATE host_enrollments SET snapshot_json=json_set(snapshot_json,'$.hypervObservedAtMs',?) WHERE machine_id=?",
      [expiredAt, machine],
    );
    const reconnect = await resume(pending.socket);
    expect((await admin.deviceInventory(machine)).snapshot.backends).toEqual([
      "hyperv",
    ]);
    expect(await view()).toMatchObject(unknown);
    expect(
      await sync(reconnect.socket, {
        hypervRole: "unobserved",
        engines: { backends: [] },
      }),
    ).toEqual(first.reply);
    expect(await view()).toMatchObject(unknown);

    expect(await sync(reconnect.socket, { hypervRole: "enabled" })).toEqual(
      first.reply,
    );
    expect(await view()).toMatchObject({
      option: { status: "installed", hypervRole: "enabled" },
      instances: [{ state: "discovered", canAdopt: true }],
    });
    expect(await sync(reconnect.socket, { hypervRole: "disabled" })).toEqual(
      first.reply,
    );
    expect(await view()).toMatchObject({
      option: { status: "available", hypervRole: "disabled" },
      instances: [],
    });
    const disabled = await resume(reconnect.socket);
    expect(await view()).toMatchObject({
      option: { status: "available", hypervRole: "disabled" },
      instances: [],
    });
    const historical = await admin.deviceInventory(machine);
    expect(historical.snapshot.backends).toEqual([]);

    pauseReport = true;
    const late = sync(disabled.socket, { hypervRole: "enabled" });
    await Promise.race([
      reportRead.promise,
      late.then(() => {
        throw new Error("Report returned before the retirement barrier");
      }),
    ]);
    try {
      expect(await admin.retireHost(machine, "force")).toMatchObject({
        state: "retired",
      });
    } finally {
      allowLateReport.resolve();
    }
    expect(await late).toEqual({ type: "retired" });
    expect(await admin.deviceInventory(machine)).toEqual(historical);
    expect((await connect()).reply).toEqual({ type: "retired" });
    expect(await admin.deviceInventory(machine)).toEqual(historical);
  } finally {
    allowLateReport.resolve();
    for (const socket of sockets) socket.terminate();
    await app.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 12_000);
