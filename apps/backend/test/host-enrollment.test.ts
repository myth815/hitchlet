import { fixtureSeedLogto } from "./fixtures/logto.js";
import { createSocket } from "node:dgram";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import WebSocket from "ws";
import { createEd25519Fixture } from "./fixtures/ed25519.js";
import {
  DeviceChannelStateSchema,
  type HostInventorySnapshot,
} from "@hitchlet/contracts/admin";
import { hostEnrollmentSecretRef } from "@hitchlet/inventory";
import { openStorage, SQLiteInstallationStore } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import {
  SQLiteEngineDeploymentStore,
  SQLiteHostEnrollmentStore,
  SQLiteHostRetirementStore,
} from "@hitchlet/sqlite/inventory";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function enrollmentFixture(
  dockerEngineDeployment?: import("@hitchlet/contracts/admin").IDockerEngineDeploymentProvider,
  origin = "https://hitchlet.test",
  deviceService = true,
) {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-host-enrollment-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const master = join(directory, "test.key");
  await writeFile(master, randomBytes(32), { mode: 0o600 });
  const gui = join(directory, "gui");
  await mkdir(gui);
  await writeFile(join(gui, "index.html"), "<!doctype html><title>GUI</title>");
  const storage = await openStorage(directory);
  cleanup.push(() => storage.close());
  const users = await fixtureSeedLogto(
    storage,
    directory,
    await initializeSimulatorLedger(storage),
  );
  const app = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      HITCHLET_LOGTO_FILE: users.logto.configFile,
      GUI_DIR: gui,
      HITCHLET_SECRET_KEY_FILE: master,
      HITCHLET_ENROLLMENT_ORIGIN: origin,
      HITCHLET_DEVICE_INSECURE_WS: "true",
      ...(deviceService ? { HITCHLET_DEVICE_BIN_DIR: directory } : {}),
      LOG_LEVEL: "silent",
    }),
    {
      storage,
      secrets: await LocalSecretStore.open(directory, master),
      ...(dockerEngineDeployment ? { dockerEngineDeployment } : {}),
    },
  );
  cleanup.push(() => app.close());
  return { app, storage, origin, users, directory, master };
}

it("serves an immutable VM Runtime artifact from the device distribution directory", async () => {
  const { app, directory } = await enrollmentFixture(
    undefined,
    "http://hitchlet.test",
    true,
  );
  const content = Buffer.from("runtime fixture");
  const digest = createHash("sha256").update(content).digest("hex");
  const artifacts = join(directory, "vm-engine-assets", "hyperv");
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, digest + ".tar.gz"), content);
  const reply = await app.inject(
    `/join/vm-engine-assets/hyperv/${digest}/runtime`,
  );
  expect(reply.statusCode).toBe(200);
  expect(reply.rawPayload).toEqual(content);
  expect(reply.headers["cache-control"]).toContain("immutable");
  expect(reply.headers["content-length"]).toBe(String(content.length));
  expect(
    (await app.inject(`/join/vm-engine-assets/tart/${digest}/runtime`))
      .statusCode,
  ).toBe(404);
  expect(
    (await app.inject(`/join/vm-engine-assets/hyperv/${digest}/tart`))
      .statusCode,
  ).toBe(404);
});

const setupUrl = "/v1/host-enrollments/setup";
const hostKey = "ssh-ed25519 AAAAAAAA";

function inventory(name: string): HostInventorySnapshot {
  return {
    name,
    os: "linux",
    version: "Ubuntu 24.04",
    architecture: "arm64",
    cpu: "fixture",
    logicalCpu: 2,
    memoryMiB: 2048,
    diskMiB: 8192,
    backends: [],
    addresses: ["127.0.0.1"],
    collectedAt: new Date().toISOString(),
  };
}

it("preserves cleanup evidence for retired SSH grants after registration has moved to the device service", async () => {
  const { app, users, storage, directory, master } = await enrollmentFixture();
  const identity = randomUUID();
  const marker = randomUUID();
  const first = randomUUID();
  const enrollment = randomUUID();
  const now = Date.now();
  const attach = {
    identity,
    host: "127.0.0.1",
    port: 22,
    hostKey,
    account: {
      username: "hitchlet-2",
      platform: "linux",
      principal: "1002",
      marker,
    },
  };
  await storage.run(
    "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,'Old Ubuntu','local','shared','linux','arm64',?,?)",
    [first, now, now],
  );
  await storage.run(
    "INSERT INTO host_enrollments(id,host_identity,attachment_json,machine_id,snapshot_json) VALUES(?,?,?,?,?)",
    [
      enrollment,
      identity,
      JSON.stringify(attach),
      first,
      JSON.stringify(inventory("old-ubuntu")),
    ],
  );
  const secrets = await LocalSecretStore.open(directory, master);
  const { publicKey, privateKey } = createEd25519Fixture();
  const material = { publicKey, privateKey };
  await secrets.getOrCreate(hostEnrollmentSecretRef(enrollment), () =>
    JSON.stringify(material),
  );
  const firstPublic = material.publicKey;
  const admin = { authorization: "Bearer " + users.adminToken };
  expect(
    (
      await app.inject({
        url: "/v1/machines/" + first + "/device-inventory",
        headers: admin,
      })
    ).statusCode,
  ).toBe(404);
  const forced = await app.inject({
    method: "POST",
    url: "/v1/machines/" + first + "/retire",
    headers: admin,
    payload: { mode: "force" },
  });
  expect(forced.statusCode).toBe(200);
  expect(forced.json()).toMatchObject({
    machineId: first,
    state: "retired",
    mode: "force",
  });
  await expect(
    secrets.get(hostEnrollmentSecretRef(enrollment)),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const retained = await devicePost(app, "retired-grants", identity);
  expect(retained.body).toContain(
    "hitchlet-2|linux|1002|" + marker + "|" + firstPublic,
  );
  const cleanupResponse = await app.inject({
    url: "/join/CleanMachine.sh?machineId=" + first,
    headers: admin,
  });
  expect(cleanupResponse.statusCode).toBe(200);
  expect(cleanupResponse.body).toContain(firstPublic);
  expect(cleanupResponse.body).not.toContain("PRIVATE KEY");
  const snapshot = inventory("restored-ubuntu");
  const { state: replacement } = await new SQLiteHostEnrollmentStore(
    storage,
  ).connectDevice(
    randomUUID(),
    randomBytes(32).toString("hex"),
    snapshot,
    snapshot.name,
    Date.now(),
  );
  if (replacement.type !== "state")
    throw Error("Expected the Go service to register");
  const second = replacement.machineId;
  expect(second).not.toBe(first);
  const records = (
    await app.inject({ url: "/v1/host-retirements", headers: admin })
  ).json<{ machineId: string; state: string }[]>();
  expect(
    records
      .filter((item) => item.state === "registered")
      .map((item) => item.machineId),
  ).toEqual([second]);
  const normal = await app.inject({
    method: "POST",
    url: "/v1/machines/" + second + "/retire",
    headers: admin,
    payload: { mode: "normal" },
  });
  expect(normal.statusCode).toBe(200);
  expect(normal.json()).toMatchObject({
    machineId: second,
    state: "retired",
    mode: "normal",
  });
});

it.each(["new identity", "manual ledger binding"])(
  "conserves archived capacity for a %s",
  async (path) => {
    const { app, users, storage } = await enrollmentFixture(
      undefined,
      "http://hitchlet.test",
      true,
    );
    const hosts = new SQLiteHostEnrollmentStore(storage);
    const connections = new SQLiteProviderConnectionStore(storage);
    const retirement = new SQLiteHostRetirementStore(storage);
    const deployments = new SQLiteEngineDeploymentStore(storage);
    const witness = {
      transport: "device" as const,
      engineId: "original-native-engine",
      dockerVersion: "29.1.3",
      apiVersion: "1.52",
      minimumApiVersion: "1.44",
      os: "linux",
      architecture: "arm64" as const,
      cpuCount: 2,
      memoryBytes: 2_147_483_648,
      containerCount: 1,
      unmanagedContainerCount: 0,
    };
    async function register() {
      const snapshot = {
        name: "same-ubuntu",
        os: "linux" as const,
        architecture: "arm64" as const,
        version: "Ubuntu 24.04",
        cpu: "fixture",
        logicalCpu: 2,
        memoryMiB: 2048,
        diskMiB: 8192,
        backends: ["docker" as const],
        addresses: [],
        collectedAt: new Date().toISOString(),
        dockerEngines: [
          {
            nativeId: witness.engineId,
            version: witness.dockerVersion,
            source: "Docker",
          },
        ],
      };
      const { enrollmentId, state } = await hosts.connectDevice(
        randomUUID(),
        randomBytes(32).toString("hex"),
        snapshot,
        snapshot.name,
        Date.now(),
      );
      if (!enrollmentId || state.type !== "state")
        throw new Error("Fixture enrollment failed");
      return { enrollmentId, machineId: state.machineId };
    }
    const original = await register();
    await connections.connectDockerOverDevice(
      original.enrollmentId,
      original.machineId,
      witness,
    );
    const binding = await storage.get<{
      id: string;
      runtime: string;
      revision: string;
    }>(
      "SELECT c.id,c.runtime_identity_id AS runtime,r.id AS revision FROM provider_connections c JOIN provider_connection_revisions r ON r.id=c.current_revision_id WHERE r.provider_endpoint_id=?",
      [original.enrollmentId],
    );
    expect(binding).toBeDefined();
    const node = randomUUID(),
      allocation = randomUUID();
    const now = Date.now();
    await storage.run(
      "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,created_at_ms,updated_at_ms) VALUES(?,?,'Docker','docker',?,?,?,?,?)",
      [
        node,
        original.machineId,
        binding!.id,
        binding!.runtime,
        original.machineId,
        now,
        now,
      ],
    );
    await storage.run(
      "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,ownership_json,created_at_ms) SELECT ?,'infrastructure',?,?,?,id,1,'present','running','{}',? FROM image_artifacts LIMIT 1",
      [allocation, original.machineId, node, binding!.runtime, now],
    );
    await storage.run(
      "INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms) VALUES(?,?,?,'committed',500,256,0,?)",
      [randomUUID(), allocation, original.machineId, now],
    );
    await storage.run(
      "INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms) SELECT ?,a.id,a.runtime_identity_id,?,a.image_artifact_id,1,1,i.controller_epoch,'allocation.provision','create',?,'succeeded',?,json_object('executionMode','docker'),?,?,? FROM allocations a CROSS JOIN installations i WHERE a.id=?",
      [
        randomUUID(),
        binding!.revision,
        allocation + ":create",
        "a".repeat(64),
        now,
        now,
        now,
        allocation,
      ],
    );
    const forced = await app.inject({
      method: "POST",
      url: "/v1/machines/" + original.machineId + "/retire",
      headers: { authorization: "Bearer " + users.adminToken },
      payload: { mode: "force" },
    });
    expect(forced.json()).toMatchObject({
      state: "retired",
      pendingAllocations: 1,
    });
    let replacement = await register();
    if (path === "manual ledger binding") {
      const target = randomUUID();
      // Recreate an existing same-identity debit in the ledger before moving the
      // Go enrollment. The retired allocation and frozen operation remain intact.
      await storage.run(
        `UPDATE host_retirements SET host_identity=(SELECT host_identity
      FROM host_enrollments WHERE id=?) WHERE machine_id=?`,
        [replacement.enrollmentId, original.machineId],
      );
      await storage.run(
        "UPDATE capacity_pools SET total_cpu_millis=1500,total_memory_mib=1792 WHERE id=?",
        [replacement.machineId],
      );
      await storage.run(
        `INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,management_json,created_at_ms,updated_at_ms)
      VALUES(?,'Original ledger','local','dedicated','linux','arm64','{"deviceBindingRequired":true}',?,?)`,
        [target, now, now],
      );
      await storage.run(
        `INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,created_at_ms,updated_at_ms)
      VALUES(?,?,2000,2048,0,1700,?,?)`,
        [target, target, now, now],
      );
      const response = await app.inject({
        method: "PUT",
        url: "/v1/machines/" + target + "/device-binding",
        headers: { authorization: "Bearer " + users.adminToken },
        payload: { enrollmentId: replacement.enrollmentId },
      });
      expect(response.statusCode).toBe(204);
      expect(
        await storage.get("SELECT id FROM machines WHERE id=?", [
          replacement.machineId,
        ]),
      ).toBeUndefined();
      replacement = { ...replacement, machineId: target };
    }
    const pool = () =>
      storage.get(
        "SELECT total_cpu_millis AS cpu,total_memory_mib AS memory FROM capacity_pools WHERE id=?",
        [replacement.machineId],
      );
    const scheduled = () =>
      storage.all(
        "SELECT connection_revision_id AS revision FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
        [allocation],
      );
    await retirement.resumeRecoveredNativeCleanup(Date.now());
    expect(await scheduled()).toEqual([]);
    expect(await pool()).toEqual(
      path === "manual ledger binding"
        ? { cpu: 1700n, memory: 1792n }
        : { cpu: 2000n, memory: 2048n },
    );

    await storage.run(
      "UPDATE capacity_pools SET system_cpu_millis=1700 WHERE id=?",
      [replacement.machineId],
    );
    await connections.connectDockerOverDevice(
      replacement.enrollmentId,
      replacement.machineId,
      witness,
    );
    await connections.connectDockerOverDevice(
      replacement.enrollmentId,
      replacement.machineId,
      witness,
    );
    await retirement.resumeRecoveredNativeCleanup(Date.now());
    await retirement.resumeRecoveredNativeCleanup(Date.now());
    expect(await deployments.connection(witness.engineId)).toMatchObject({
      machineId: replacement.machineId,
    });
    expect(await pool()).toEqual({ cpu: 1700n, memory: 1792n });
    expect(await scheduled()).toEqual([{ revision: binding!.revision }]);
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation],
      ),
    ).toEqual({ state: "quarantined" });
    const unrelatedEngine = { ...witness, engineId: "second-native-engine" };
    await connections.connectDockerOverDevice(
      replacement.enrollmentId,
      replacement.machineId,
      unrelatedEngine,
    );
    const attach = (engineId: string) =>
      app.inject({
        method: "POST",
        url: "/v1/machines/" + replacement.machineId + "/device-docker",
        headers: { authorization: "Bearer " + users.adminToken },
        payload: { engineId },
      });
    const engineNodes = await Promise.all([
      attach(witness.engineId),
      attach(unrelatedEngine.engineId),
    ]);
    expect(engineNodes.map((response) => response.statusCode)).toEqual([
      200, 200,
    ]);
    expect(
      await storage.all(
        "SELECT name,pool_id FROM nodes WHERE machine_id=? ORDER BY name",
        [replacement.machineId],
      ),
    ).toEqual([
      {
        name: "Docker Engine · original-native-engine",
        pool_id: replacement.machineId,
      },
      {
        name: "Docker Engine · second-native-engine",
        pool_id: replacement.machineId,
      },
    ]);
    expect(await pool()).toEqual({ cpu: 1700n, memory: 1792n });
    expect(await scheduled()).toEqual([{ revision: binding!.revision }]);
  },
);

function devicePost(
  app: Awaited<ReturnType<typeof buildApp>>,
  action: "bootstrap" | "ready" | "retired-grants",
  payload: string,
) {
  return app.inject({
    method: "POST",
    url: "/v1/host-enrollments/" + action,
    headers: { "content-type": "text/plain" },
    payload,
  });
}

it("reports missing setup to administrators and leaves direct registration unavailable until configured", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "hitchlet-enrollment-disabled-"),
  );
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const storage = await openStorage(directory);
  cleanup.push(() => storage.close());
  const users = await fixtureSeedLogto(
    storage,
    directory,
    await initializeSimulatorLedger(storage),
  );
  const app = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      HITCHLET_LOGTO_FILE: users.logto.configFile,
      LOG_LEVEL: "silent",
    }),
    { storage },
  );
  cleanup.push(() => app.close());

  const setup = (token: string) =>
    app.inject({
      url: setupUrl,
      headers: { authorization: "Bearer " + token },
    });
  expect((await setup(users.consumerToken)).statusCode).toBe(403);
  const unavailable = await setup(users.adminToken);
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.json()).toMatchObject({
    error: { code: "host_enrollment_not_configured", retryable: false },
  });
  expect(
    (await app.inject({ url: "/join/RegisterMachine.sh" })).statusCode,
  ).toBe(404);
  expect((await devicePost(app, "bootstrap", randomUUID())).statusCode).toBe(
    404,
  );
});

it.each(["http", "https"])(
  "serves device enrollment over %s and retires the SSH registration and inventory routes",
  async (scheme) => {
    const { app, origin, users, storage } = await enrollmentFixture(
      undefined,
      scheme + "://hitchlet.test",
    );
    const headers = { authorization: "Bearer " + users.adminToken };
    const setup = await app.inject({ url: setupUrl, headers });
    expect(setup.statusCode).toBe(200);
    expect(setup.json()).toEqual({
      deviceOrigin: origin,
      insecureWs: true,
      cleanup: {
        sh: origin + "/join/CleanMachine.sh",
        cmd: origin + "/join/CleanMachine.cmd",
      },
    });
    for (const name of ["RegisterMachine.sh", "RegisterMachine.cmd"]) {
      expect((await app.inject("/join/" + name)).statusCode).toBe(404);
    }
    for (const name of ["CleanMachine.sh", "CleanMachine.cmd"]) {
      const script = await app.inject("/join/" + name);
      expect(script.statusCode).toBe(200);
      expect(script.body).not.toContain("/bootstrap");
      expect(script.body).not.toContain("/ready");
    }
    const retiredRoutes = [
      "/v1/host-enrollments/bootstrap",
      "/v1/host-enrollments/ready",
      "/v1/machines/{id}/ssh-inventory",
      "/v1/machines/{id}/ssh-inventory/refresh",
    ];
    const paths = (await app.inject("/v1/openapi.json")).json().paths;
    for (const path of retiredRoutes) {
      const method = path.endsWith("/ssh-inventory") ? "GET" : "POST";
      const url = path.replace("{id}", randomUUID());
      expect(paths[path]).toBeUndefined();
      expect((await app.inject({ method, url, headers })).statusCode).toBe(404);
    }
    expect(
      await storage.get("SELECT id FROM host_enrollments"),
    ).toBeUndefined();
  },
);

it("defaults to the collected hostname and stores repeatable display labels independently", async () => {
  const { app, storage, users } = await enrollmentFixture();
  const hosts = new SQLiteHostEnrollmentStore(storage);
  const snapshot = inventory("reported-host");
  const devices = await Promise.all(
    ["", "reported-host", "Studio alias"].map(async (name) => {
      const identity = randomUUID();
      const credential = randomBytes(32).toString("hex");
      const { state } = await hosts.connectDevice(
        identity,
        credential,
        snapshot,
        name || snapshot.name,
        Date.now(),
      );
      if (state.type !== "state")
        throw Error("Expected the Go service to register");
      const retry = await hosts.connectDevice(
        identity,
        credential,
        snapshot,
        "ignored retry label",
        Date.now(),
      );
      expect(retry.state).toEqual(state);
      return { id: state.machineId, identity, credential };
    }),
  );
  expect(new Set(devices.map((device) => device.id)).size).toBe(3);

  const nameOf = async (id: string) =>
    (
      await storage.get<{ name: string }>(
        "SELECT name FROM machines WHERE id=?",
        [id],
      )
    )?.name;
  expect(await Promise.all(devices.map((device) => nameOf(device.id)))).toEqual(
    ["reported-host", "reported-host", "Studio alias"],
  );

  const selected = devices[2]!;
  const state = () =>
    storage.get(
      "SELECT id,version,updated_at_ms,admission FROM machines WHERE id=?",
      [selected.id],
    );
  const before = await state();
  const rename = (id: string, name: string, token = users.adminToken) =>
    app.inject({
      method: "PUT",
      url: "/v1/machines/" + id + "/display-name",
      headers: { authorization: "Bearer " + token },
      payload: { name },
    });
  expect(
    (await rename(selected.id, "reported-host", users.consumerToken))
      .statusCode,
  ).toBe(403);
  expect((await rename(selected.id, " ")).statusCode).toBe(422);
  expect((await rename(randomUUID(), "reported-host")).statusCode).toBe(404);
  const renamed = await rename(selected.id, "reported-host");
  expect(renamed.statusCode).toBe(200);
  expect(renamed.json()).toEqual({
    machineId: selected.id,
    name: "reported-host",
  });
  expect(await state()).toEqual(before);
  expect(await Promise.all(devices.map((device) => nameOf(device.id)))).toEqual(
    ["reported-host", "reported-host", "reported-host"],
  );
  const refreshedAt = Date.now();
  const refreshed = await hosts.connectDevice(
    selected.identity,
    selected.credential,
    snapshot,
    "Studio alias",
    refreshedAt,
  );
  expect(refreshed.state).toMatchObject({ machineId: selected.id });
  const saved = await app.inject({
    url: "/v1/machines/" + selected.id + "/device-inventory",
    headers: { authorization: "Bearer " + users.adminToken },
  });
  expect(saved.json()).toEqual({ snapshot, lastSeenAtMs: refreshedAt });
  expect(await nameOf(selected.id)).toBe("reported-host");
});

it("selects native Hyper-V even when a Docker engine is present", async () => {
  const { app, storage, users } = await enrollmentFixture();
  const machineId = randomUUID();
  const now = Date.now();
  await storage.run(
    "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,'Windows','local','dedicated','windows','amd64',?,?)",
    [machineId, now, now],
  );
  await storage.run(
    "INSERT INTO host_enrollments(id,host_identity,machine_id,snapshot_json,device_credential_hash,device_last_seen_at_ms) VALUES(?,?,?,?,?,?)",
    [
      randomUUID(),
      randomUUID(),
      machineId,
      JSON.stringify({
        ...inventory("windows"),
        os: "windows",
        version: "Windows 11",
        architecture: "amd64",
        backends: ["docker"],
        dockerEngines: [
          { nativeId: "desktop", source: "Docker Desktop", version: "29.1.3" },
        ],
      }),
      "a".repeat(64),
      now,
    ],
  );
  const url = `/v1/machines/${machineId}/engines`;
  const headers = { authorization: "Bearer " + users.adminToken };
  const read = async () => (await app.inject({ url, headers })).json();
  const install = () =>
    app.inject({
      url: url + "/install",
      method: "POST",
      headers,
      payload: { optionId: "hyperv:native" },
    });
  expect(await read()).toMatchObject({
    instances: [{ name: "Docker Desktop", nativeId: "desktop" }],
    installOptions: [{ id: "hyperv:native", status: "available" }],
  });
  const accepted = await install();
  expect(accepted.statusCode).toBe(202);
  const operationId = accepted.json().operationId;
  expect(await read()).toMatchObject({
    installOptions: [{ id: "hyperv:native", status: "installing" }],
    vm: { operation: { id: operationId, provider: "hyperv" } },
  });
  expect((await install()).json()).toEqual({ operationId });
});

it.each([
  { os: "macos", arch: "arm64", suffix: ".dmg", vm: "tart:native" },
  { os: "windows", arch: "amd64", suffix: ".exe", vm: "hyperv:native" },
] as const)(
  "dispatches a platform-matched Docker Desktop installer on $os alongside its VM engine",
  async ({ os, arch, suffix, vm }) => {
    const { app, directory, storage, users } = await enrollmentFixture();
    const content = Buffer.from("installer fixture");
    const digest = createHash("sha256").update(content).digest("hex");
    const artifact = { digest, bytes: content.length };
    const release = join(directory, "docker-engine-assets", os, arch);
    await mkdir(release, { recursive: true });
    await writeFile(join(release, digest + suffix), content);
    await writeFile(join(release, "release.json"), JSON.stringify(artifact));
    const binary = await app.inject(
      `/join/docker-engine-assets/${os}/${arch}/${digest}`,
    );
    expect(binary.rawPayload).toEqual(content);
    expect(binary.headers["cache-control"]).toContain("immutable");

    const authorization = "Bearer " + randomBytes(32).toString("base64url");
    const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace(
      "http:",
      "ws:",
    );
    const socket = new WebSocket(address + "/v1/devices/connect", {
      headers: { authorization },
    });
    try {
      await once(socket, "open");
      const hello = once(socket, "message", {
        signal: AbortSignal.timeout(3000),
      });
      socket.send(
        JSON.stringify({
          type: "hello",
          identity: randomUUID(),
          commands: [
            "docker.open",
            "docker.install.desktop",
            "docker.retire.checked",
          ],
          inventory: {
            ...inventory(os),
            os,
            architecture: arch,
            version: "test build",
            backends: ["docker"],
            dockerEngines: [
              {
                nativeId: "unrelated",
                source: "Docker",
                version: "29.1.3",
                containerOS: "linux",
              },
            ],
          },
        }),
      );
      const device = DeviceChannelStateSchema.parse(
        JSON.parse(String((await hello)[0])),
      );
      if (device.type !== "state") throw new Error("Missing device state");

      const base = "/v1/machines/" + device.machineId;
      const headers = { authorization: "Bearer " + users.adminToken };
      const engines = await app.inject({ url: base + "/engines", headers });
      expect(engines.json()).toMatchObject({
        installOptions: [
          { id: "docker:desktop", status: "available" },
          { id: vm, status: "available" },
        ],
        instances: [{ nativeId: "unrelated", canAdopt: true }],
      });
      const command = once(socket, "message", {
        signal: AbortSignal.timeout(3000),
      });
      const accepted = await app.inject({
        url: base + "/engines/install",
        method: "POST",
        headers,
        payload: { optionId: "docker:desktop" },
      });
      expect(accepted.statusCode).toBe(202);
      const { operationId } = accepted.json();
      const frame = JSON.parse(String((await command)[0]));
      expect(frame.type).toBe("docker.install.desktop");
      const stream = new WebSocket(
        address + "/v1/devices/streams/" + frame.id,
        { headers: { authorization } },
      );
      try {
        const [bytes] = await once(stream, "message", {
          signal: AbortSignal.timeout(3000),
        });
        expect(JSON.parse(String(bytes))).toEqual({ operationId, artifact });
        stream.send(
          Buffer.from(
            JSON.stringify({
              type: "pending",
              issue: "docker_desktop_needs_start",
            }),
          ),
        );
        stream.close();
        await expect
          .poll(async () => {
            const view = await app.inject({ url: base + "/engines", headers });
            return view.json().docker.operation;
          })
          .toMatchObject({
            id: operationId,
            phase: "running",
            issue: "docker_desktop_needs_start",
          });
        expect(
          await storage.get("SELECT owner_token FROM operations WHERE id=?", [
            operationId,
          ]),
        ).toEqual({ owner_token: null });
        expect(
          await new SQLiteEngineDeploymentStore(storage).recoverable(
            Date.now(),
          ),
        ).toContainEqual({
          operationId,
          machineId: device.machineId,
          operatorId: users.serviceAdminId,
        });
      } finally {
        stream.terminate();
      }
    } finally {
      socket.terminate();
    }
  },
);

it("deploys to the selected host once and resumes management binding against the exact Engine identity", async () => {
  const selected = randomUUID();
  const other = randomUUID();
  const nativeId = "ubuntu-docker-exact-id";
  const encountered: string[] = [];
  const { app, storage, users } = await enrollmentFixture({
    supports(target) {
      return target.osVersion.startsWith("Ubuntu");
    },
    async ensure(target) {
      encountered.push(target.machineId);
      return { nativeId, version: "29.1.3" };
    },
  });
  const now = Date.now();
  for (const id of [selected, other]) {
    await storage.run(
      "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,?,'local','dedicated','linux','arm64',?,?)",
      [id, id, now, now],
    );
    await storage.run(
      "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,1000,128,0,?,?)",
      [id, id, now, now],
    );
    await storage.run(
      "INSERT INTO host_enrollments(id,host_identity,machine_id,snapshot_json,device_credential_hash,device_last_seen_at_ms) VALUES(?,?,?,?,?,?)",
      [
        id,
        id,
        id,
        JSON.stringify({
          ...inventory("ubuntu"),
          version: "Ubuntu 26.04 LTS",
          backends: ["docker"],
          dockerEngines: [
            {
              nativeId: "rootless-docker",
              source: "Docker Rootless",
              version: "29.1.3",
            },
          ],
        }),
        "a".repeat(64),
        now,
      ],
    );
  }
  const headers = { authorization: "Bearer " + users.adminToken };
  const tenant = { authorization: "Bearer " + users.consumerToken };
  const url = `/v1/machines/${selected}/engine-deployment`;
  const inventoryView = await app.inject({ url: "/v1/machines", headers });
  expect(inventoryView.statusCode).toBe(200);
  expect(inventoryView.json()).toContainEqual(
    expect.objectContaining({
      machineId: selected,
      dependencyTree: expect.arrayContaining([
        expect.objectContaining({
          key: `machine:${selected}`,
          runtime: {
            kind: "os",
            os: "linux",
            architecture: "arm64",
            release: "Ubuntu 26.04 LTS",
          },
        }),
      ]),
    }),
  );
  expect((await app.inject({ url, headers: tenant })).statusCode).toBe(403);
  expect(
    (await app.inject({ method: "POST", url, headers: tenant, payload: {} }))
      .statusCode,
  ).toBe(403);
  expect((await app.inject({ url, headers })).json()).toEqual({
    available: true,
    operation: null,
  });
  const enginesUrl = `/v1/machines/${selected}/engines`;
  const install = (optionId: string) =>
    app.inject({
      url: enginesUrl + "/install",
      method: "POST",
      headers,
      payload: { optionId },
    });
  expect((await app.inject({ url: enginesUrl, headers })).json()).toMatchObject(
    {
      installOptions: [
        { id: "docker:ubuntu-system", family: "docker", status: "available" },
      ],
      instances: [{ nativeId: "rootless-docker", name: "Docker Rootless" }],
    },
  );
  expect((await install("tart:native")).statusCode).toBe(409);
  const send = () => app.inject({ method: "POST", url, headers, payload: {} });
  const first = await install("docker:ubuntu-system");
  expect(first.statusCode).toBe(202);
  const operation = first.json().operationId;
  await expect
    .poll(
      async () => (await app.inject({ url, headers })).json().operation.phase,
    )
    .toBe("awaiting_connection");
  expect(encountered).toEqual([selected]);
  const deployments = new SQLiteEngineDeploymentStore(storage);
  const target = await deployments.target(selected);
  expect(target).toBeDefined();
  const connections = new SQLiteProviderConnectionStore(storage);
  const evidence = {
    transport: "device" as const,
    engineId: nativeId,
    dockerVersion: "29.1.3",
    apiVersion: "1.52",
    minimumApiVersion: "1.44",
    os: "linux",
    architecture: "arm64" as const,
    cpuCount: 2,
    memoryBytes: 2_147_483_648,
    containerCount: 0,
    unmanagedContainerCount: 0,
  };
  const reference = "secret:" + "f".repeat(32);
  await Promise.all([
    connections.connectDockerOverDevice(
      target!.enrollmentId,
      selected,
      evidence,
    ),
    connections.connectDockerOverDevice(
      target!.enrollmentId,
      selected,
      evidence,
    ),
  ]);
  const [current] = await connections.listConnections();
  expect(current).toMatchObject({
    evidence,
    endpointUrl: "device://" + target!.enrollmentId,
  });
  const connection = current!.id;
  const runtime = current!.runtimeIdentityId;
  const revision = current!.currentRevisionId!;
  const retired = await app.inject({
    method: "POST",
    url: "/v1/provider-connections",
    headers: { ...headers, "idempotency-key": randomUUID() },
    payload: {
      endpointUrl: "https://retired.fixture",
      environmentId: "1",
      secretVersionRef: reference,
    },
  });
  expect(retired.statusCode).toBe(422);
  expect(await connections.listConnections()).toHaveLength(1);
  expect(
    await new SQLiteRuntimeBindings(storage).dockerDeviceRevision(revision),
  ).toMatchObject({ enrollmentId: target!.enrollmentId, engineId: nativeId });
  const wrongHost = await app.inject({
    method: "POST",
    url: "/v1/nodes",
    headers: { ...headers, "idempotency-key": randomUUID() },
    payload: { name: "Wrong host", machineId: other, connectionId: connection },
  });
  expect(wrongHost.statusCode).toBeGreaterThanOrEqual(400);
  const retries = await Promise.all([send(), send()]);
  expect(retries.map((response) => response.json().id)).toEqual([
    operation,
    operation,
  ]);
  await expect
    .poll(
      async () => (await app.inject({ url, headers })).json().operation.phase,
    )
    .toBe("registered");
  const result = (await app.inject({ url, headers })).json().operation;
  expect(result).toMatchObject({
    id: operation,
    machineId: selected,
    phase: "registered",
    engineVersion: "29.1.3",
    provider: "docker",
  });
  const observed = async () =>
    (await new SQLiteRuntimeBindings(storage).dockerNodes()).find(
      (node) => node.id === result.nodeId,
    );
  expect(await observed()).toMatchObject({
    connectionRevisionId: revision,
    runtimeIdentityId: runtime,
    nativeEngineId: nativeId,
  });
  expect((await send()).json()).toEqual(result);
  expect((await app.inject({ url: enginesUrl, headers })).json()).toMatchObject(
    {
      installOptions: [{ id: "docker:ubuntu-system", status: "installed" }],
    },
  );
  expect((await install("docker:ubuntu-system")).json()).toEqual({
    operationId: operation,
  });
  expect(encountered).toEqual([selected, selected]);
  expect(
    await storage.all(
      "SELECT id,machine_id,pool_id,provider_connection_id,admission FROM nodes WHERE runtime_identity_id=?",
      [runtime],
    ),
  ).toEqual([
    {
      id: result.nodeId,
      machine_id: selected,
      pool_id: selected,
      provider_connection_id: connection,
      admission: "disabled",
    },
  ]);
  expect(
    (
      await app.inject({
        url: `/v1/machines/${other}/engine-deployment`,
        headers,
      })
    ).json().operation,
  ).toBeNull();

  const retiredRevision = randomUUID();
  await storage.run(
    `INSERT INTO provider_connection_revisions(
      id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,
      config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
      VALUES(?,?,2,'https://retired.fixture','1',?,'{}',?,?,'{}',?)`,
    [retiredRevision, connection, reference, runtime, now, now],
  );
  await storage.run(
    "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
    [retiredRevision, connection],
  );
  expect((await observed())?.connectionRevisionId).toBe(retiredRevision);
  expect(await deployments.connection(nativeId)).toBeUndefined();
  expect((await app.inject({ url, headers })).json().operation).toMatchObject({
    id: operation,
    phase: "awaiting_connection",
    nodeId: null,
  });
  expect((await send()).json()).toMatchObject({
    id: operation,
    phase: "awaiting_connection",
    nodeId: null,
  });

  await storage.run(
    "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
    [revision, connection],
  );
  expect((await app.inject({ url, headers })).json().operation).toEqual(result);
});

it("reclaims the original Engine operation on startup without a second submission", async () => {
  const { app, storage, users, directory, master, origin } =
    await enrollmentFixture();
  const machine = randomUUID();
  const identity = randomUUID();
  const now = Date.now();
  await storage.run(
    "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,?,'local','dedicated','linux','arm64',?,?)",
    [machine, "Interrupted Engine", now, now],
  );
  await storage.run(
    "INSERT INTO host_enrollments(id,host_identity,machine_id,snapshot_json,device_credential_hash) VALUES(?,?,?,?,?)",
    [
      machine,
      identity,
      machine,
      JSON.stringify({ version: "Ubuntu 26.04 LTS" }),
      "b".repeat(64),
    ],
  );
  const store = new SQLiteEngineDeploymentStore(storage);
  const target = await store.target(machine);
  if (!target) throw new Error("Expected an enrolled target");
  const operation = randomUUID();
  const owner = randomUUID();
  expect(
    await store.claim(
      target,
      operation,
      owner,
      now,
      now + 300_000,
      users.adminId,
    ),
  ).toMatchObject({
    id: operation,
    phase: "running",
  });
  expect(await store.recoverable(now)).toEqual([]);
  await storage.run(
    "UPDATE operations SET result_json=json_set(result_json,'$.issue','docker_desktop_needs_start') WHERE id=?",
    [operation],
  );
  await app.close();
  await new SQLiteInstallationStore(storage).advanceControllerEpoch();
  expect(await store.recoverable(now)).toEqual([
    { operationId: operation, machineId: machine, operatorId: users.adminId },
  ]);
  const attempts: string[] = [];
  const recovered = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      HITCHLET_LOGTO_FILE: users.logto.configFile,
      HITCHLET_SECRET_KEY_FILE: master,
      HITCHLET_ENROLLMENT_ORIGIN: origin,
      LOG_LEVEL: "silent",
    }),
    {
      storage,
      secrets: await LocalSecretStore.open(directory, master),
      dockerEngineDeployment: {
        supports: () => true,
        async ensure(target) {
          attempts.push(target.machineId);
          return { nativeId: "isolated-engine", version: "29.1.3" };
        },
      },
    },
  );
  cleanup.push(() => recovered.close());
  const url = `/v1/machines/${machine}/engine-deployment`;
  const headers = { authorization: "Bearer " + users.adminToken };
  await expect
    .poll(
      async () => (await recovered.inject({ url, headers })).json().operation,
    )
    .toMatchObject({
      id: operation,
      phase: "awaiting_connection",
      engineVersion: "29.1.3",
      issue: null,
    });
  expect(attempts).toEqual([machine]);
  expect(
    await storage.get(
      "SELECT state,attempt_count,owner_token FROM operations WHERE id=?",
      [operation],
    ),
  ).toEqual({ state: "unknown", attempt_count: 2n, owner_token: null });
});

it("persists the selected machine and original container request through the admin API", async () => {
  const machine = randomUUID();
  const id = randomUUID();
  const { app, storage, users } = await enrollmentFixture(
    {
      supports: () => true,
      async ensure(target) {
        expect(target.machineId).toBe(machine);
        return { nativeId: "pending-engine", version: "29.1.3" };
      },
    },
    "http://127.0.0.1:14301",
    true,
  );
  const now = Date.now();
  await storage.run(
    "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,'Ubuntu','local','dedicated','linux','arm64',?,?)",
    [machine, now, now],
  );
  await storage.run(
    "INSERT INTO host_enrollments(id,host_identity,machine_id,snapshot_json,device_credential_hash) VALUES(?,?,?,?,?)",
    [
      randomUUID(),
      randomUUID(),
      machine,
      JSON.stringify({ version: "Ubuntu 24.04" }),
      "a".repeat(64),
    ],
  );
  const url = `/v1/machines/${machine}/engine-environments`;
  const headers = { authorization: "Bearer " + users.adminToken };
  const tenant = { authorization: "Bearer " + users.consumerToken };
  const payload = {
    image: { versionId: users.imageVersionId },
    networkProfileId: users.networkProfileId,
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
    clientRef: "original",
  };
  const submit = (body: unknown, actor = headers) =>
    app.inject({
      method: "PUT",
      url: url + "/" + id,
      headers: actor,
      payload: body as Record<string, unknown>,
    });
  expect((await app.inject({ url, headers: tenant })).statusCode).toBe(403);
  expect((await submit(payload, tenant)).statusCode).toBe(403);
  expect(
    (await submit({ ...payload, allowedNodeIds: [randomUUID()] })).statusCode,
  ).toBe(422);
  expect(
    (
      await submit({
        ...payload,
        image: { imageId: randomUUID(), alias: "latest" },
      })
    ).statusCode,
  ).toBe(422);
  const [first, second] = await Promise.all([submit(payload), submit(payload)]);
  expect(first.statusCode, first.body).toBe(202);
  expect(second.statusCode, second.body).toBe(202);
  const receipt = {
    id,
    machineId: machine,
    clientRef: "original",
    phase: "waiting_for_engine",
    nodeId: null,
    ticketId: null,
    issue: null,
  };
  expect(first.json()).toEqual(receipt);
  expect(second.json()).toEqual(receipt);
  expect((await app.inject({ url, headers })).json()).toEqual([receipt]);
  expect(
    (await submit({ ...payload, clientRef: "different" })).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        url: `/v1/machines/${randomUUID()}/engine-environments`,
        headers,
      })
    ).json(),
  ).toEqual([]);
});

it("persists a normalized per-site discovery scope and can return to live interface detection", async () => {
  const { app, users, storage } = await enrollmentFixture();
  const url = "/v1/private-cloud/smart-plugs/scan-settings";
  const headers = { authorization: "Bearer " + users.adminToken };
  const put = (subnets: string[] | null) =>
    app.inject({
      method: "PUT",
      url,
      headers: { ...headers, "idempotency-key": randomUUID() },
      payload: { siteId: "local", subnets },
    });
  expect((await app.inject(url)).statusCode).toBe(401);
  const auto = await app.inject({ url, headers });
  expect(auto.statusCode).toBe(200);
  expect(auto.json()).toMatchObject({
    siteId: "local",
    subnets: null,
    effectiveSubnets: auto.json().detectedSubnets,
  });
  const updated = await put([
    "192.0.2.37/24",
    "192.0.2.0/24",
    "198.51.100.4/30",
  ]);
  expect(updated.statusCode).toBe(200);
  const selected = ["192.0.2.0/24", "198.51.100.4/30"];
  expect(updated.json()).toMatchObject({
    subnets: selected,
    effectiveSubnets: selected,
    detectedSubnets: auto.json().detectedSubnets,
  });
  for (const invalid of [
    [],
    ["192.0.2.0"],
    ["::1/64"],
    ["192.0.2.0/32"],
    ["192.0.2.0/33"],
  ]) {
    expect((await put(invalid)).statusCode).toBe(422);
  }
  expect((await app.inject({ url, headers })).json().subnets).toEqual(selected);
  expect(
    (await app.inject({ url: url + "?siteId=elsewhere", headers })).json(),
  ).toMatchObject({ subnets: null, detectedSubnets: [], effectiveSubnets: [] });
  expect((await put(null)).json()).toEqual(auto.json());
  expect(
    await storage.all("SELECT * FROM private_cloud_scan_settings"),
  ).toHaveLength(0);
});
it("discovers and verifies a private plug over real UDP with encrypted storage and no switch write", async () => {
  const { app, storage, users, directory, master } = await enrollmentFixture();
  const address = "127.0.0.1",
    did = "9136",
    token = randomBytes(16);
  const digest = (...data: Buffer[]) =>
    createHash("md5").update(Buffer.concat(data)).digest();
  const key = digest(token),
    iv = digest(key, token);
  const methods: string[] = [];
  const socket = createSocket("udp4");
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(54321, address, resolve);
  });
  cleanup.push(async () => {
    socket.close();
  });
  socket.on("message", (request, peer) => {
    const header = Buffer.alloc(32);
    header.writeUInt32BE(0x21310020);
    header.writeUInt32BE(Number(did), 8);
    header.writeUInt32BE(2345, 12);
    if (request.length === 32) {
      socket.send(header, peer.port, peer.address);
      return;
    }
    const decrypt = createDecipheriv("aes-128-cbc", key, iv);
    const { id, method, params } = JSON.parse(
      Buffer.concat([
        decrypt.update(request.subarray(32)),
        decrypt.final(),
      ]).toString(),
    );
    methods.push(method);
    const result =
      method === "miIO.info"
        ? { model: "cuco.plug.v3", mac: "00:11:22:33:44:55" }
        : [{ ...params[0], code: 0, value: params[0].siid === 2 ? true : 0 }];
    const encode = createCipheriv("aes-128-cbc", key, iv);
    const data = Buffer.concat([
      encode.update(JSON.stringify({ id, result })),
      encode.final(),
    ]);
    header.writeUInt16BE(32 + data.length, 2);
    digest(header.subarray(0, 16), token, data).copy(header, 16);
    socket.send(Buffer.concat([header, data]), peer.port, peer.address);
  });
  const root = "/v1/private-cloud/smart-plugs";
  const post = (path: string, payload: object) =>
    app.inject({
      method: "POST",
      url: root + path,
      headers: {
        authorization: "Bearer " + users.adminToken,
        "idempotency-key": randomUUID(),
      },
      payload,
    });
  expect((await app.inject(root)).statusCode).toBe(401);
  const scope = await app.inject({
    method: "PUT",
    url: root + "/scan-settings",
    headers: {
      authorization: "Bearer " + users.adminToken,
      "idempotency-key": randomUUID(),
    },
    payload: { subnets: ["127.0.0.0/30"] },
  });
  expect(scope.statusCode).toBe(200);
  const subnetScan = await post("/discover", {});
  expect(subnetScan.json().candidates).toMatchObject([
    { address, deviceId: did },
  ]);
  expect(methods).toEqual([]);
  const scan = await post("/discover", { address });
  expect(scan.statusCode).toBe(200);
  expect(scan.json().candidates).toMatchObject([{ address, deviceId: did }]);
  expect(
    (await post("", { provider: "unknown", deviceId: did })).statusCode,
  ).toBe(422);
  expect(
    (await post("", { provider: "xiaomi", deviceId: "other-vendor-id" }))
      .statusCode,
  ).toBe(422);
  expect(
    (await post("", { provider: "xiaomi", deviceId: did, token: "bad" }))
      .statusCode,
  ).toBe(422);
  const registration = await post("", {
    provider: "xiaomi",
    deviceId: did,
    address,
    token: token.toString("hex"),
  });
  expect(registration.statusCode).toBe(200);
  expect(registration.body).not.toContain(token.toString("hex"));
  expect(registration.body).not.toContain("secret:");
  expect(registration.json().providers).toMatchObject([
    { id: "xiaomi", models: ["cuco.plug.v3"] },
  ]);
  const p = registration.json().plugs[0];
  expect(p).toMatchObject({
    provider: "xiaomi",
    model: "cuco.plug.v3",
    metered: true,
    on: true,
    watts: 0,
    status: "verified",
    credential: true,
    deviceId: did,
  });
  expect(methods).toEqual(["miIO.info", "get_properties", "get_properties"]);
  const ref = await storage.get<{ secret_ref: string }>(
    "SELECT secret_ref FROM smart_plugs",
  );
  const secrets = await LocalSecretStore.open(directory, master);
  expect(await secrets.get(ref!.secret_ref)).toBe(token.toString("hex"));
  const removed = await post("/" + p.peripheralId + "/remove", {
    expectedBindingId: null,
  });
  expect(removed.json().plugs).toEqual([]);
  await expect(secrets.get(ref!.secret_ref)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await storage.all("SELECT * FROM plug_secret_cleanup")).toEqual([]);
});
