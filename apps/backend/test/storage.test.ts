import {
  beforeEnergy,
  beforePowerEvidence,
  beforeSmartPlugs,
} from "./ledger-before-energy.js";
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { hostEnrollmentSecretRef } from "@hitchlet/inventory";
import { SQLiteEnergyStore } from "@hitchlet/sqlite/maintenance";
import { PowerSettingsSchema } from "@hitchlet/contracts/admin";
import { SQLiteIdentityStore } from "@hitchlet/sqlite/identity";
import {
  openStorage,
  openStorageWithWorker,
  StorageError,
} from "@hitchlet/sqlite";
import type { Storage } from "@hitchlet/sqlite";

const dirs: string[] = [];
const opened: Storage[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-storage-"));
  dirs.push(dir);
  const storage = await openStorage(dir);
  opened.push(storage);
  return { dir, storage };
}
afterEach(async () => {
  await Promise.all(
    opened.splice(0).map((storage) => storage.close().catch(() => undefined)),
  );
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("SQLite storage worker", () => {
  it("applies the full schema, is idempotent on restart, and uses the fixed driver baseline", async () => {
    const { dir, storage } = await fixture();
    const tables = await storage.all<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    expect(tables).toHaveLength(66);
    expect(tables).toContainEqual({ name: "system_profile_samples" });
    expect(tables).toContainEqual({ name: "lease_profile_samples" });
    expect(tables).toContainEqual({ name: "lease_remote_services" });
    expect(tables).toContainEqual({ name: "lease_profile_events" });
    expect(tables).toContainEqual({ name: "lease_profile_retired_events" });
    expect(tables).toContainEqual({ name: "public_cloud_accounts" });
    expect(tables).not.toContainEqual({ name: "source_artifacts" });
    expect(
      await storage.get(
        "SELECT version FROM schema_migrations WHERE version = 2",
      ),
    ).toBeDefined();
    const version = await storage.get<{ version: string }>(
      "SELECT sqlite_version() AS version",
    );
    expect(version?.version).toMatch(/^3\.(5[1-9]|[6-9]\d)\.\d/);
    await storage.close();
    const restarted = await openStorage(dir);
    opened.push(restarted);
    expect(
      await restarted.get("SELECT count(*) AS count FROM schema_migrations"),
    ).toMatchObject({ count: 48n });
  });

  it("moves managed engine ownership out of transport metadata without altering a frozen revision", async () => {
    const { dir, storage } = await fixture();
    await storage.close();
    const raw = new Database(join(dir, "hitchlet.sqlite"));
    try {
      raw.exec(`
        BEGIN;
        DROP TRIGGER vm_allocation_requires_host_capacity;
        DROP VIEW pools_with_vm_ancestor;
        DROP TABLE engine_installations;
        ALTER TABLE installations DROP COLUMN controller_origin;
        ${beforeEnergy.join(";")};
        DELETE FROM schema_migrations WHERE version>=37;
        PRAGMA user_version=36;
        INSERT INTO host_enrollments(id,host_identity) VALUES ('device','physical-device');
        INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms)
          VALUES ('managed','docker','docker_engine','managed-native',1),
            ('attached','docker','docker_engine','attached-native',1);
        INSERT INTO provider_connections(id,backend_kind,runtime_identity_id)
          VALUES ('managed-link','docker','managed'),('attached-link','docker','attached');
        INSERT INTO provider_connection_revisions(
          id,connection_id,revision,endpoint_ref,provider_endpoint_id,config_json,
          verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms
        ) VALUES
          ('managed-revision','managed-link',1,'device://device','device',
            '{"transport":"device","ownership":"managed"}','managed',2,'{}',2),
          ('attached-revision','attached-link',1,'device://device','device',
            '{"transport":"device","ownership":"attached"}','attached',3,'{}',3);
        COMMIT;
      `);
    } finally {
      raw.close();
    }
    const upgraded = await openStorage(dir);
    opened.push(upgraded);
    expect(await upgraded.all("SELECT * FROM engine_installations")).toEqual([
      {
        runtime_identity_id: "managed",
        enrollment_id: "device",
        installed_at_ms: 2n,
      },
    ]);
    expect(
      await upgraded.get(
        "SELECT config_json FROM provider_connection_revisions WHERE id='managed-revision'",
      ),
    ).toEqual({ config_json: '{"transport":"device","ownership":"managed"}' });
  });

  it("retires unused v31 enrollment material and preserves device bindings and machine inventory", async () => {
    const { dir, storage } = await fixture();
    await storage.close();
    const raw = new Database(join(dir, "hitchlet.sqlite"));
    try {
      raw.exec(`
        DROP TRIGGER retiring_machine_cannot_admit; DROP TRIGGER retiring_machine_cannot_add_node; DROP TRIGGER active_native_runtime_unique; DROP INDEX nodes_runtime_membership; DROP TABLE host_retirements;
        ${beforeEnergy.join(";")};
        ALTER TABLE host_enrollments DROP COLUMN device_credential_hash;
        ALTER TABLE host_enrollments DROP COLUMN device_last_seen_at_ms;
        ALTER TABLE host_enrollments DROP COLUMN recovery_cpu_millis;
        ALTER TABLE host_enrollments DROP COLUMN recovery_memory_mib;
        ALTER TABLE host_enrollments ADD COLUMN error TEXT CHECK (error = 'ssh_unreachable');
        ALTER TABLE host_enrollments ADD COLUMN display_name TEXT;
        INSERT INTO machines(id,name,usage_mode,host_os,architecture,created_at_ms)
          VALUES ('registered-machine','Installed host','shared','linux','amd64',1);
        INSERT INTO host_enrollments(id,host_identity,attachment_json,machine_id,snapshot_json,error)
          VALUES ('previous-binding','installed-device','{"host":"127.0.0.1"}','registered-machine','{"name":"Installed host"}','ssh_unreachable'),
                 ('retry-binding','other-device','{"port":1}',NULL,NULL,'ssh_unreachable'),
                 ('unused-invitation',NULL,NULL,NULL,NULL,NULL);
        ALTER TABLE installations DROP COLUMN controller_origin;
        DELETE FROM schema_migrations WHERE version>=32;
        PRAGMA user_version=31;
      `);
    } finally {
      raw.close();
    }

    const secretDir = join(dir, "secrets");
    const unused =
      hostEnrollmentSecretRef("unused-invitation").slice(7) + ".secret";
    const active =
      hostEnrollmentSecretRef("previous-binding").slice(7) + ".secret";
    const pending =
      hostEnrollmentSecretRef("retry-binding").slice(7) + ".secret";
    await mkdir(secretDir);
    await writeFile(join(secretDir, unused), "retired material", {
      mode: 0o600,
    });
    await writeFile(join(secretDir, active), "enrolled material", {
      mode: 0o600,
    });
    await writeFile(join(secretDir, pending), "retry material", {
      mode: 0o600,
    });

    const upgraded = await openStorage(dir);
    opened.push(upgraded);
    await expect(readFile(join(secretDir, unused))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      await readFile(
        join(dir, "backups", "retired-host-enrollment-secrets", unused),
        "utf8",
      ),
    ).toBe("retired material");
    expect(await readFile(join(secretDir, active), "utf8")).toBe(
      "enrolled material",
    );
    expect(await readFile(join(secretDir, pending), "utf8")).toBe(
      "retry material",
    );
    expect(await upgraded.get("PRAGMA user_version")).toEqual({
      user_version: 50n,
    });
    expect(await upgraded.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(
      await upgraded.get(
        "SELECT name FROM pragma_table_info('host_enrollments') WHERE name IN ('error','display_name')",
      ),
    ).toBeUndefined();
    expect(
      await upgraded.all(
        "SELECT id,host_identity,attachment_json,machine_id,snapshot_json FROM host_enrollments ORDER BY id",
      ),
    ).toEqual([
      {
        id: "previous-binding",
        host_identity: "installed-device",
        attachment_json: '{"host":"127.0.0.1"}',
        machine_id: "registered-machine",
        snapshot_json: '{"name":"Installed host"}',
      },
      {
        id: "retry-binding",
        host_identity: "other-device",
        attachment_json: null,
        machine_id: null,
        snapshot_json: null,
      },
    ]);
  });

  it("preserves a v23 Lease's OOM evidence and sample cursor", async () => {
    const path = resolve("../../packages/sqlite/src/migrations");
    const [before, upgrade] = await Promise.all([
      readFile(join(path, "023-lease-monitoring.sql"), "utf8"),
      readFile(join(path, "024-profile-clock-and-events.sql"), "utf8"),
    ]);
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE leases (id TEXT PRIMARY KEY);
        CREATE TABLE tickets (id TEXT PRIMARY KEY);
        CREATE TABLE allocations (id TEXT PRIMARY KEY);
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT, applied_at_ms INTEGER);
        INSERT INTO leases VALUES ('lease');
        INSERT INTO tickets VALUES ('ticket');
        INSERT INTO allocations VALUES ('allocation');`);
      db.exec(before);
      db.exec(`INSERT INTO lease_profiles(
        lease_id,ticket_id,allocation_id,generation,container_id,connection_revision_id,
        runtime_identity_id,node_id,session_id,opened_at_ms,enabled,interval_seconds,retention_days,
        state,cursor_stream,cursor_sequence,last_sample_at_ms,oom_at_ms,oom_exit_code)
        VALUES ('lease','ticket','allocation',1,'container','connection','runtime','node','session',
        1000,1,5,7,'running','stream',1,2000,2500,137);
        INSERT INTO lease_profile_samples VALUES ('lease','stream',1,2000,'{"observedAtMs":2000}');`);
      db.exec(upgrade);
      expect(
        db
          .prepare(
            `SELECT session_id,runtime_at_ms,observed_at_ms,exit_code
        FROM lease_profile_events WHERE lease_id='lease'`,
          )
          .get(),
      ).toEqual({
        session_id: "session",
        runtime_at_ms: 2500,
        observed_at_ms: 2500,
        exit_code: 137,
      });
      expect(
        db
          .prepare(
            `SELECT cursor_stream,cursor_sequence,cursor_clock_offset_ms
        FROM lease_profiles WHERE lease_id='lease'`,
          )
          .get(),
      ).toEqual({
        cursor_stream: "stream",
        cursor_sequence: 1,
        cursor_clock_offset_ms: null,
      });
      expect(
        db.prepare("SELECT observed_at_ms FROM lease_profile_samples").get(),
      ).toEqual({ observed_at_ms: 2000 });
    } finally {
      db.close();
    }
  });

  it("enforces foreign keys, immutable rows, and active grant cleanup guards", async () => {
    const { storage } = await fixture();
    await expect(
      storage.run(
        "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES ('cred','missing','pref','hash','[]',1)",
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO storage_profiles(id,name,created_at_ms) VALUES ('p','P',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO storage_profile_revisions(id,profile_id,revision,kind,config_json,created_at_ms) VALUES ('r','p',1,'nfs','{}',1)",
      },
    ]);
    await expect(
      storage.run(
        "UPDATE storage_profile_revisions SET config_json='{}' WHERE id='r'",
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO consumers(id,name,kind,authorization_json,quota_json,created_at_ms) VALUES ('c','C','agent','{}','{}',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO images(id,name,created_at_ms) VALUES ('i','I',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO image_versions(id,image_id,version,manifest_json,created_at_ms) VALUES ('iv','i','1','{}',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO network_profiles(id,name,created_at_ms) VALUES ('np','NP',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO network_profile_revisions(id,profile_id,revision,policy_json,created_at_ms) VALUES ('nr','np',1,'{}',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,created_at_ms,queue_deadline_ms) VALUES ('t','c','iv','nr','{}',?, '{}',1,1,0,1,2)",
        params: ["a".repeat(64)],
      },
      {
        kind: "run",
        sql: "INSERT INTO ticket_storage_grants(id,ticket_id,storage_profile_revision_id,authorized_subpath,mount_path,mode,created_at_ms) VALUES ('g','t','r','/data','/data','read_write',1)",
      },
    ]);
    await expect(
      storage.run("DELETE FROM ticket_storage_grants WHERE id='g'"),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
  });

  it("rolls back partial batches and failed compare-and-swap updates", async () => {
    const { storage } = await fixture();
    await storage.run(
      "INSERT INTO images(id,name,created_at_ms) VALUES ('i','I',1)",
    );
    await expect(
      storage.batchTransaction([
        {
          kind: "run",
          sql: "INSERT INTO image_versions(id,image_id,version,manifest_json,created_at_ms) VALUES ('v','i','1','{}',1)",
        },
        {
          kind: "run",
          sql: "INSERT INTO image_versions(id,image_id,version,manifest_json,created_at_ms) VALUES ('v2','missing','1','{}',1)",
        },
      ]),
    ).rejects.toBeInstanceOf(StorageError);
    expect(
      await storage.get("SELECT id FROM image_versions WHERE id='v'"),
    ).toBeUndefined();
    await expect(
      storage.batchTransaction([
        {
          kind: "run",
          sql: "UPDATE images SET description='changed' WHERE id='i'",
        },
        {
          kind: "run",
          sql: "UPDATE images SET description='lost' WHERE id='i' AND rowid=99",
          expectChanges: 1,
        },
      ]),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
    expect(
      await storage.get("SELECT description FROM images WHERE id='i'"),
    ).toMatchObject({ description: "" });
  });

  it("rejects a second active controller and releases exclusivity on close", async () => {
    const { dir, storage } = await fixture();
    await expect(openStorage(dir)).rejects.toMatchObject({
      code: "STORAGE_OPEN_FAILED",
    });
    await storage.close();
    const second = await openStorage(dir);
    opened.push(second);
    // After the new owner closes, another worker can acquire the ledger.
    await Promise.all([second.close(), second.close()]);
    const third = await openStorage(dir);
    opened.push(third);
  }, 10000);

  it("preserves event cursors beyond JavaScript's safe integer range", async () => {
    const { storage } = await fixture();
    const value = "9007199254740993123";
    await storage.run(
      "INSERT INTO events(id,aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) VALUES (?, 'ticket','t',1,'test',1,'{}')",
      [BigInt(value)],
    );
    expect(
      await storage.get("SELECT id FROM events WHERE id=?", [BigInt(value)]),
    ).toMatchObject({ id: BigInt(value) });
  });

  it("rejects pending requests when the worker exits unexpectedly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hitchlet-worker-crash-"));
    dirs.push(dir);
    const storage = await openStorageWithWorker(
      dir,
      new URL("./fixtures/crash-worker.mjs", import.meta.url),
    );
    opened.push(storage);
    await expect(storage.get("SELECT 1")).rejects.toMatchObject({
      code: "STORAGE_WORKER_FAILED",
    });
    await expect(storage.get("SELECT 2")).rejects.toMatchObject({
      code: "STORAGE_WORKER_FAILED",
    });
  }, 5000);

  it("builds the same migration bytes from the single source file", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(
      resolve("../../packages/sqlite/src/migrations/001-initial.sql"),
    );
    const built = await readFile(
      resolve("../../packages/sqlite/dist/migrations/001-initial.sql"),
    );
    expect(built.equals(source)).toBe(true);
    const sourceUpgrade = await readFile(
      resolve(
        "../../packages/sqlite/src/migrations/002-session-credential-lineage.sql",
      ),
    );
    const builtUpgrade = await readFile(
      resolve(
        "../../packages/sqlite/dist/migrations/002-session-credential-lineage.sql",
      ),
    );
    expect(builtUpgrade.equals(sourceUpgrade)).toBe(true);
  });

  it("upgrades a v1 data directory in place without replacing its ledger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hitchlet-upgrade-v1-"));
    dirs.push(dir);
    const source = await import("node:fs/promises").then(({ readFile }) =>
      readFile(
        resolve("../../packages/sqlite/src/migrations/001-initial.sql"),
        "utf8",
      ),
    );
    const raw = new Database(join(dir, "hitchlet.sqlite"));
    raw.exec(source);
    raw
      .prepare(
        "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES('legacy-consumer','Legacy','human','consumer','{}','{}',1,1)",
      )
      .run();
    raw
      .prepare(
        "INSERT INTO gui_sessions(id,consumer_id,token_hash,csrf_token_hash,created_at_ms,expires_at_ms) VALUES('legacy-session','legacy-consumer',?,?,1,9999999999999)",
      )
      .run("a".repeat(64), "b".repeat(64));
    raw
      .prepare(
        "INSERT INTO events(id,aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        9007199254740993n,
        "ticket",
        "legacy-ticket",
        1,
        "legacy.event",
        "legacy-consumer",
        1,
        "{}",
      );
    raw.close();
    const storage = await openStorage(dir);
    opened.push(storage);
    expect(
      await storage.get("SELECT count(*) AS count FROM schema_migrations"),
    ).toMatchObject({ count: 48n });
    expect(
      await storage.get<{ user_version: bigint }>("PRAGMA user_version"),
    ).toMatchObject({ user_version: 50n });
    expect(
      await storage.get(
        "SELECT name FROM pragma_table_info('gui_sessions') WHERE name='source_credential_id'",
      ),
    ).toBeDefined();
    expect(
      await storage.get<{ name: string }>(
        "SELECT name FROM consumers WHERE id='legacy-consumer'",
      ),
    ).toMatchObject({ name: "Legacy" });
    expect(
      await storage.get<{ id: bigint }>(
        "SELECT id FROM events WHERE id=9007199254740993",
      ),
    ).toMatchObject({ id: 9007199254740993n });
    expect(
      await storage.get<{ source_credential_id: string | null }>(
        "SELECT source_credential_id FROM gui_sessions WHERE id='legacy-session'",
      ),
    ).toMatchObject({ source_credential_id: null });
    expect(
      await new SQLiteIdentityStore(storage).session("a".repeat(64)),
    ).toBeUndefined();
    await expect(
      storage.run(
        "INSERT INTO gui_sessions(id,consumer_id,token_hash,csrf_token_hash,created_at_ms,expires_at_ms,source_credential_id) VALUES('bad-session','legacy-consumer',?,?,1,9999999999999,'missing-credential')",
        ["c".repeat(64), "d".repeat(64)],
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
  });
  it("upgrades v2 to the same evidence-protection schema as a new ledger", async () => {
    const { readFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "hitchlet-upgrade-v2-"));
    dirs.push(dir);
    const raw = new Database(join(dir, "hitchlet.sqlite"));
    raw.exec(
      await readFile(
        resolve("../../packages/sqlite/src/migrations/001-initial.sql"),
        "utf8",
      ),
    );
    raw.exec(
      await readFile(
        resolve(
          "../../packages/sqlite/src/migrations/002-session-credential-lineage.sql",
        ),
        "utf8",
      ),
    );
    raw
      .prepare(
        "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) VALUES('installation','legacy',1,'legacy.event',1,'{}')",
      )
      .run();
    raw.close();
    const upgraded = await openStorage(dir);
    opened.push(upgraded);
    const { storage: fresh } = await fixture();
    const schema =
      "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name";
    expect(await upgraded.all(schema)).toEqual(await fresh.all(schema));
    expect(
      await upgraded.get(
        "SELECT count(*) n FROM events WHERE aggregate_id='legacy'",
      ),
    ).toEqual({ n: 1n });
    expect(await upgraded.get("PRAGMA user_version")).toEqual({
      user_version: 50n,
    });
    expect(
      (
        await readFile(
          resolve(
            "../../packages/sqlite/dist/migrations/003-validation-evidence.sql",
          ),
        )
      ).equals(
        await readFile(
          resolve(
            "../../packages/sqlite/src/migrations/003-validation-evidence.sql",
          ),
        ),
      ),
    ).toBe(true);
  });
});

it("migrates previews without inventing power receipts and isolates only unresolved native responsibility", async () => {
  const { dir, storage } = await fixture();
  await storage.close();
  const raw = new Database(join(dir, "hitchlet.sqlite"));
  try {
    raw.exec(beforeEnergy.join(";"));
    for (const id of [
      "preview",
      "native",
      "custom",
      "independent",
      "timer",
      "issued",
    ]) {
      raw
        .prepare(
          "INSERT INTO machines(id,name,usage_mode,host_os,architecture,created_at_ms,capabilities_json,management_json) VALUES(?,?,'dedicated','linux','amd64',1,?,?)",
        )
        .run(
          id,
          id,
          JSON.stringify({ power: { wol: true }, engine: true }),
          JSON.stringify({ smartPlugBinding: { id }, labels: ["preserved"] }),
        );
      raw
        .prepare(
          "INSERT INTO policies(id,name,kind,config_json,created_at_ms,updated_at_ms) VALUES(?,?,'machine',?,1,1)",
        )
        .run(
          "power:" + id,
          id === "custom" ? "Custom policy" : "Power policy " + id,
          JSON.stringify({ dryRun: true }),
        );
    }
    raw.exec(
      "UPDATE machines SET policy_id='power:independent' WHERE id='independent'",
    );
    const op = raw.prepare(
      "INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,1,1,?,'step',?,?,?,'{}',?,1,1,1)",
    );
    for (const id of ["timer", "issued"])
      op.run(
        id,
        id,
        "power.execution",
        id,
        "running",
        "d".repeat(64),
        JSON.stringify({
          phase: "idle",
          acceptedAtMs: null,
          acceptedReceiptId: null,
          token: id === "timer" ? null : "issued-token",
        }),
      );
    op.run(
      "test",
      "preview",
      "power.dry-run",
      "test",
      "running",
      "a".repeat(64),
      "{}",
    );
    op.run(
      "evidence",
      "native",
      "power.execution",
      "evidence",
      "cancelled",
      "b".repeat(64),
      '{"phase":"manual","receipt":"original"}',
    );
  } finally {
    raw.close();
  }
  const db = await openStorage(dir);
  opened.push(db);
  expect(
    await db.get("SELECT state,result_json FROM operations WHERE id='test'"),
  ).toEqual({ state: "cancelled", result_json: "{}" });
  expect(
    await db.get(
      "SELECT power_review_id,energy_settings_json,management_json FROM machines WHERE id='native'",
    ),
  ).toMatchObject({
    power_review_id: "evidence",
    energy_settings_json: "{}",
    management_json: expect.stringContaining("smartPlugBinding"),
  });
  expect(
    await db.get("SELECT result_json FROM operations WHERE id='evidence'"),
  ).toEqual({ result_json: '{"phase":"manual","receipt":"original"}' });
  expect(
    await db.get(
      "SELECT capabilities_json,management_json,power_review_id FROM machines WHERE id='preview'",
    ),
  ).toEqual({
    capabilities_json: '{"engine":true}',
    management_json: '{"labels":["preserved"]}',
    power_review_id: null,
  });
  expect(
    (await db.all("SELECT id FROM policies ORDER BY id")).map((row) => row.id),
  ).toEqual([
    "power:custom",
    "power:independent",
    "power:issued",
    "power:native",
  ]);
  const store = new SQLiteEnergyStore(db);
  await store.save(
    await store.read("timer", Date.now()),
    PowerSettingsSchema.parse({ preference: "standby" }),
  );
  expect(await db.get("SELECT state FROM operations WHERE id='timer'")).toEqual(
    { state: "cancelled" },
  );
  expect(
    await db.get(
      "SELECT power_review_id,management_json FROM machines WHERE id='timer'",
    ),
  ).toEqual({
    power_review_id: null,
    management_json: '{"labels":["preserved"]}',
  });
  expect(
    await db.get("SELECT power_review_id FROM machines WHERE id='issued'"),
  ).toEqual({ power_review_id: "issued" });
  expect(await db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("invalidates only pre-cut device reports when upgrading a v40 ledger", async () => {
  const { dir, storage } = await fixture();
  await storage.close();
  const raw = new Database(join(dir, "hitchlet.sqlite"));
  const now = Date.now();
  try {
    raw.exec(beforePowerEvidence.join(";"));
    for (const [id, boot] of [
      ["relay-off", "original"],
      ["cycle", "original"],
      ["recovered", "new"],
    ] as const) {
      raw
        .prepare(
          "INSERT INTO machines(id,name,usage_mode,host_os,architecture,created_at_ms,power_lifecycle,observed_power) VALUES(?,?,'dedicated','linux','amd64',1,?,?)",
        )
        .run(
          id,
          id,
          id === "relay-off" ? "off_confirmed" : "unknown",
          id === "relay-off" ? "off" : "unknown",
        );
      raw
        .prepare(
          "INSERT INTO host_enrollments(id,host_identity,machine_id,device_credential_hash,device_last_seen_at_ms,device_boot_id) VALUES(?,?,?,?,?,?)",
        )
        .run(id, id, id, id, now, boot);
      if (id !== "relay-off")
        raw
          .prepare(
            "INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,1,1,'environment.power','forceRestart',?,'succeeded',?,?,?,1,1,2)",
          )
          .run(
            id,
            id,
            id,
            "b".repeat(64),
            JSON.stringify({ boot: "original" }),
            JSON.stringify({ stage: "unknown" }),
          );
    }
  } finally {
    raw.close();
  }
  const db = await openStorage(dir);
  opened.push(db);
  const energy = new SQLiteEnergyStore(db);
  for (const id of ["relay-off", "cycle", "recovered"]) {
    expect((await energy.read(id, Date.now())).online).toBe(id === "recovered");
    expect(
      (
        await db.get(
          "SELECT device_last_seen_at_ms FROM host_enrollments WHERE id=?",
          [id],
        )
      )?.device_last_seen_at_ms,
    ).toBe(BigInt(now));
  }
});

it("migrates AC declarations without inferring power-off from the v43 default", async () => {
  const { dir, storage } = await fixture();
  await storage.close();
  const raw = new Database(join(dir, "hitchlet.sqlite"));
  try {
    raw.exec(
      "ALTER TABLE lease_profiles DROP COLUMN events_read_through_ms; DROP TABLE lease_remote_services; DELETE FROM schema_migrations WHERE version>=44; PRAGMA user_version=43",
    );
    const add = raw.prepare(
      "INSERT INTO machines(id,name,usage_mode,host_os,architecture,created_at_ms,energy_settings_json) VALUES(?,'office','dedicated','linux','amd64',1,?)",
    );
    for (const acAutoStart of [true, false, undefined]) {
      add.run(
        String(acAutoStart),
        JSON.stringify({
          acAutoStart,
          preference: "standby",
          wol: { mode: "auto" },
        }),
      );
    }
  } finally {
    raw.close();
  }
  const db = await openStorage(dir);
  opened.push(db);
  const store = new SQLiteEnergyStore(db);
  for (const value of [true, false, undefined]) {
    const s = await store.read(String(value), 10);
    expect(s.settings).toMatchObject({
      acRecoveryFallback: value ? "always" : null,
      preference: "standby",
      wol: { mode: "auto" },
    });
    expect(s.reportedAcRecovery).toBeNull();
  }
});

it("migrates v41 outlet ownership with a pending restore without rewriting intent, history or idle policy", async () => {
  const { dir, storage } = await fixture();
  await storage.close();
  const raw = new Database(join(dir, "hitchlet.sqlite"));
  const machine = "00000000-0000-4000-8000-000000000010";
  const operation = "00000000-0000-4000-8000-000000000011";
  const binding = {
    plug: {
      model: "cuco.plug.v3",
      deviceId: "9136",
      address: "192.0.2.3",
      acAutoStart: true,
    },
    secretRef: "secret:" + "a".repeat(32),
    energySaving: true,
    idleMinutes: 27,
  };
  const intent = JSON.stringify({
    action: "forceRestart",
    origin: "manual",
    binding,
  });
  try {
    raw.exec(beforeSmartPlugs.join(";"));
    raw
      .prepare(
        "INSERT INTO machines(id,name,usage_mode,host_os,architecture,created_at_ms,energy_settings_json) VALUES(?,'office','dedicated','linux','amd64',1,?)",
      )
      .run(machine, JSON.stringify(binding));
    raw
      .prepare(
        "INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,1,1,'environment.power','forceRestart',?,'unknown',?,?,?,1,1,2)",
      )
      .run(
        operation,
        machine,
        operation,
        "a".repeat(64),
        intent,
        JSON.stringify({ stage: "cut" }),
      );
    raw
      .prepare(
        "INSERT INTO power_samples(machine_id,device_id,at_ms,watts) VALUES(?,'9136',5,50)",
      )
      .run(machine);
  } finally {
    raw.close();
  }
  const db = await openStorage(dir);
  opened.push(db);
  const store = new SQLiteEnergyStore(db);
  const s = await store.read(machine, 10);
  expect(s.settings).toMatchObject({
    acRecoveryFallback: "always",
    energySaving: true,
    idleMinutes: 27,
  });
  expect(s.settings).not.toHaveProperty("plug");
  expect(s.plug).toMatchObject({
    provider: "xiaomi",
    model: null,
    metered: null,
    deviceId: "9136",
    secretRef: binding.secretRef,
    pendingOperationId: operation,
  });
  expect(await store.operation(operation, 10)).toMatchObject({
    stage: "cut",
    plugBindingId: s.binding?.id,
    plugDid: "9136",
  });
  expect(
    await db.get("SELECT intent_json FROM operations WHERE id=?", [operation]),
  ).toEqual({ intent_json: intent });
  expect((await store.plugs.list(machine)).canChange).toBe(false);
  expect(await store.samples(machine, 0)).toEqual([]);
  expect(await db.get("SELECT watts FROM power_samples")).toEqual({
    watts: 50,
  });
  expect(await db.all("PRAGMA foreign_key_check")).toEqual([]);
});
