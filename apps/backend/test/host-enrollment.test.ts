import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openStorage, SQLiteInstallationStore } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import { SQLiteEngineDeploymentStore } from "@hitchlet/sqlite/inventory";
import { buildApp } from "../src/bootstrap/app.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function enrollmentFixture(
  dockerEngineDeployment?: import("@hitchlet/contracts/admin").IDockerEngineDeploymentProvider,
) {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-host-enrollment-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const master = join(directory, "test.key");
  await writeFile(master, randomBytes(32), { mode: 0o600 });
  const storage = await openStorage(directory);
  cleanup.push(() => storage.close());
  const users = await initializeSimulatorLedger(storage);
  const origin = "https://hitchlet.test";
  const app = await buildApp(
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
      ...(dockerEngineDeployment ? { dockerEngineDeployment } : {}),
    },
  );
  cleanup.push(() => app.close());
  return { app, storage, origin, users, directory, master };
}

it("gives only administrators an idempotent invitation and pins the first claimant", async () => {
  const { app, origin, users, storage } = await enrollmentFixture();
  const data = { id: randomUUID(), name: "Host A" };
  const admin = { authorization: "Bearer " + users.adminToken };
  const tenant = { authorization: "Bearer " + users.consumerToken };
  const start = (headers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: "/v1/host-enrollments",
      headers,
      payload: data,
    });
  expect((await start(tenant)).statusCode).toBe(403);
  const initial = await start(admin);
  expect(initial.statusCode).toBe(200);
  const invite = initial.json();
  expect((await start(admin)).json()).toEqual(invite);
  const url = invite.scripts.sh.slice(origin.length);
  expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
  expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
  const token = url.split("/")[2]!;
  const identity = randomUUID();
  const claim = (value: string) =>
    app.inject({
      method: "POST",
      url: "/v1/host-enrollments/bootstrap",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "text/plain",
      },
      payload: value,
    });
  const first = await claim(identity);
  expect(first.statusCode).toBe(200);
  expect(first.body).toMatch(/^ssh-ed25519 /);
  expect((await claim(identity)).body).toBe(first.body);
  expect((await claim(randomUUID())).statusCode).toBe(409);
  expect(
    await storage.get(
      "SELECT host_identity,machine_id FROM host_enrollments WHERE id=?",
      [data.id],
    ),
  ).toEqual({ host_identity: identity, machine_id: null });
  expect(
    await storage.get("SELECT id FROM machines WHERE id=?", [data.id]),
  ).toBeUndefined();
});

it("keeps an unverified attachment out of inventory and does not expose its private credentials", async () => {
  const { app, origin, users, storage } = await enrollmentFixture();
  const id = randomUUID();
  const admin = { authorization: "Bearer " + users.adminToken };
  const initial = await app.inject({
    method: "POST",
    url: "/v1/host-enrollments",
    headers: admin,
    payload: { id },
  });
  const token = initial.json().scripts.sh.slice(origin.length).split("/")[2];
  const identity = randomUUID();
  const post = (route: string, payload: string) =>
    app.inject({
      method: "POST",
      url: "/v1/host-enrollments/" + route,
      headers: {
        authorization: "Bearer " + token,
        "content-type": "text/plain",
      },
      payload,
    });
  const claim = await post("bootstrap", identity);
  expect(claim.statusCode).toBe(200);
  const ready = await post(
    "ready",
    [identity, "127.0.0.1", "1", claim.body, "Host A"].join("\n"),
  );
  expect(ready.statusCode).toBe(200);
  expect(ready.json()).toMatchObject({
    stage: "verifying",
    error: "ssh_unreachable",
    machineId: null,
  });
  expect(
    await storage.get("SELECT id FROM machines WHERE id=?", [id]),
  ).toBeUndefined();
  await storage.run("UPDATE host_enrollments SET expires_at_ms=1 WHERE id=?", [
    id,
  ]);
  const renewed = await app.inject({
    method: "POST",
    url: "/v1/host-enrollments",
    headers: admin,
    payload: { id },
  });
  expect(renewed.statusCode).toBe(200);
  const newToken = renewed.json().scripts.sh.slice(origin.length).split("/")[2];
  expect(newToken).not.toBe(token);
  expect((await post("bootstrap", identity)).statusCode).toBe(404);
  const reclaim = await app.inject({
    method: "POST",
    url: "/v1/host-enrollments/bootstrap",
    headers: {
      authorization: "Bearer " + newToken,
      "content-type": "text/plain",
    },
    payload: identity,
  });
  expect(reclaim.body).toBe(claim.body);
  const status = await app.inject({
    method: "GET",
    url: "/v1/host-enrollments/" + id,
    headers: admin,
  });
  expect(status.statusCode).toBe(200);
  expect(status.body).not.toContain(newToken);
  expect(status.body).not.toContain("ssh-ed25519");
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
      "INSERT INTO host_enrollments(id,operator_id,token_hash,expires_at_ms,host_identity,attachment_json,machine_id,snapshot_json) VALUES(?,?,?,?,?,?,?,?)",
      [
        id,
        users.adminId,
        randomUUID(),
        now,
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
    "INSERT INTO host_enrollments(id,operator_id,token_hash,expires_at_ms,host_identity,attachment_json,machine_id,snapshot_json) VALUES(?,?,?,?,?,?,?,?)",
    [
      machine,
      users.adminId,
      randomUUID(),
      now,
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
