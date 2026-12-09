import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import type { DirectDockerEvidence } from "@hitchlet/contracts/admin";
import type { Storage } from "@hitchlet/sqlite";
import type { Statement } from "@hitchlet/sqlite/protocol";

it("keeps a single activated SSH revision when two successful probes race recovery", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE provider_connections(id TEXT,current_revision_id TEXT,runtime_identity_id TEXT,version INTEGER,updated_at_ms INTEGER);
      CREATE TABLE provider_connection_revisions(id TEXT,connection_id TEXT,revision INTEGER,endpoint_ref TEXT,provider_endpoint_id TEXT,secret_version_ref TEXT,config_json TEXT,verified_runtime_identity_id TEXT,verified_at_ms INTEGER,evidence_json TEXT,created_at_ms INTEGER);
      CREATE TABLE runtime_identities(id TEXT,native_id TEXT);
      CREATE TABLE system_maintenance(singleton INTEGER,recovery_json TEXT);
      INSERT INTO provider_connections VALUES('connection','original','runtime',1,1);
      INSERT INTO provider_connection_revisions VALUES('original','connection',1,'ssh://fixture','enrollment','secret:initial','{"transport":"ssh"}','runtime',1,'{}',1);
      INSERT INTO runtime_identities VALUES('runtime','engine');
      INSERT INTO system_maintenance VALUES(1,'{"stage":"controls_required"}');
    `);
    const storage = {
      async get(sql: string, params: unknown[] = []): Promise<unknown> {
        return db.prepare(sql).get(...params);
      },
      async batchTransaction(statements: Statement[]): Promise<void> {
        db.transaction((): void => {
          for (const statement of statements) {
            const result: Database.RunResult = db
              .prepare(statement.sql)
              .run(...(statement.params ?? []));
            if (
              statement.expectChanges !== undefined &&
              result.changes !== statement.expectChanges
            ) {
              throw new Error("Revision compare-and-swap failed");
            }
          }
        })();
      },
    } as unknown as Storage;
    const store = new SQLiteProviderConnectionStore(storage);
    const evidence: DirectDockerEvidence = {
      transport: "ssh",
      engineId: "engine",
      dockerVersion: "29.1.3",
      apiVersion: "1.52",
      minimumApiVersion: "1.44",
      os: "linux",
      architecture: "amd64",
      cpuCount: 4,
      memoryBytes: 4 * 1024 ** 3,
      containerCount: 0,
      unmanagedContainerCount: 0,
    };
    const [first, late] = await Promise.allSettled([
      store.activateDockerSshRevision("original", "secret:first", evidence),
      store.activateDockerSshRevision("original", "secret:late", evidence),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(late.status).toBe("rejected");
    expect(
      db
        .prepare("SELECT count(*) AS n FROM provider_connection_revisions")
        .get(),
    ).toMatchObject({ n: 2 });
    expect(
      db
        .prepare(
          `SELECT r.secret_version_ref FROM provider_connections c
      JOIN provider_connection_revisions r ON r.id=c.current_revision_id`,
        )
        .get(),
    ).toMatchObject({ secret_version_ref: "secret:first" });
  } finally {
    db.close();
  }
});
