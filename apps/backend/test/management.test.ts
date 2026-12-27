import { roleScopes } from "@hitchlet/access";
import {
  fixtureLogto,
  fixtureServiceConsumer,
  fixtureSessionHeaders,
} from "./fixtures/logto.js";
import { SQLiteAdminCommandStore } from "@hitchlet/sqlite/audit";
import {
  seedDockerConnection,
  seedDockerHost,
} from "./fixtures/native-docker.js";
import { createLeaseAccess } from "../src/bootstrap/sqlite/access.js";
import { SQLiteLeaseAccessReadStore } from "@hitchlet/sqlite/access";
import { type PreparedManagementRequest } from "@hitchlet/contracts/admin";
import { SQLiteProfileRevocationStore } from "@hitchlet/sqlite/administration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, readFile, access, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStorage } from "@hitchlet/sqlite";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { createManagementService } from "../src/bootstrap/sqlite/management.js";
import { createTicketService } from "../src/bootstrap/sqlite/tickets.js";
import { SQLiteProfileStore } from "@hitchlet/sqlite/administration";
import type { ConsumerInput } from "@hitchlet/contracts/admin";
import { createOperationWorker } from "../src/bootstrap/sqlite/operation-worker.js";
import { createLeaseService } from "../src/bootstrap/sqlite/leases.js";
import { createConsumerTicketLifecycle } from "../src/bootstrap/sqlite/consumer-ticket-lifecycle.js";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { HitchletClient } from "@hitchlet/sdk";
import { AdminService } from "../src/workflows/manage-platform/inventory-admin.js";
import { NodeCapabilityAttestationReceiptSchema } from "@hitchlet/contracts/admin";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
async function fixture(withSecrets = false) {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-d24-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [resolve("dist/cli/init-simulator.js")],
    { env: { ...process.env, DATA_DIR: dir } },
  );
  const value = (pattern: RegExp) => {
    const found = stdout.match(pattern)?.[1];
    if (!found) throw new Error("Incomplete fixture");
    return found;
  };
  const consumerId = value(/Consumer ID: (\S+)/),
    humanAdminId = value(/Initial admin ID: (\S+)/),
    versionId = value(/Image version: (\S+)/),
    networkId = value(/Network profile: (\S+)/);
  const db = await openStorage(dir);
  cleanups.push(() => db.close());
  const adminId = await fixtureServiceConsumer(db, humanAdminId);
  const logto = await fixtureLogto(join(dir, "logto.json"));
  const actors = {
    viewer: [randomUUID(), randomUUID(), randomUUID()],
    operator: [randomUUID()],
    admin: [randomUUID()],
    consumer: [],
  };
  const machines = {
    administrator: { consumerId: adminId, scopes: roleScopes("admin") },
    restricted: { consumerId: adminId, scopes: ["tickets:read"] },
    owner: { consumerId, scopes: roleScopes("consumer") },
    restrictedOwner: { consumerId, scopes: ["tickets:read"] },
    ...Object.fromEntries(
      Object.entries(actors).flatMap(([role, ids]) =>
        ids.map((id) => [
          id,
          {
            consumerId: id,
            scopes: roleScopes(
              role === "admin" ? "viewer" : (role as ConsumerInput["role"]),
            ),
          },
        ]),
      ),
    ),
  };
  await logto.writeMachines(machines, { administrator: humanAdminId });
  const token = await logto.token("owner");
  const adminToken = await logto.token("administrator");
  const restrictedToken = await logto.token("restricted");
  let secrets: LocalSecretStore | undefined;
  if (withSecrets) {
    const keyDir = await mkdtemp(join(tmpdir(), "hitchlet-d24-key-"));
    cleanups.push(() => rm(keyDir, { recursive: true, force: true }));
    const keyFile = join(keyDir, "master.key");
    await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
    secrets = await LocalSecretStore.open(dir, keyFile);
  }
  const tickets = createTicketService({ storage: db }),
    service = createManagementService(db, tickets);
  const app = await buildApp(
    loadConfig({
      DATA_DIR: dir,
      HITCHLET_LOGTO_FILE: logto.configFile,
      LOG_LEVEL: "silent",
      HOST: "127.0.0.1",
    }),
    { storage: db, ...(secrets ? { secrets } : {}) },
  );
  cleanups.push(() => app.close());
  const headers = (tokenValue = adminToken, key?: string) => ({
    authorization: `Bearer ${tokenValue}`,
    ...(key ? { "idempotency-key": key } : {}),
  });
  const owner = (await service.consumers()).find((c) => c.id === consumerId)!;
  const input = (overrides: Partial<ConsumerInput> = {}): ConsumerInput => ({
    name: `fixture-${randomUUID()}`,
    kind: "human",
    role: "consumer",
    status: "active",
    authorization: owner.authorization,
    quota: owner.quota,
    ...overrides,
  });
  const add = async (
    role: ConsumerInput["role"],
    authorization = owner.authorization,
  ) => {
    const id = actors[role].shift();
    if (!id) throw new Error("Fixture identity pool exhausted for " + role);
    const c = await service.saveConsumer(
      input({ role, authorization, kind: "service" }),
      adminId,
      "fixture",
      id,
    );
    return { ...c, token: await logto.token(id) };
  };
  const acquire = (who = consumerId, key = randomUUID()) =>
    tickets.acquire(who, key, {
      image: { versionId },
      networkProfileId: networkId,
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
    });
  return {
    dir,
    db,
    secrets,
    app,
    service,
    tickets,
    headers,
    token,
    adminToken,
    restrictedToken,
    logto,
    machines,
    humanAdminId,
    consumerId,
    adminId,
    versionId,
    networkId,
    owner,
    input,
    add,
    acquire,
  };
}

describe("profile grant administration and management replay", () => {
  it.each(["queued", "reserved", "provisioning", "ready"])(
    "atomically revokes %s tickets and retains claims until cleanup while paused",
    async (phase) => {
      const f = await fixture(),
        t = await f.acquire(),
        installation = (await f.db.get<{ installation_id: string }>(
          "SELECT installation_id FROM installations",
        ))!.installation_id;
      const worker = createOperationWorker({
        storage: f.db,
        installationId: installation,
        execution: new PersistentSimulator(join(f.dir, "external")),
      });
      if (phase !== "queued") await f.tickets.reserveNext();
      if (phase === "ready") await worker.reconcileBeforeScheduling();
      if (phase === "provisioning")
        await f.db.run("UPDATE tickets SET phase='provisioning' WHERE id=?", [
          t.ticketId,
        ]);
      const revision = (await f.db.get<{ current_revision_id: string }>(
        "SELECT current_revision_id FROM network_profiles WHERE id=?",
        [f.networkId],
      ))!.current_revision_id;
      const input = {
        profileKind: "network",
        profileRevisionId: revision,
        expectedProfileVersion: 1,
        reason: "Emergency incident",
      };
      const preview = await f.app.inject({
        method: "POST",
        url: "/v1/admin/profile-grants/revoke/preview",
        headers: f.headers(),
        payload: input,
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({
        affectedTicketIds: [t.ticketId],
        canRevoke: true,
      });
      expect(
        await f.db.get("SELECT count(*) n FROM profile_grant_revocations"),
      ).toEqual({ n: 0n });
      await f.db.run(
        "UPDATE system_maintenance SET paused=1 WHERE singleton=1",
      );
      const revoke = (token?: string) =>
        f.app.inject({
          method: "POST",
          url: "/v1/admin/profile-grants/revoke",
          headers: f.headers(token, "revoke-grant"),
          payload: input,
        });
      const first = await revoke();
      expect(first.statusCode, first.body).toBe(200);
      expect((await revoke()).json()).toEqual(first.json());
      const row = await f.db.get<{
        phase: string;
        terminal_reason: string;
        scheduling_reason_json: string;
      }>(
        "SELECT phase,terminal_reason,scheduling_reason_json FROM tickets WHERE id=?",
        [t.ticketId],
      );
      expect(row!.terminal_reason).toBe("admin_revoke");
      expect(row!.scheduling_reason_json).toContain("PROFILE_GRANT_REVOKED");
      if (phase !== "queued") {
        expect(row!.phase).toBe("releasing");
        expect(
          await f.db.get(
            "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
          ),
        ).toEqual({ n: 1n });
        await f.db.run(
          "UPDATE installations SET controller_epoch=2 WHERE singleton=1",
        );
        await createOperationWorker({
          storage: f.db,
          installationId: installation,
          controllerEpoch: 2,
          execution: new PersistentSimulator(join(f.dir, "external")),
        }).reconcileBeforeScheduling();
        expect(
          await f.db.get(
            "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
          ),
        ).toEqual({ n: 0n });
      }
      expect(
        (await f.db.get<{ phase: string }>(
          "SELECT phase FROM tickets WHERE id=?",
          [t.ticketId],
        ))!.phase,
      ).toBe("released");
      await f.db.run(
        "UPDATE system_maintenance SET paused=0 WHERE singleton=1",
      );
      await expect(f.acquire()).rejects.toBeDefined();
      expect((await revoke(f.restrictedToken)).statusCode).toBe(403);
    },
  );
  it("checks full admin, CSRF, CAS and reason before revocation and supports historical revisions", async () => {
    const f = await fixture(),
      profiles = new SQLiteProfileStore(f.db),
      old = (await profiles.listProfiles("network"))[0]!;
    const next = await profiles.newProfileRevision("network", old.id, 1, {
      config: old.config,
    });
    await f.acquire();
    const body = {
      profileKind: "network",
      profileRevisionId: old.currentRevisionId,
      expectedProfileVersion: 2,
      reason: "old revision only",
    };
    const call = (headers: Record<string, string>, payload: unknown = body) =>
      f.app.inject({
        method: "POST",
        url: "/v1/admin/profile-grants/revoke",
        headers,
        payload,
      });
    expect((await call(f.headers(f.token, "not-admin"))).statusCode).toBe(403);
    expect(
      (await call(f.headers(undefined, "no-reason"), { ...body, reason: " " }))
        .statusCode,
    ).toBe(422);
    expect(
      (
        await call(f.headers(undefined, "stale"), {
          ...body,
          expectedProfileVersion: 1,
        })
      ).statusCode,
    ).toBe(412);
    const { cookie: cookies } = fixtureSessionHeaders(
      await f.logto.session(f.app, "administrator"),
    );
    expect(
      (await call({ cookie: cookies, "idempotency-key": "no-csrf" }))
        .statusCode,
    ).toBe(403);
    const result = await call(f.headers(undefined, "historical-revoke"));
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().affectedTicketIds).toEqual([]);
    const history = await f.app.inject({
      url: `/v1/network-profiles/${old.id}/revisions`,
      headers: f.headers(),
    });
    expect(history.statusCode).toBe(200);
    expect(history.json()).toEqual([
      expect.objectContaining({
        id: next.revisionId,
        isCurrent: true,
        revokedAt: null,
      }),
      expect.objectContaining({
        id: old.currentRevisionId,
        isCurrent: false,
        revokedAt: expect.any(String),
      }),
    ]);
    await expect(f.acquire()).resolves.toBeDefined();
  });
  it("rejects a reference added after execution enumeration without partial revocation and reports unsupported infrastructure", async () => {
    const f = await fixture();
    await f.acquire();
    const revision = (await f.db.get<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM network_profiles WHERE id=?",
      [f.networkId],
    ))!.current_revision_id;
    const body = {
      profileKind: "network" as const,
      profileRevisionId: revision,
      expectedProfileVersion: 1,
      reason: "atomic enumeration",
    };
    const store = new SQLiteProfileRevocationStore(f.db);
    const batch = f.db.batchTransaction.bind(f.db);
    let raced = false;
    const intercept = vi
      .spyOn(f.db, "batchTransaction")
      .mockImplementation(async (statements) => {
        if (
          !raced &&
          statements.some((s) =>
            s.sql.includes("INSERT INTO profile_grant_revocations"),
          )
        ) {
          raced = true;
          await f.acquire();
        }
        return batch(statements);
      });
    await expect(store.revoke(body, f.adminId, "race")).rejects.toMatchObject({
      code: "STORAGE_CAS_FAILED",
    });
    intercept.mockRestore();
    expect(
      await f.db.get("SELECT count(*) n FROM profile_grant_revocations"),
    ).toEqual({ n: 0n });
    expect(
      await f.db.get("SELECT count(*) n FROM tickets WHERE phase='queued'"),
    ).toEqual({ n: 2n });
    await f.tickets.reserveNext();
    const allocation = (await f.db.get<{ id: string }>(
      "SELECT id FROM allocations LIMIT 1",
    ))!.id;
    const infrastructure = randomUUID();
    await f.db.run(
      "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,ownership_json,created_at_ms,updated_at_ms) SELECT ?,'infrastructure',machine_id,node_id,runtime_identity_id,image_artifact_id,1,'present','{}',created_at_ms,updated_at_ms FROM allocations WHERE id=?",
      [infrastructure, allocation],
    );
    expect(await store.preview(body)).toMatchObject({
      canRevoke: false,
      affectedInfrastructureAllocationIds: [infrastructure],
      disabledReasons: ["infrastructure_revocation_unsupported"],
    });
    await expect(
      store.revoke(body, f.adminId, "unsupported"),
    ).rejects.toMatchObject({ code: "execution_mode_unsupported" });
    expect(
      await f.db.get("SELECT count(*) n FROM profile_grant_revocations"),
    ).toEqual({ n: 0n });
  });
  it("cancels a pending claim and refuses stale renewal confirmation and private access after revocation", async () => {
    const f = await fixture(),
      t = await f.acquire();
    await f.tickets.reserveNext();
    const installation = (await f.db.get<{ installation_id: string }>(
      "SELECT installation_id FROM installations",
    ))!.installation_id;
    await createOperationWorker({
      storage: f.db,
      installationId: installation,
      execution: new PersistentSimulator(join(f.dir, "external")),
    }).reconcileBeforeScheduling();
    const lease = (await f.db.get<{
      generation: bigint;
      version: bigint;
      expires_at_ms: bigint;
    }>(
      "SELECT generation,version,expires_at_ms FROM leases WHERE ticket_id=?",
      [t.ticketId],
    ))!;
    const leases = createLeaseService(f.db);
    const pending = await leases.renew(
      f.consumerId,
      t.ticketId,
      "original-claim",
      {
        generation: Number(lease.generation),
        expectedLeaseVersion: Number(lease.version),
        requestedTtlSec: 600,
      },
    );
    expect(pending.outcome).toBe("pending");
    const revision = (await f.db.get<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM network_profiles WHERE id=?",
      [f.networkId],
    ))!.current_revision_id;
    await new SQLiteProfileRevocationStore(f.db).revoke(
      {
        profileKind: "network",
        profileRevisionId: revision,
        expectedProfileVersion: 1,
        reason: "claim race",
      },
      f.adminId,
      "claim-race",
    );
    await leases.reconcilePending();
    expect(
      await f.db.get(
        "SELECT state FROM lease_renewals WHERE lease_id=(SELECT id FROM leases WHERE ticket_id=?)",
        [t.ticketId],
      ),
    ).toEqual({ state: "cancelled" });
    expect(
      (await f.db.get<{ expires_at_ms: bigint }>(
        "SELECT expires_at_ms FROM leases WHERE ticket_id=?",
        [t.ticketId],
      ))!.expires_at_ms,
    ).toBe(lease.expires_at_ms);
    await expect(
      createLeaseAccess(f.db, new SQLiteLeaseAccessReadStore(f.db)).get(
        f.consumerId,
        t.ticketId,
        "post-revocation-access",
        Number(lease.generation),
      ),
    ).rejects.toMatchObject({ code: "profile_grant_revoked" });
    await expect(
      leases.renew(f.consumerId, t.ticketId, "new-claim", {
        generation: Number(lease.generation),
        expectedLeaseVersion: Number(lease.version),
        requestedTtlSec: 600,
      }),
    ).rejects.toBeDefined();
  });
  it("recovers budget writes through the original SDK command after losing the response", async () => {
    const f = await fixture();
    const node = (await f.db.get<{
      id: string;
      version: bigint;
      machine_id: string;
    }>("SELECT id,version,machine_id FROM nodes LIMIT 1"))!;
    const machine = (await f.db.get<{ version: bigint }>(
      "SELECT version FROM machines WHERE id=?",
      [node.machine_id],
    ))!;
    let prepared: PreparedManagementRequest | undefined;
    let lose = true;
    let token = f.adminToken;
    const client = new HitchletClient("https://management.test", {
      auth: { kind: "bearer", token: () => Promise.resolve(token) },
      onManagementPrepared: async (command) => {
        prepared = command;
      },
      fetch: async (input, init) => {
        const result = await f.app.inject({
          method: init!.method as "PUT",
          url: new URL(String(input)).pathname,
          headers: Object.fromEntries(new Headers(init!.headers).entries()),
          payload: String(init!.body),
        });
        if (lose) {
          lose = false;
          expect(result.statusCode, result.body).toBe(200);
          throw new TypeError("lost reply");
        }
        return new Response(result.body, {
          status: result.statusCode,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const zero = { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 };
    await expect(
      client.admin.updateMachineBudget(node.machine_id, {
        expectedVersion: Number(machine.version),
        budget: { maximum: zero },
        systemReserve: zero,
      }),
    ).rejects.toBeDefined();
    expect(prepared).toBeDefined();
    const saved = prepared!;
    expect(await client.admin.resumeManagement(saved)).toMatchObject({
      version: Number(machine.version) + 1,
    });
    token = f.restrictedToken;
    await expect(client.admin.resumeManagement(saved)).rejects.toMatchObject({
      statusCode: 403,
    });
  });
});

describe("D24 management and safe consumer directory", () => {
  it.each([
    ["injected JSON parser", false],
    ["real loopback HTTP", false],
    ["injected JSON parser", true],
    ["real loopback HTTP", true],
  ])(
    "parses the actual SQLite capability receipt through SDK and %s with the unchanged bare-hex fingerprint (bridge=%s)",
    async (transport, dockerBridge) => {
      const f = await fixture(true),
        evidence = {
          engineId: "receipt-engine",
          dockerVersion: "29.5.2",
          apiVersion: "1.54",
          minimumApiVersion: "1.44",
          transport: "ssh" as const,
          os: "linux" as const,
          architecture: "amd64" as const,
          cpuCount: 4,
          memoryBytes: 8 * 1024 ** 3,
          containerCount: 0,
          unmanagedContainerCount: 0,
        },
        secret = await f.secrets!.put("temporary-runtime-reference"),
        connection = await seedDockerConnection(f.db, evidence, secret);
      const address =
        transport === "real loopback HTTP"
          ? await f.app.listen({ host: "127.0.0.1", port: 0 })
          : "http://receipt.test";
      const client = new HitchletClient(address, {
        auth: { kind: "bearer", token: f.adminToken },
        ...(transport === "injected JSON parser"
          ? {
              fetch: async (
                input: string | URL | Request,
                init?: RequestInit,
              ) => {
                const url = new URL(String(input)),
                  response = await f.app.inject({
                    method: (init?.method ?? "GET") as "GET" | "POST" | "PUT",
                    url: url.pathname + url.search,
                    headers: Object.fromEntries(new Headers(init?.headers)),
                    ...(typeof init?.body === "string"
                      ? { payload: init.body }
                      : {}),
                  });
                return new Response(response.body, {
                  status: response.statusCode,
                  headers: { "Content-Type": "application/json" },
                });
              },
            }
          : {}),
      });
      const machine = await client.admin.inventory.createMachine(
        {
          name: "Receipt fixture",
          hostOs: "linux",
          architecture: "amd64",
          capacity: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 1024 },
        },
        "receipt-machine",
      );
      await seedDockerHost(f.db, connection.identity, machine.id);
      const node = await client.admin.inventory.createNode(
          {
            name: "Receipt node",
            machineId: machine.id,
            connectionId: connection.connectionId,
          },
          "receipt-node",
        ),
        installation = await client.admin.inventory.installation();
      const configured = await client.admin.inventory.configureRuntime(
        node.id,
        {
          accessHost: "192.0.2.10",
          networkCidrBase: "172.28.0.0/16",
          userlandProxy: false,
          managementDenyRevisionId:
            installation.platformNetworkDeny!.revisionId,
          managementDenyRules: [],
          runtimeAgent: {
            id: randomUUID(),
            baseUrl: "https://receipt-agent.test",
            tokenSecretRef: secret,
            caSecretRef: secret,
            clientCertSecretRef: secret,
            clientKeySecretRef: secret,
          },
        },
        1,
        "receipt-runtime",
      );
      const revision = dockerBridge
          ? (
              await client.admin.inventory.createNetwork(
                {
                  name: "native bridge receipt",
                  policy: {
                    dockerMode: "bridge",
                    allowedEgress: [],
                    allowedIngressSourceCidrs: [],
                    ipv6: "disabled",
                  },
                  authorizedConsumerIds: [f.adminId],
                },
                "bridge-profile",
              )
            ).revisionId
          : (await f.db.get<{ current_revision_id: string }>(
              "SELECT current_revision_id FROM network_profiles WHERE id=?",
              [f.networkId],
            ))!.current_revision_id,
        report = {
          runId: randomUUID(),
          sha256: "b".repeat(64),
          scopes: Object.fromEntries(
            (dockerBridge
              ? ["resourceLimits"]
              : [
                  "resourceLimits",
                  "firewallInput",
                  "firewallForward",
                  "ipv6",
                  "sshBootstrap",
                  "cleanupRecovery",
                ]
            ).map((scope) => [
              scope,
              {
                status: "passed" as const,
                summary: `Fixture evidence for ${scope}`,
                evidenceRef: `fixture:${scope}`,
              },
            ]),
          ),
        },
        body = {
          expectedEngineId: evidence.engineId,
          expectedDockerVersion: evidence.dockerVersion,
          architecture: "amd64" as const,
          checkedAt: new Date().toISOString(),
          report,
          networkProfileRevisionIds: [revision],
          storageProfileRevisionIds: [],
        },
        rejectUnrelatedQualification = dockerBridge
          ? await (async () => {
              const filteredRevision = (await f.db.get<{
                current_revision_id: string;
              }>(
                "SELECT current_revision_id FROM network_profiles WHERE id=?",
                [f.networkId],
              ))!.current_revision_id;
              await expect(
                client.admin.inventory.attestCapabilities(
                  node.id,
                  { ...body, networkProfileRevisionIds: [filteredRevision] },
                  configured.version,
                  "reject-filtered-partial",
                ),
              ).rejects.toMatchObject({ statusCode: 422 });
              expect(
                (await f.db.get<{ admission: string }>(
                  "SELECT admission FROM nodes WHERE id=?",
                  [node.id],
                ))!.admission,
              ).toBe("disabled");
              return true;
            })()
          : false,
        receipt = await client.admin.inventory.attestCapabilities(
          node.id,
          body,
          configured.version,
          "receipt-attest",
        ),
        expected = createHash("sha256")
          .update(
            JSON.stringify({
              engineId: evidence.engineId,
              connectionRevisionId: connection.connectionRevisionId,
              dockerVersion: evidence.dockerVersion,
              architecture: body.architecture,
              checkedAt: body.checkedAt,
              networkProfileRevisionIds: [revision],
              storageProfileRevisionIds: [],
              report,
            }),
          )
          .digest("hex");
      expect(rejectUnrelatedQualification).toBe(dockerBridge);
      expect(receipt).toMatchObject({
        nodeId: node.id,
        admission: "enabled",
        observedHealth: "healthy",
        capabilityFingerprint: expected,
        version: 3,
      });
      expect(
        NodeCapabilityAttestationReceiptSchema.safeParse({
          ...receipt,
          capabilityFingerprint: `sha256:${expected}`,
        }).success,
      ).toBe(false);
      const saved = (await f.db.get<{
        admission: string;
        capabilities_json: string;
        version: bigint;
      }>("SELECT admission,capabilities_json,version FROM nodes WHERE id=?", [
        node.id,
      ]))!;
      expect(saved.admission).toBe("enabled");
      if (dockerBridge) {
        const capability = JSON.parse(saved.capabilities_json);
        expect(capability.networkPolicyEnforcement).toBe("unsupported");
        expect(capability.supportedAccess).toEqual([]);
        expect(capability.verifiedNetworkProfileRevisionIds).toEqual([]);
        expect(Object.keys(capability.manualReport.scopes)).toEqual([
          "resourceLimits",
        ]);
      }

      expect(JSON.parse(saved.capabilities_json).capabilityFingerprint).toBe(
        expected,
      );
      expect(
        await client.admin.inventory.attestCapabilities(
          node.id,
          body,
          configured.version,
          "receipt-attest",
        ),
      ).toEqual(receipt);
      expect(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM audit_entries WHERE action='node.capabilities_attested' AND target_id=?",
          [node.id],
        ))!.n,
      ).toBe(1n);
    },
  );
  it("reads a real init-simulator seed through HTTP and SDK inventory without projecting its synthetic binding as Portainer evidence", async () => {
    const f = await fixture();
    expect(
      (await f.db.get<{ n: bigint }>(
        "SELECT count(*) AS n FROM provider_connection_revisions WHERE endpoint_ref='simulator://local' AND provider_endpoint_id='simulator'",
      ))!.n,
    ).toBe(1n);
    const response = await f.app.inject({
      url: "/v1/provider-connections",
      headers: f.headers(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
    const client = new HitchletClient("http://m0.test", {
      auth: { kind: "bearer", token: f.adminToken },
      fetch: async (input, init) => {
        const url = new URL(String(input)),
          reply = await f.app.inject({
            method: (init?.method ?? "GET") as "GET" | "POST",
            url: url.pathname + url.search,
            headers: Object.fromEntries(new Headers(init?.headers)),
            ...(typeof init?.body === "string" ? { payload: init.body } : {}),
          });
        return new Response(reply.body, {
          status: reply.statusCode,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    expect(await client.admin.inventory.connections()).toEqual([]);
    const machine = await client.admin.inventory.createMachine(
      {
        name: "M0 disabled registration",
        hostOs: "linux",
        architecture: "arm64",
        capacity: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1024 },
      },
      "m0-disabled-machine",
    );
    expect(machine).toMatchObject({
      admission: "disabled",
      observedPower: "unknown",
    });
    expect(await client.admin.inventory.connections()).toEqual([]);
  });
  it("executes the actual documented JS consumer sequence against the initialized M0 ledger, HTTP JSON parser and durable Simulator", async () => {
    const f = await fixture(),
      installation = (await f.db.get<{ installation_id: string }>(
        "SELECT installation_id FROM installations WHERE singleton=1",
      ))!.installation_id;
    const worker = createOperationWorker({
        storage: f.db,
        installationId: installation,
        execution: new PersistentSimulator(join(f.dir, "external")),
      }),
      leases = createLeaseService(f.db);
    const consumerLifecycle = createConsumerTicketLifecycle(f.db, leases);
    const fetchLogto = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.origin !== "https://m0-documentation.test")
          return fetchLogto(input, init);
        const headers = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        const result = await f.app.inject({
          method: (init?.method ?? "GET") as "GET" | "POST" | "PATCH",
          url: `${url.pathname}${url.search}`,
          headers,
          ...(typeof init?.body === "string" ? { payload: init.body } : {}),
        });
        await f.tickets.reserveNext();
        await worker.reconcileBeforeScheduling();
        await consumerLifecycle.reconcile();
        await leases.reconcilePending();
        return new Response(result.body, {
          status: result.statusCode,
          headers: { "Content-Type": "application/json" },
        });
      },
    );
    vi.stubEnv("HITCHLET_ORIGIN", "https://m0-documentation.test");
    vi.stubEnv("HITCHLET_TOKEN", f.token);
    vi.stubEnv("HITCHLET_COMMAND_FILE", join(f.dir, "original-command.json"));
    const document = await readFile(resolve("../../docs/api-sdk.md"), "utf8"),
      blocks = [...document.matchAll(/```js\n([\s\S]*?)```/g)],
      block = blocks
        .map((match) => match[1]!)
        .find((code) => code.includes("HITCHLET_COMMAND_FILE"))!;
    // A data URL has no package scope. Resolve the public entry with the Node ESM loader.
    const { stdout: sdkUrl } = await promisify(execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      'console.log(import.meta.resolve("@hitchlet/sdk"))',
    ]);
    const source = block.replace(
      '"@hitchlet/sdk"',
      JSON.stringify(sdkUrl.trim()),
    );
    await import(
      `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
    );
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM tickets WHERE phase='released'",
        ))!.n,
      ),
    ).toBe(1);
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(0);
    await expect(
      access(join(f.dir, "original-command.json")),
    ).rejects.toThrow();
  });
  it("uses the same validation for Storage Profile creation and revision and preserves frozen grants", async () => {
    const f = await fixture();
    const originalSource = "/fixture/workspace ";
    const config = {
      sourceRef: originalSource,
      allowedSubpaths: ["project"],
      allowedModes: ["read_only"],
    };
    const first = {
      protocol: "local",
      config,
      secretVersionRef: null,
    };
    const create = (payload: typeof first) =>
      f.app.inject({
        method: "POST",
        url: "/v1/storage-profiles",
        headers: f.headers(undefined, randomUUID()),
        payload: {
          ...payload,
          name: "Fixture storage",
          authorizedConsumerIds: [f.consumerId],
        },
      });
    const blank = { ...first, config: { ...config, sourceRef: " \t " } };
    const invalidCreate = await create(blank);
    expect(invalidCreate.statusCode).toBe(422);
    expect(invalidCreate.json().error.code).toBe("invalid_request");

    const created = await create(first);
    expect(created.statusCode, created.body).toBe(201);
    const { id, revisionId } = created.json<{
      id: string;
      revisionId: string;
    }>();
    const revise = (payload: typeof first) =>
      f.app.inject({
        method: "POST",
        url: `/v1/storage-profiles/${id}/revisions`,
        headers: { ...f.headers(undefined, randomUUID()), "if-match": '"1"' },
        payload,
      });
    const invalidRevision = await revise(blank);
    expect(invalidRevision.statusCode).toBe(422);
    expect(invalidRevision.json().error.code).toBe("invalid_request");

    const acquire = () =>
      f.app.inject({
        method: "POST",
        url: "/v1/tickets",
        headers: f.headers(f.token, randomUUID()),
        payload: {
          image: { versionId: f.versionId },
          networkProfileId: f.networkId,
          resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
          storage: [
            {
              storageProfileId: id,
              authorizedSubpath: "project",
              mountPath: "/workspace/data",
              mode: "read_only",
            },
          ],
        },
      });
    const before = await acquire();
    expect(before.statusCode, before.body).toBe(202);
    const nextSource = "/fixture/revised";
    const next = { ...first, config: { ...config, sourceRef: nextSource } };
    const revised = await revise(next);
    expect(revised.statusCode, revised.body).toBe(201);
    const revisedId = revised.json<{ revisionId: string }>().revisionId;
    expect((await revise(next)).statusCode).toBe(412);
    const after = await acquire();
    expect(after.statusCode, after.body).toBe(202);

    const grant = (ticketId: string) =>
      f.db.get(
        "SELECT g.storage_profile_revision_id AS revision, json_extract(r.config_json, '$.sourceRef') AS source FROM ticket_storage_grants g JOIN storage_profile_revisions r ON r.id=g.storage_profile_revision_id WHERE g.ticket_id=?",
        [ticketId],
      );
    expect(await grant(before.json().ticket.id)).toEqual({
      revision: revisionId,
      source: originalSource,
    });
    expect(await grant(after.json().ticket.id)).toEqual({
      revision: revisedId,
      source: nextSource,
    });
  });
  it("filters catalog grants and immutable versions, keeps each architecture's true minimum, and never exposes source/secret refs", async () => {
    const f = await fixture();
    const storage = await new SQLiteProfileStore(f.db).createProfile(
      "storage",
      {
        name: "Authorized safe data",
        protocol: "local",
        config: {
          sourceRef: "/private/fixture-root",
          allowedSubpaths: ["team/work"],
          allowedModes: ["read_only"],
        },
        secretVersionRef: `secret:${"a".repeat(32)}`,
        authorizedConsumerIds: [f.consumerId],
      },
    );
    await new SQLiteProfileStore(f.db).createProfile("storage", {
      name: "Other data",
      protocol: "local",
      config: {
        sourceRef: "/other-private-root",
        allowedSubpaths: ["other"],
        allowedModes: ["read_write"],
      },
      authorizedConsumerIds: [f.adminId],
    });
    await f.db.run(
      "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms) VALUES(?,?,'docker','container','arm64','linux','fixture:arm','sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',5000,6000,1,'{\"accessProtocols\":[\"ssh\"]}',?)",
      [randomUUID(), f.versionId, Date.now()],
    );
    const response = await f.app.inject({
      url: "/v1/catalog",
      headers: f.headers(f.token),
    });
    expect(response.statusCode).toBe(200);
    const catalog = response.json();
    expect(catalog.storage.map((p: { id: string }) => p.id)).toEqual([
      storage.id,
    ]);
    expect(
      catalog.versions[0].platforms
        .map(
          (p: { minimumResources: { cpuMillis: number } }) =>
            p.minimumResources.cpuMillis,
        )
        .sort((a: number, b: number) => a - b),
    ).toEqual([1, 5000]);
    expect(response.body).not.toMatch(
      /sourceRef|secretVersionRef|private\/fixture|other-private/,
    );
  });
  it("previews using the real normalization/capability/profile eligibility and creates no Ticket, operation or idempotency key", async () => {
    const f = await fixture(),
      body = {
        image: { versionId: f.versionId },
        networkProfileId: f.networkId,
        resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
      };
    const request = () =>
      f.app.inject({
        method: "POST",
        url: "/v1/catalog/preview",
        headers: f.headers(f.token),
        payload: body,
      });
    const first = await request();
    expect(first.statusCode).toBe(200);
    expect(first.json().eligibleNodeIds).toHaveLength(1);
    expect(first.json().capacityGuaranteed).toBe(false);
    await f.db.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.networkPolicyEnforcement','unsupported')",
    );
    expect((await request()).json().eligibleNodeIds).toEqual([]);
    for (const table of ["tickets", "operations", "idempotency_keys"])
      expect(
        Number(
          (await f.db.get<{ n: bigint }>(`SELECT count(*) AS n FROM ${table}`))!
            .n,
        ),
      ).toBe(0);
  });
  it("applies viewer/operator/restricted-admin read scopes independently of revocation permission", async () => {
    const f = await fixture(),
      ticket = await f.acquire(),
      viewer = await f.add("viewer"),
      operator = await f.add("operator"),
      denied = await f.add("admin", {
        imageIds: [],
        nodeIds: [],
        networkProfileIds: [],
        storageProfileIds: [],
      });
    for (const actor of [viewer, operator]) {
      const page = await f.app.inject({
        url: "/v1/admin/tickets",
        headers: f.headers(actor.token),
      });
      expect(page.statusCode).toBe(200);
      expect(page.json().items.map((t: { id: string }) => t.id)).toContain(
        ticket.ticketId,
      );
      expect(
        (
          await f.app.inject({
            url: `/v1/admin/tickets/${ticket.ticketId}`,
            headers: f.headers(actor.token),
          })
        ).statusCode,
      ).toBe(200);
    }
    expect(
      (
        await f.app.inject({
          url: "/v1/admin/tickets",
          headers: f.headers(denied.token),
        })
      ).json().items,
    ).toEqual([]);
    expect(
      (
        await f.app.inject({
          url: "/v1/admin/consumers",
          headers: f.headers(denied.token),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await f.app.inject({
          url: "/v1/admin/tickets",
          headers: f.headers(f.token),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await f.app.inject({
          method: "POST",
          url: `/v1/tickets/${ticket.ticketId}/revoke`,
          headers: f.headers(viewer.token, "viewer-revoke"),
          payload: {
            expectedTicketVersion: 1,
            generation: null,
            reason: "forbidden",
          },
        })
      ).statusCode,
    ).toBe(403);
  });
  it("CAS edits preserve the mapped scope ceiling and never rewrite accepted Tickets", async () => {
    const f = await fixture();
    const ticket = await f.acquire();
    const snapshot = () =>
      f.db.get<{ request_json: string }>(
        "SELECT request_json FROM tickets WHERE id=?",
        [ticket.ticketId],
      );
    const before = await snapshot();
    const update = {
      ...f.input({
        name: "Updated owner",
        kind: f.owner.kind,
        quota: { ...f.owner.quota, maxLeaseTtlSeconds: 100 },
      }),
      expectedVersion: f.owner.version,
    };
    const save = (key: string) =>
      f.app.inject({
        method: "PUT",
        url: `/v1/admin/consumers/${f.consumerId}`,
        headers: f.headers(undefined, key),
        payload: update,
      });
    expect((await save("edit-owner")).statusCode).toBe(200);
    const restricted = await f.app.inject({
      url: "/v1/auth/me",
      headers: f.headers(await f.logto.token("restrictedOwner")),
    });
    expect(restricted.json()).toMatchObject({
      consumerId: f.consumerId,
      scopes: ["tickets:read"],
    });
    expect(await snapshot()).toEqual(before);
    expect([409, 412]).toContain((await save("stale-owner")).statusCode);
  });
  it("requires a mapped successor before changing the last usable administrator", async () => {
    const f = await fixture();
    const makeService = (human: string[]) =>
      createManagementService(f.db, f.tickets, Date.now, undefined, {
        human,
        service: [],
      });
    const service = makeService([f.humanAdminId]);
    const original = (await service.consumers()).find(
      (consumer) => consumer.id === f.humanAdminId,
    )!;
    const { id, version, updatedAtMs: _updated, ...admin } = original;
    const update = {
      ...admin,
      role: "viewer" as const,
      expectedVersion: version,
    };
    await expect(
      service.saveConsumer(update, id, "last-admin", id),
    ).rejects.toThrow();
    const successor = await service.saveConsumer(
      f.input({ role: "admin" }),
      id,
      "new-admin",
    );
    await expect(
      service.saveConsumer(
        { ...admin, status: "disabled", expectedVersion: version },
        id,
        "unmapped-admin",
        id,
      ),
    ).rejects.toThrow();
    const mapped = makeService([id, successor.id]);
    await mapped.saveConsumer(update, id, "mapped-successor", id);
    const headers = fixtureSessionHeaders(
      await f.logto.session(f.app, "administrator"),
    );
    const me = await f.app.inject({ url: "/v1/auth/me", headers });
    expect(me.json()).toMatchObject({
      consumerId: id,
      role: "viewer",
      scopes: roleScopes("viewer"),
    });
  });

  it("journals one create, replays without duplicate, enforces current role before replay and keeps a crash unknown", async () => {
    const f = await fixture(),
      payload = {
        name: "One machine",
        hostOs: "linux",
        architecture: "amd64",
        capacity: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1 },
      };
    const request = () =>
      f.app.inject({
        method: "POST",
        url: "/v1/machines",
        headers: f.headers(undefined, "single-create"),
        payload,
      });
    const first = await request(),
      again = await request();
    expect(first.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM machines WHERE name='One machine'",
        ))!.n,
      ),
    ).toBe(1);
    const receipts = await f.app.inject({
      url: "/v1/admin/commands",
      headers: f.headers(),
    });
    expect(
      receipts.json().find((r: { key: string }) => r.key === "single-create")
        .state,
    ).toBe("completed");
    await f.db.run("UPDATE consumers SET role='operator' WHERE id=?", [
      f.adminId,
    ]);
    expect((await request()).statusCode).toBe(403);
    const journal = new SQLiteAdminCommandStore(f.db);
    await journal.prepare(f.adminId, "crash-key", "POST /v1/machines", {
      name: "unknown",
    });
    await expect(
      journal.prepare(f.adminId, "crash-key", "POST /v1/machines", {
        name: "unknown",
      }),
    ).rejects.toThrow();
    expect(
      (await journal.receipts(f.adminId)).find((r) => r.key === "crash-key")!
        .state,
    ).toBe("unknown");
    await journal.review(
      f.adminId,
      {
        key: "crash-key",
        path: "POST /v1/machines",
        evidenceTargetId: first.json().id,
        reason: "Investigated original durable target; no capacity released",
      },
      "review",
    );
    expect(
      (await journal.receipts(f.adminId)).find((r) => r.key === "crash-key")!
        .state,
    ).toBe("unknown");
  });
  it("rejects management writes from a Logto browser session lacking CSRF", async () => {
    const f = await fixture();
    const { cookie: cookies } = fixtureSessionHeaders(
      await f.logto.session(f.app, "administrator"),
    );
    expect(
      (
        await f.app.inject({
          method: "POST",
          url: "/v1/admin/policies",
          headers: { cookie: cookies, "idempotency-key": "csrf-block" },
          payload: { name: "nope" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      await f.db.get("SELECT 1 FROM policies WHERE name='nope'"),
    ).toBeUndefined();
  });
  it("counts beyond the first page and has contract-backed OpenAPI paths", async () => {
    const f = await fixture();
    await f.db.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxQueuedTickets',200) WHERE id=?",
      [f.consumerId],
    );
    for (let i = 0; i < 105; i++) await f.acquire(f.consumerId, `many-${i}`);
    const response = await f.app.inject({
      url: "/v1/admin/overview",
      headers: f.headers(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().phases.queued).toBe(105);
    const doc = (await f.app.inject({ url: "/v1/openapi.json" })).json();
    expect(doc.paths["/v1/catalog"]).toBeDefined();
    expect(doc.paths["/v1/admin/consumers/{id}"]).toBeDefined();
  });
  it("keeps the cursor until the final authorized Ticket on a partial underlying page", async () => {
    const f = await fixture();
    const visibleImage = (await f.db.get<{ image_id: string }>(
      "SELECT image_id FROM image_versions WHERE id=?",
      [f.versionId],
    ))!.image_id;
    const excludedImage = randomUUID(),
      excludedVersion = randomUUID();
    await f.db.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO images(id,name,created_at_ms) VALUES(?,'Excluded image',?)",
        params: [excludedImage, Date.now()],
      },
      {
        kind: "run",
        sql: "INSERT INTO image_versions(id,image_id,version,status,manifest_json,created_at_ms,published_at_ms) SELECT ?,?,version,status,manifest_json,created_at_ms,published_at_ms FROM image_versions WHERE id=?",
        params: [excludedVersion, excludedImage, f.versionId],
      },
      {
        kind: "run",
        sql: "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms) SELECT ?,?,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms FROM image_artifacts WHERE image_version_id=? LIMIT 1",
        params: [randomUUID(), excludedVersion, f.versionId],
      },
      {
        kind: "run",
        sql: "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxQueuedTickets',20),authorization_json=json_set(authorization_json,'$.imageIds',json_array(?,?)) WHERE id=?",
        params: [visibleImage, excludedImage, f.consumerId],
      },
    ]);
    const viewer = await f.add("viewer", {
      ...f.owner.authorization,
      imageIds: [visibleImage],
    });
    const ordered = Array.from({ length: 8 }, () => randomUUID()).sort();
    const ids = ordered.flatMap((ticketId) => [randomUUID(), ticketId]);
    let index = 0;
    const tickets = createTicketService({
      storage: f.db,
      id: () => ids[index++]!,
    });
    for (let i = 0; i < ordered.length; i++) {
      const ticket = await tickets.acquire(f.consumerId, `page-${i}`, {
        image: { versionId: i === 1 ? excludedVersion : f.versionId },
        networkProfileId: f.networkId,
        resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
      });
      expect(ticket.ticketId).toBe(ordered[i]);
    }
    const excluded = await f.app.inject({
      url: "/v1/admin/tickets/" + ordered[1],
      headers: f.headers(viewer.token),
    });
    expect(excluded.statusCode).toBe(404);
    const first = await f.app.inject({
      url: "/v1/admin/tickets?limit=5",
      headers: f.headers(viewer.token),
    });
    expect(first.statusCode).toBe(200);
    const firstPage = first.json<{
      items: { id: string }[];
      nextCursor: string;
    }>();
    const visible = ordered.filter((_, i) => i !== 1);
    expect(firstPage.items.map((item) => item.id)).toEqual(visible.slice(0, 5));
    expect(firstPage.nextCursor).toBe(visible[4]);
    const last = await f.app.inject({
      url: `/v1/admin/tickets?limit=5&cursor=${firstPage.nextCursor}`,
      headers: f.headers(viewer.token),
    });
    expect(last.statusCode).toBe(200);
    const lastPage = last.json<{
      items: { id: string }[];
      nextCursor: string | null;
    }>();
    expect(lastPage.items.map((item) => item.id)).toEqual(visible.slice(5));
    expect(lastPage.nextCursor).toBeNull();
  });
  it("retries an old failed operation by ID even after more than 200 newer operations", async () => {
    const f = await fixture(),
      ticket = await f.acquire();
    await f.tickets.reserveNext();
    const original = (await f.db.get<{ id: string; version: bigint }>(
      "SELECT o.id,o.version FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind='allocation.provision'",
      [ticket.ticketId],
    ))!;
    await f.db.run("UPDATE operations SET state='failed' WHERE id=?", [
      original.id,
    ]);
    const newer = Date.now() + 1000;
    await f.db.batchTransaction(
      Array.from({ length: 201 }, (_, i) => ({
        kind: "run" as const,
        sql: "INSERT INTO operations(id,installation_id,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms) SELECT ?,installation_id,1,'provider.discover',?,?,'succeeded',?,'{}',?,?,? FROM installations",
        params: [
          randomUUID(),
          `new-${i}`,
          `new-${i}`,
          "a".repeat(64),
          newer + i,
          newer + i,
          newer + i,
        ],
      })),
    );
    const operator = await f.add("operator");
    expect(
      (
        await f.service.operations({
          consumerId: f.adminId,
          role: "admin",
          scopes: [
            "tickets:read",
            "tickets:write",
            "tickets:revoke",
            "images:read",
            "events:read",
          ],
        })
      ).some((o) => o.id === original.id),
    ).toBe(false);
    const list = await f.app.inject({
      url: "/v1/admin/operations",
      headers: f.headers(operator.token),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([expect.objectContaining({ id: original.id })]);
    const retry = (key: string) =>
      f.app.inject({
        method: "POST",
        url: `/v1/admin/operations/${original.id}/retry`,
        headers: f.headers(operator.token, key),
        payload: {
          expectedVersion: Number(original.version),
          reason: "Investigated the original operation outside the recent list",
        },
      });
    const response = await retry("old-operation");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: original.id,
      state: "unknown",
      version: Number(original.version) + 1,
    });
    expect((await retry("stale-operation")).statusCode).toBe(409);
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(1);
  });
  it("reviews an unknown command outside the recent 100 receipts without resolving its outcome", async () => {
    const f = await fixture(),
      journal = new SQLiteAdminCommandStore(f.db, () => Date.now() - 10000),
      path = "POST /v1/machines";
    await journal.prepare(f.adminId, "old-unknown", path, { name: "original" });
    await f.db.batchTransaction(
      Array.from({ length: 101 }, (_, i) => ({
        kind: "run" as const,
        sql: "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,created_at_ms,retain_until_ms) VALUES(?,?,?,?,?,?)",
        params: [
          f.adminId,
          `admin:${path}`,
          `new-command-${i}`,
          "a".repeat(64),
          Date.now() + i,
          Date.now() + 86400000,
        ],
      })),
    );
    expect(
      (await journal.receipts(f.adminId)).some((r) => r.key === "old-unknown"),
    ).toBe(false);
    const response = await f.app.inject({
      method: "POST",
      url: "/v1/admin/commands/review",
      headers: f.headers(),
      payload: {
        key: "old-unknown",
        path,
        evidenceTargetId: f.consumerId,
        reason:
          "Confirmed original target independently; do not manufacture success",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      key: "old-unknown",
      path,
      state: "unknown",
      status: null,
    });
    expect(response.json().reviewedAtMs).toEqual(expect.any(Number));
    await expect(
      journal.prepare(f.adminId, "old-unknown", path, { name: "original" }),
    ).rejects.toMatchObject({ code: "management_result_unknown" });
  });
  it("aggregates the same bounded scope as point authorization with a constant number of SQLite calls", async () => {
    const f = await fixture(),
      node = (await f.db.get<{ id: string }>("SELECT id FROM nodes LIMIT 1"))!
        .id;
    await f.db.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxQueuedTickets',200) WHERE id=?",
      [f.consumerId],
    );
    const viewer = await f.add("viewer", {
        ...f.owner.authorization,
        nodeIds: [node],
      }),
      denied = await f.add("viewer", {
        ...f.owner.authorization,
        imageIds: [],
      }),
      deniedNode = await f.add("viewer", {
        ...f.owner.authorization,
        nodeIds: [],
      }),
      actor = {
        consumerId: viewer.id,
        role: "viewer" as const,
        scopes: ["tickets:read", "images:read", "events:read"],
      };
    await f.acquire(); // An unplaced request with no explicit Node bound is hidden from a bounded observer.
    const visible = await f.tickets.acquire(f.consumerId, "bounded-visible", {
      image: { versionId: f.versionId },
      networkProfileId: f.networkId,
      allowedNodeIds: [node],
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
    });
    await f.tickets.reserveNext(); // The oldest request becomes visible through its actual allocated Node.
    const operation = (await f.db.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id IS NOT NULL LIMIT 1",
    ))!;
    await f.db.run("UPDATE operations SET state='unknown' WHERE id=?", [
      operation.id,
    ]);
    const at = Date.now();
    const cacheOperationId = randomUUID();
    await f.db.run(
      "INSERT INTO operations(id,node_id,image_artifact_id,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms) SELECT ?,?,id,1,'image-cache.prewarm','cache-count','cache-count','unknown',?,'{}',?,?,? FROM image_artifacts WHERE image_version_id=? LIMIT 1",
      [cacheOperationId, node, "a".repeat(64), at, at, at, f.versionId],
    );
    await f.db.run(
      "INSERT INTO operations(id,installation_id,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms) SELECT ?,installation_id,1,'provider.discover','private-count','private-count','unknown',?,'{}',?,?,? FROM installations",
      [randomUUID(), "a".repeat(64), at, at, at],
    );
    await f.db.run("UPDATE tickets SET cleanup_status='blocked' WHERE id=?", [
      visible.ticketId,
    ]);
    await expect(
      f.service.ticket(actor, visible.ticketId),
    ).resolves.toBeDefined();
    await expect(
      f.service.operationById(actor, cacheOperationId),
    ).resolves.toMatchObject({ id: cacheOperationId });
    await expect(f.service.operations(actor)).resolves.toContainEqual(
      expect.objectContaining({ id: cacheOperationId }),
    );
    for (const restricted of [denied, deniedNode]) {
      const scopedActor = { ...actor, consumerId: restricted.id };
      await expect(
        f.service.operationById(scopedActor, cacheOperationId),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        f.service.operations(scopedActor),
      ).resolves.not.toContainEqual(
        expect.objectContaining({ id: cacheOperationId }),
      );
    }
    const get = vi.spyOn(f.db, "get"),
      all = vi.spyOn(f.db, "all");
    const first = await f.service.overview(actor),
      queryCount = get.mock.calls.length + all.mock.calls.length;
    expect(first.phases).toEqual({ queued: 1, reserved: 1 });
    expect(first.cleanupBlocked).toBe(1);
    expect(first.unknownOperations).toBe(2);
    get.mockClear();
    all.mockClear();
    for (let i = 0; i < 105; i++)
      await f.tickets.acquire(f.consumerId, `bounded-${i}`, {
        image: { versionId: f.versionId },
        networkProfileId: f.networkId,
        allowedNodeIds: [node],
        resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
      });
    get.mockClear();
    all.mockClear();
    const large = await f.service.overview(actor);
    expect(large.phases).toEqual({ queued: 106, reserved: 1 });
    expect(get.mock.calls.length + all.mock.calls.length).toBe(queryCount);
    expect(
      all.mock.calls.some(([sql]) => sql.includes("SELECT t.id,t.phase")),
    ).toBe(false);
    expect(
      all.mock.calls.some(([sql]) =>
        /SELECT\s+(?:o\.\*|o\.id)\s+FROM operations/u.test(sql),
      ),
    ).toBe(false);
    const deniedOverview = await f.service.overview({
      ...actor,
      consumerId: denied.id,
    });
    expect(deniedOverview.phases).toEqual({});
    expect(deniedOverview.cleanupBlocked).toBe(0);
    expect(deniedOverview.unknownOperations).toBe(0);
    const full = await f.app.inject({
      url: "/v1/admin/overview",
      headers: f.headers(),
    });
    expect(full.statusCode).toBe(200);
    expect(full.json().unknownOperations).toBe(3);
  });
  it("rejects same-key changed body/If-Match and protects management denies until all Claims are released", async () => {
    const f = await fixture(),
      policy = {
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        ipv6: "disabled",
      };
    const revise = (match: string, body = policy) =>
      f.app.inject({
        method: "POST",
        url: `/v1/network-profiles/${f.networkId}/revisions`,
        headers: { ...f.headers(undefined, "one-revision"), "if-match": match },
        payload: { policy: body },
      });
    expect((await revise('"1"')).statusCode).toBe(201);
    expect((await revise('"2"')).statusCode).toBe(409);
    expect(
      (
        await revise('"1"', {
          ...policy,
          allowedIngressSourceCidrs: ["192.0.2.0/24"],
        })
      ).statusCode,
    ).toBe(409);
    const baseline = (await f.db.get<{
      current_network_deny_revision_id: string;
    }>("SELECT current_network_deny_revision_id FROM installations"))!
      .current_network_deny_revision_id;
    const rules = [{ cidr: "192.0.2.10/32", protocol: "any", ports: "any" }],
      update = await f.app.inject({
        method: "PUT",
        url: "/v1/admin/network-deny",
        headers: f.headers(undefined, "deny-baseline"),
        payload: {
          expectedRevisionId: baseline,
          rules,
          reason: "Inventory management endpoints",
        },
      });
    expect(update.statusCode).toBe(200);
    const stale = await f.app.inject({
      method: "PUT",
      url: "/v1/admin/network-deny",
      headers: f.headers(undefined, "deny-stale-revision"),
      payload: {
        expectedRevisionId: baseline,
        rules,
        reason: "Prior revision must be rejected",
      },
    });
    expect(stale.statusCode).toBe(412);
    expect(stale.json().error.code).toBe("version_conflict");
    // Restore the original verified network revision for the M0 fixture before reserving.
    await f.db.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.verifiedNetworkProfileRevisionIds',json_array((SELECT current_revision_id FROM network_profiles WHERE id=?)))",
      [f.networkId],
    );
    await f.acquire();
    await f.tickets.reserveNext();
    const before = Number(
      (await f.db.get<{ n: bigint }>(
        "SELECT count(*) AS n FROM capacity_claims WHERE state<>'released'",
      ))!.n,
    );
    expect(before).toBe(1);
    const current = update.json().platformNetworkDeny.revisionId,
      loosen = await f.app.inject({
        method: "PUT",
        url: "/v1/admin/network-deny",
        headers: f.headers(undefined, "unsafe-loosening"),
        payload: {
          expectedRevisionId: current,
          rules: [{ cidr: "192.0.2.20/32", protocol: "tcp", ports: [443] }],
          reason: "Must wait for actual cleanup",
        },
      });
    expect([409, 412]).toContain(loosen.statusCode);
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(before);
  });
  it("retries an authorized failed cleanup with CAS, keeps capacity until actual deletion and traces the retry event", async () => {
    const f = await fixture(),
      ticket = await f.acquire(),
      installation = (await f.db.get<{ installation_id: string }>(
        "SELECT installation_id FROM installations",
      ))!.installation_id,
      worker = createOperationWorker({
        storage: f.db,
        installationId: installation,
        execution: new PersistentSimulator(join(f.dir, "external")),
      });
    await f.tickets.reserveNext();
    await worker.reconcileBeforeScheduling();
    await f.tickets.cancel(ticket.ticketId, f.consumerId);
    const op = (await f.db.get<{ id: string; version: bigint }>(
      "SELECT o.id,o.version FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind='allocation.cleanup'",
      [ticket.ticketId],
    ))!;
    await f.db.run("UPDATE operations SET state='failed' WHERE id=?", [op.id]);
    const operator = await f.add("operator"),
      request = () =>
        f.app.inject({
          method: "POST",
          url: `/v1/admin/operations/${op.id}/retry`,
          headers: f.headers(operator.token, "retry-cleanup"),
          payload: {
            expectedVersion: Number(op.version),
            reason: "Investigated original cleanup failure",
          },
        });
    const first = await request();
    expect(first.statusCode).toBe(200);
    expect(first.json().state).toBe("unknown");
    expect((await request()).json()).toEqual(first.json());
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(1);
    const timeline = await f.app.inject({
      url: `/v1/admin/tickets/${ticket.ticketId}/timeline`,
      headers: f.headers(operator.token),
    });
    expect(timeline.body).toContain("operation.retry_requested");
    expect(timeline.body).not.toMatch(
      /intent_json|result_json|privateKey|access_secret/,
    );
    await worker.reconcileBeforeScheduling();
    expect(
      (await f.db.get<{ phase: string }>(
        "SELECT phase FROM tickets WHERE id=?",
        [ticket.ticketId],
      ))!.phase,
    ).toBe("released");
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) AS n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(0);
  });
});

// Use the built SDK and ordinary HTTP/SQLite boundary, not a mocked outcome.
async function acquireSdk(
  f: Awaited<ReturnType<typeof fixture>>,
  fetchOverride?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>,
) {
  const { HitchletClient: BuiltClient } = await import("@hitchlet/sdk");
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const r = await f.app.inject({
      method: (init?.method ?? "GET") as "GET" | "POST",
      url: url.pathname + url.search,
      headers: Object.fromEntries(new Headers(init?.headers)),
      ...(init?.body ? { payload: String(init.body) } : {}),
    });
    return new Response(r.body, {
      status: r.statusCode,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    sdk: new BuiltClient("https://controller.test", {
      auth: { kind: "bearer", token: f.token },
      fetch: fetchOverride ?? fetcher,
    }),
    fetcher,
  };
}
function ordinaryRequest(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    image: { versionId: f.versionId },
    networkProfileId: f.networkId,
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
  };
}

it("exposes a durable acquire-key rejection through the built SDK and keeps it rejected after configuration recovery", async () => {
  const f = await fixture();
  const { sdk } = await acquireSdk(f);
  const key = randomUUID();
  const request = {
    ...ordinaryRequest(f),
    resources: {
      cpuMillis: f.owner.quota.maxResources.cpuMillis + 1,
      memoryMiB: 512,
      scratchMiB: 1,
    },
  };
  const failure = await sdk.tickets
    .acquire(request, { idempotencyKey: key })
    .catch((e) => e);
  expect(failure).toMatchObject({
    operationOutcome: "rejected",
    statusCode: 422,
    code: "invalid_request",
    recovery: { idempotencyKey: key },
  });
  await f.db.run(
    "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxResources.cpuMillis',?) WHERE id=?",
    [request.resources.cpuMillis, f.consumerId],
  );
  await expect(
    sdk.tickets.acquire(request, { idempotencyKey: key }),
  ).rejects.toMatchObject({
    operationOutcome: "rejected",
    statusCode: 422,
    code: "invalid_request",
  });
  expect(
    await f.db.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [
      f.consumerId,
    ]),
  ).toEqual({ n: 0n });
  expect(
    await f.db.get(
      "SELECT ticket_id,response_status FROM idempotency_keys WHERE consumer_id=? AND idempotency_key=?",
      [f.consumerId, key],
    ),
  ).toEqual({ ticket_id: null, response_status: null });
});

it("reports the rejected lease duration on preview, acquire and replay without admitting the old key", async () => {
  const f = await fixture();
  const { sdk } = await acquireSdk(f);
  await f.db.run(
    "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxLeaseTtlSeconds',1800,'$.maxLifetimeSeconds',7200) WHERE id=?",
    [f.consumerId],
  );
  const key = randomUUID();
  const request = { ...ordinaryRequest(f), lease: { requestedSeconds: 5400 } };
  const problem = {
    code: "invalid_request",
    statusCode: 422,
    retryable: false,
    details: {
      field: "lease.requestedSeconds",
      reason: "above_maximum",
      requested: 5400,
      limit: 1800,
    },
  };
  const failure = await sdk.preview(request).catch((error: unknown) => error);
  expect(failure).toMatchObject({ ...problem, operationOutcome: null });
  if (!(failure instanceof Error) || !("details" in failure))
    throw new Error("Expected SDK error details");
  expect(sdk.parseAdmissionLimit(failure.details)).toEqual(problem.details);
  expect(sdk.parseAdmissionLimit({})).toBeUndefined();
  expect(
    await f.db.get(
      "SELECT count(*) n FROM idempotency_keys WHERE consumer_id=?",
      [f.consumerId],
    ),
  ).toEqual({ n: 0n });
  await expect(
    sdk.tickets.acquire(request, { idempotencyKey: key }),
  ).rejects.toMatchObject({ ...problem, operationOutcome: "rejected" });
  await f.db.run(
    "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxLeaseTtlSeconds',5400) WHERE id=?",
    [f.consumerId],
  );
  await expect(sdk.preview(request)).resolves.toMatchObject({
    availability: "available",
  });
  await expect(
    sdk.tickets.acquire(request, { idempotencyKey: key }),
  ).rejects.toMatchObject({ ...problem, operationOutcome: "rejected" });
  expect(
    await f.db.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [
      f.consumerId,
    ]),
  ).toEqual({ n: 0n });
  const newAttempt = await sdk.tickets.acquire(request, {
    idempotencyKey: randomUUID(),
  });
  expect(newAttempt.ticket.id).toBeTruthy();
  expect(
    await f.db.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [
      f.consumerId,
    ]),
  ).toEqual({ n: 1n });
});

it("returns the existing Ticket rather than rejection when the same acquire key already succeeded", async () => {
  const f = await fixture();
  const { sdk } = await acquireSdk(f);
  const key = randomUUID(),
    request = ordinaryRequest(f);
  const accepted = await sdk.tickets.acquire(request, {
    idempotencyKey: key,
  });
  await f.db.run(
    "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxResources.cpuMillis',100) WHERE id=?",
    [f.consumerId],
  );
  const second = await acquireSdk(f);
  expect(
    (await second.sdk.tickets.acquire(request, { idempotencyKey: key })).ticket
      .id,
  ).toBe(accepted.ticket.id);
  const changed = await acquireSdk(f);
  await expect(
    changed.sdk.tickets.acquire(
      { ...request, resources: { ...request.resources, cpuMillis: 501 } },
      { idempotencyKey: key },
    ),
  ).rejects.toMatchObject({
    operationOutcome: null,
    code: "idempotency_key_reused",
  });
  expect(
    await f.db.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [
      f.consumerId,
    ]),
  ).toEqual({ n: 1n });
});

it.each(["rejection", "creation"] as const)(
  "fences concurrent same-key acquire so %s wins without a contradictory outcome",
  async (winner) => {
    const f = await fixture();
    const { SQLiteTicketStore } = await import("@hitchlet/sqlite/tickets");
    const request = ordinaryRequest(f),
      key = randomUUID();
    const originalQuota = JSON.stringify(f.owner.quota);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      entered = new Promise<void>((r) => (started = r));
    const candidates = SQLiteTicketStore.prototype.schedulingCandidates;
    const run = f.db.run.bind(f.db);
    let rejectionReached = false;
    const spy =
      winner === "rejection"
        ? vi
            .spyOn(SQLiteTicketStore.prototype, "schedulingCandidates")
            .mockImplementationOnce(async function (query) {
              started();
              await gate;
              return candidates.call(this, query);
            })
        : vi.spyOn(f.db, "run").mockImplementation(async (sql, params) => {
            if (!rejectionReached && isAcquireRejectionWrite(sql)) {
              rejectionReached = true;
              started();
              await gate;
            }
            return run(sql, params);
          });
    try {
      if (winner === "creation")
        await f.db.run(
          "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxResources.cpuMillis',100) WHERE id=?",
          [f.consumerId],
        );
      const first = await acquireSdk(f);
      const pending = first.sdk.tickets
        .acquire(request, { idempotencyKey: key })
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
      await entered;
      await f.db.run("UPDATE consumers SET quota_json=? WHERE id=?", [
        winner === "rejection"
          ? JSON.stringify({
              ...f.owner.quota,
              maxResources: { ...f.owner.quota.maxResources, cpuMillis: 100 },
            })
          : originalQuota,
        f.consumerId,
      ]);
      const other = await acquireSdk(f);
      const second = await other.sdk.tickets
        .acquire(request, { idempotencyKey: key })
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
      await f.db.run("UPDATE consumers SET quota_json=? WHERE id=?", [
        originalQuota,
        f.consumerId,
      ]);
      release();
      const one = await pending;
      if (winner === "rejection") {
        expect(one).toMatchObject({ error: { operationOutcome: "rejected" } });
        expect(second).toMatchObject({
          error: { operationOutcome: "rejected" },
        });
      } else {
        expect(one).toHaveProperty("value");
        expect(second).toHaveProperty("value");
        expect((one as any).value.ticket.id).toBe(
          (second as any).value.ticket.id,
        );
      }
      expect(
        await f.db.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [
          f.consumerId,
        ]),
      ).toEqual({ n: winner === "rejection" ? 0n : 1n });
    } finally {
      release();
      spy.mockRestore();
    }
  },
);

it("keeps a lost acquire and failed original-key lookup unknown, then recovers the one original Ticket", async () => {
  const f = await fixture();
  const base = await acquireSdk(f);
  let mode = "lost";
  let saved: any;
  const { sdk } = await acquireSdk(f, async (input, init) => {
    if (mode === "offline") throw new TypeError("synthetic unreachable");
    const result = await base.fetcher(input, init);
    if (mode === "lost") throw new TypeError("synthetic lost reply");
    return result;
  });
  await expect(
    sdk.tickets.acquire(ordinaryRequest(f), {
      idempotencyKey: "lost-original",
      onPrepared: (c) => {
        saved = c;
      },
    }),
  ).rejects.toMatchObject({
    operationOutcome: null,
    code: "NETWORK_RESULT_UNKNOWN",
  });
  mode = "offline";
  await expect(
    sdk.tickets.acquire(saved.request, {
      idempotencyKey: saved.idempotencyKey,
    }),
  ).rejects.toMatchObject({
    operationOutcome: null,
    code: "NETWORK_RESULT_UNKNOWN",
  });
  mode = "online";
  const recovered = await sdk.tickets.acquire(saved.request, {
    idempotencyKey: saved.idempotencyKey,
  });
  expect(recovered).toHaveProperty("ticket.id");
  expect(
    await f.db.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [
      f.consumerId,
    ]),
  ).toEqual({ n: 1n });
});

/** Identifies the direct rejected-application receipt write. */
function isAcquireRejectionWrite(sql: string): boolean {
  return (
    sql.startsWith("INSERT INTO idempotency_keys") &&
    sql.includes("'tickets.acquire'")
  );
}

it("does not claim rejection if the original-key fence cannot be persisted", async () => {
  const f = await fixture();
  const run = f.db.run.bind(f.db);
  const fail = vi.spyOn(f.db, "run").mockImplementation(async (sql, params) => {
    if (isAcquireRejectionWrite(sql)) {
      throw new Error("synthetic unavailable ledger");
    }
    return run(sql, params);
  });
  try {
    await f.db.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxResources.cpuMillis',100) WHERE id=?",
      [f.consumerId],
    );
    const { sdk } = await acquireSdk(f);
    await expect(
      sdk.tickets.acquire(ordinaryRequest(f), {
        idempotencyKey: "unfenced-key",
      }),
    ).rejects.toMatchObject({ operationOutcome: null, statusCode: 500 });
    expect(
      await f.db.get(
        "SELECT ticket_id FROM idempotency_keys WHERE idempotency_key='unfenced-key'",
      ),
    ).toBeUndefined();
  } finally {
    fail.mockRestore();
  }
  await f.db.run("UPDATE consumers SET quota_json=? WHERE id=?", [
    JSON.stringify(f.owner.quota),
    f.consumerId,
  ]);
  const { sdk } = await acquireSdk(f);
  expect(
    (
      await sdk.tickets.acquire(ordinaryRequest(f), {
        idempotencyKey: "unfenced-key",
      })
    ).ticket.id,
  ).toEqual(expect.any(String));
});
