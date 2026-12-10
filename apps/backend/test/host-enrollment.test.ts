import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { hostEnrollmentSecretRef } from "@hitchlet/inventory";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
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
import { buildApp } from "../src/bootstrap/app.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function enrollmentFixture(
  dockerEngineDeployment?: import("@hitchlet/contracts/admin").IDockerEngineDeploymentProvider,
  origin = "https://hitchlet.test",
  deviceService = false,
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
  const users = await initializeSimulatorLedger(storage);
  const app = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      GUI_DIR: gui,
      HITCHLET_SECRET_KEY_FILE: master,
      HITCHLET_ENROLLMENT_ORIGIN: origin,
      ...(deviceService ? { HITCHLET_DEVICE_BIN_DIR: directory } : {}),
      HITCHLET_ENROLLMENT_SSH_SOURCE: "192.168.50.1",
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

const enrollmentUrl = (id: string) => "/v1/host-enrollments/" + id;
const sshInventoryUrl = (machineId: string) =>
  "/v1/machines/" + machineId + "/ssh-inventory";
const setupUrl = "/v1/host-enrollments/setup";
const hostKey = "ssh-ed25519 AAAAAAAA";

it("archives forced SSH bindings and certifies a recovered device under one new machine UUID", async () => {
  const { app, users, storage, directory, master } = await enrollmentFixture();
  const collect = vi
    .spyOn(HostEnrollmentSshConnection.prototype, "collect")
    .mockResolvedValue({
      name: "restored-ubuntu",
      os: "linux",
      version: "Ubuntu 24.04",
      architecture: "arm64",
      cpu: "fixture",
      logicalCpu: 2,
      memoryMiB: 2048,
      diskMiB: 8192,
      backends: ["docker"],
      addresses: ["127.0.0.1"],
      collectedAt: new Date().toISOString(),
    });
  cleanup.push(async () => {
    collect.mockRestore();
  });
  const identity = randomUUID(),
    marker = randomUUID();
  const attach = [
    identity,
    "127.0.0.1",
    "22",
    hostKey,
    "",
    "hitchlet-2",
    "linux",
    "1002",
    marker,
  ].join("\n");
  const admin = { authorization: "Bearer " + users.adminToken };
  const firstPublic = (await devicePost(app, "bootstrap", identity)).body;
  const first = (await devicePost(app, "ready", attach)).json<{
    machineId: string;
  }>().machineId;
  expect(first).toMatch(/^[\da-f-]{36}$/);
  const row = await storage.get<{ id: string }>(
    "SELECT id FROM host_enrollments WHERE machine_id=?",
    [first],
  );
  expect(row).toBeDefined();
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
  const secrets = await LocalSecretStore.open(directory, master);
  await expect(
    secrets.get(hostEnrollmentSecretRef(row!.id)),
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
  const secondPublic = (await devicePost(app, "bootstrap", identity)).body;
  expect(secondPublic).not.toBe(firstPublic);
  const second = (await devicePost(app, "ready", attach)).json<{
    machineId: string;
  }>().machineId;
  expect(second).toMatch(/^[\da-f-]{36}$/);
  expect(second).not.toBe(first);
  expect((await devicePost(app, "ready", attach)).json()).toMatchObject({
    machineId: second,
  });
  expect(collect.mock.lastCall?.[0].account?.username).toBe("hitchlet-2");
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

it("debits a lost-identity successor only after a verified Engine rebind, exactly once", async () => {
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
  const replacement = await register();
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
  expect(await pool()).toEqual({ cpu: 2000n, memory: 2048n });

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
});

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
  const users = await initializeSimulatorLedger(storage);
  const app = await buildApp(
    loadConfig({ DATA_DIR: directory, LOG_LEVEL: "silent" }),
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
  "starts or retries by installed identity without allocating a machine over %s",
  async (scheme) => {
    const { app, origin, users, storage, directory, master } =
      await enrollmentFixture(undefined, scheme + "://hitchlet.test");
    const id = randomUUID();
    const identity = randomUUID();
    const headers = { authorization: "Bearer " + users.adminToken };
    const setup = await app.inject({ url: setupUrl, headers });
    expect(setup.statusCode).toBe(200);
    expect(setup.json()).toEqual({
      scripts: {
        sh: origin + "/join/RegisterMachine.sh",
        cmd: origin + "/join/RegisterMachine.cmd",
      },
      cleanup: {
        sh: origin + "/join/CleanMachine.sh",
        cmd: origin + "/join/CleanMachine.cmd",
      },
    });
    const windows = await app.inject({ url: "/join/RegisterMachine.cmd" });
    const shell = await app.inject({ url: "/join/RegisterMachine.sh" });
    expect(windows.statusCode).toBe(200);
    expect(shell.statusCode).toBe(200);
    expect(windows.body).toContain("/bootstrap");
    expect(windows.body).toContain("/ready");
    expect(shell.body).toContain('post_linux bootstrap "$identity" 20');
    expect(shell.body).toContain('post_linux ready "$body" 30');
    for (const response of [windows, shell])
      expect(response.body).not.toContain("Authorization");
    expect(
      (
        await app.inject({
          url: "/join/" + "a".repeat(43) + "/RegisterMachine.sh",
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/host-enrollments",
          headers,
          payload: { id },
        })
      ).statusCode,
    ).toBe(404);
    const retired = await app.inject({
      method: "POST",
      url: enrollmentUrl(id) + "/run",
      headers,
      payload: {},
    });
    expect(retired.statusCode).toBe(404);
    const paths = (await app.inject({ url: "/v1/openapi.json" })).json().paths;
    expect(paths["/v1/host-enrollments/{id}/run"]).toBeUndefined();
    expect(paths["/v1/host-enrollments/{id}"]).toBeUndefined();
    expect(paths["/v1/host-enrollments/{id}/verify"]).toBeUndefined();
    expect(paths["/v1/machines/{id}/ssh-inventory"].get).toBeDefined();
    expect(paths["/v1/host-enrollments/bootstrap"].post.security).toEqual([]);
    expect(paths["/join/{script}"].get.security).toEqual([]);
    expect(
      await storage.get("SELECT id FROM host_enrollments"),
    ).toBeUndefined();

    const first = await devicePost(app, "bootstrap", identity);
    expect(first.statusCode).toBe(200);
    expect(first.body).toMatch(/^ssh-ed25519 /);
    expect((await devicePost(app, "bootstrap", identity)).body).toBe(
      first.body,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: enrollmentUrl(id) + "/bootstrap",
          headers: { "content-type": "text/plain" },
          payload: identity,
        })
      ).statusCode,
    ).toBe(404);
    const record = await storage.get<{ id: string; machine_id: string | null }>(
      "SELECT id,machine_id FROM host_enrollments WHERE host_identity=?",
      [identity],
    );
    expect(record).toMatchObject({ id: expect.any(String), machine_id: null });
    expect(record?.id).not.toBe(id);
    expect(
      await storage.get("SELECT id FROM machines WHERE id IN (?,?)", [
        record!.id,
        identity,
      ]),
    ).toBeUndefined();
    const secrets = await LocalSecretStore.open(directory, master);
    expect(
      Object.keys(
        JSON.parse(await secrets.get(hostEnrollmentSecretRef(record!.id))),
      ).sort(),
    ).toEqual(["privateKey", "publicKey"]);
  },
);

it("resumes the saved device record and leaves failed SSH attempts out of inventory", async () => {
  const { app, users, storage, directory, master } = await enrollmentFixture();
  const id = randomUUID();
  const identity = randomUUID();
  const payload = (port: string) =>
    [identity, "127.0.0.1", port, hostKey, "Host A"].join("\n");
  expect((await devicePost(app, "ready", payload("1"))).statusCode).toBe(404);

  // A repeat bootstrap for the same installation reuses the seeded SSH keys.
  await storage.run(
    "INSERT INTO host_enrollments(id,host_identity) VALUES(?,?)",
    [id, identity],
  );
  const material = new HostEnrollmentSshConnection().generateKeyPair();
  const secrets = await LocalSecretStore.open(directory, master);
  await secrets.getOrCreate(hostEnrollmentSecretRef(id), () =>
    JSON.stringify(material),
  );

  const claim = await devicePost(app, "bootstrap", identity);
  expect(claim.statusCode).toBe(200);
  expect(claim.body).toBe(material.publicKey);
  for (const attempt of [1, 2]) {
    const ready = await devicePost(app, "ready", payload("1"));
    expect(ready.statusCode, "attempt " + attempt).toBe(200);
    expect(ready.json()).toEqual({ error: "ssh_unreachable", machineId: null });
  }
  expect((await devicePost(app, "bootstrap", identity)).body).toBe(claim.body);
  expect(
    await storage.get(
      "SELECT attachment_json FROM host_enrollments WHERE id=?",
      [id],
    ),
  ).toEqual({ attachment_json: null });
  expect(
    await storage.get(
      "SELECT id,machine_id FROM host_enrollments WHERE host_identity=?",
      [identity],
    ),
  ).toEqual({
    id,
    machine_id: null,
  });
  expect(
    await storage.get("SELECT id FROM machines WHERE id IN (?,?)", [
      id,
      identity,
    ]),
  ).toBeUndefined();
  const status = await app.inject({
    url: enrollmentUrl(id),
    headers: { authorization: "Bearer " + users.adminToken },
  });
  expect(status.statusCode).toBe(404);
  expect(
    (
      await app.inject({
        url: sshInventoryUrl(id),
        headers: { authorization: "Bearer " + users.adminToken },
      })
    ).statusCode,
  ).toBe(404);
  expect(
    await storage.get(
      "SELECT name FROM pragma_table_info('host_enrollments') WHERE name='error'",
    ),
  ).toBeUndefined();

  const collect = vi
    .spyOn(HostEnrollmentSshConnection.prototype, "collect")
    .mockResolvedValue({
      name: "observed-host",
      os: "linux",
      version: "Ubuntu 24.04",
      architecture: "amd64",
      cpu: "fixture",
      logicalCpu: 2,
      memoryMiB: 1024,
      diskMiB: 2048,
      addresses: ["127.0.0.1"],
      backends: [],
      collectedAt: new Date().toISOString(),
    });
  cleanup.push(async () => {
    collect.mockRestore();
  });
  const corrected = await devicePost(app, "ready", payload("2"));
  expect(corrected.statusCode).toBe(200);
  expect(corrected.json()).toEqual({
    error: null,
    machineId: expect.any(String),
  });
  expect(collect.mock.calls[0]?.[0].port).toBe(2);
  expect((await devicePost(app, "ready", payload("3"))).statusCode).toBe(409);
});

it("defaults to the collected hostname and stores repeatable display labels independently", async () => {
  const { app, storage, users } = await enrollmentFixture();
  const collect = vi
    .spyOn(HostEnrollmentSshConnection.prototype, "collect")
    .mockImplementation(async (target) => ({
      name: "reported-host",
      os: "linux",
      version: "Ubuntu 24.04",
      architecture: "amd64",
      cpu: "fixture",
      logicalCpu: 2,
      memoryMiB: 1024,
      diskMiB: 2048,
      addresses: [target.host],
      backends: [],
      collectedAt: new Date().toISOString(),
    }));
  cleanup.push(async () => {
    collect.mockRestore();
  });
  const devices = await Promise.all(
    ["", "reported-host", "Studio alias"].map(async (label, index) => {
      const identity = randomUUID();
      const address = "127.0.0." + (index + 1);
      const bootstrap = await devicePost(app, "bootstrap", identity);
      expect(bootstrap.statusCode).toBe(200);
      const before = await storage.get<{
        id: string;
        machine_id: string | null;
      }>("SELECT id,machine_id FROM host_enrollments WHERE host_identity=?", [
        identity,
      ]);
      expect(before?.machine_id).toBeNull();
      const ready = (name: string) =>
        devicePost(
          app,
          "ready",
          [identity, address, "22", hostKey, name].join("\n"),
        );
      const first = await ready(label);
      expect(first.statusCode).toBe(200);
      const { machineId } = first.json();
      expect(machineId).toMatch(/^[a-f0-9-]{36}$/);
      expect(machineId).not.toBe(identity);
      expect(machineId).not.toBe(before?.id);
      expect(first.json()).toEqual({ machineId, error: null });
      expect((await ready("changed retry label")).json()).toEqual({
        machineId,
        error: null,
      });
      return { id: machineId, identity, address };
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
  const refreshed = await devicePost(
    app,
    "ready",
    [selected.identity, selected.address, "22", hostKey, "Studio alias"].join(
      "\n",
    ),
  );
  expect(refreshed.json()).toEqual({ machineId: selected.id, error: null });
  const admin = { authorization: "Bearer " + users.adminToken };
  const readInventory = () =>
    app.inject({ url: sshInventoryUrl(selected.id), headers: admin });
  const refreshInventory = () =>
    app.inject({
      method: "POST",
      url: sshInventoryUrl(selected.id) + "/refresh",
      headers: admin,
    });
  const saved = await readInventory();
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({ name: "reported-host" });
  expect(saved.json()).not.toHaveProperty("stage");
  const refresh = await refreshInventory();
  expect(refresh.statusCode).toBe(200);
  expect(refresh.json()).toMatchObject({
    error: null,
    snapshot: { name: "reported-host" },
  });
  collect.mockRejectedValueOnce(new Error("SSH unavailable"));
  const failedRefresh = await refreshInventory();
  expect(failedRefresh.statusCode).toBe(200);
  expect(failedRefresh.json()).toEqual({
    error: "ssh_unreachable",
    snapshot: refresh.json().snapshot,
  });
  expect((await readInventory()).json()).toEqual(refresh.json().snapshot);
  expect(await nameOf(selected.id)).toBe("reported-host");
});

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
      "INSERT INTO host_enrollments(id,host_identity,attachment_json,machine_id,snapshot_json) VALUES(?,?,?,?,?)",
      [
        id,
        id,
        JSON.stringify({
          identity: id,
          name: id,
          host: "192.0.2.23",
          port: 22,
          hostKey: "ssh-ed25519 AAAAAAAA",
        }),
        id,
        JSON.stringify({ os: "linux", version: "Ubuntu 26.04 LTS" }),
      ],
    );
  }
  const headers = { authorization: "Bearer " + users.adminToken };
  const tenant = { authorization: "Bearer " + users.consumerToken };
  const url = `/v1/machines/${selected}/engine-deployment`;
  const inventory = await app.inject({ url: "/v1/machines", headers });
  expect(inventory.statusCode).toBe(200);
  expect(inventory.json()).toContainEqual(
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
  const send = () => app.inject({ method: "POST", url, headers, payload: {} });
  const first = await send();
  expect(first.statusCode).toBe(202);
  const operation = first.json().id;
  expect(first.json()).toMatchObject({ machineId: selected, phase: "running" });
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
    transport: "ssh" as const,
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
    connections.connectDockerOverSsh(target!, reference, evidence),
    connections.connectDockerOverSsh(target!, reference, evidence),
  ]);
  const [current] = await connections.listConnections();
  expect(current).toMatchObject({
    evidence,
    endpointUrl: "ssh://192.0.2.23:22",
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
    await new SQLiteRuntimeBindings(storage).dockerSshRevision(revision),
  ).toEqual({
    attachment: target!.attachment,
    secretVersionRef: reference,
  });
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
  expect((await send()).json()).toEqual(result);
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
    "INSERT INTO host_enrollments(id,host_identity,attachment_json,machine_id,snapshot_json) VALUES(?,?,?,?,?)",
    [
      machine,
      identity,
      JSON.stringify({
        identity,
        name: "Interrupted Engine",
        host: "192.0.2.41",
        port: 22,
        hostKey: "ssh-ed25519 AAAAAAAA",
      }),
      machine,
      JSON.stringify({ version: "Ubuntu 26.04 LTS" }),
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
  await app.close();
  await new SQLiteInstallationStore(storage).advanceControllerEpoch();
  expect(await store.recoverable(now)).toEqual([
    { operationId: operation, machineId: machine, operatorId: users.adminId },
  ]);
  const attempts: string[] = [];
  const recovered = await buildApp(
    loadConfig({
      DATA_DIR: directory,
      HITCHLET_SECRET_KEY_FILE: master,
      HITCHLET_ENROLLMENT_ORIGIN: origin,
      HITCHLET_ENROLLMENT_SSH_SOURCE: "192.168.50.1",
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
