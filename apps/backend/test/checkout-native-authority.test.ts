import Database from "better-sqlite3";
import { randomUUID as uuid } from "node:crypto";
import { expect, it } from "vitest";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteCheckoutProviderVerificationStore } from "@hitchlet/sqlite/inventory";
import type { CheckoutProviderVerificationChallenge } from "@hitchlet/contracts/internal";
import { CheckoutNativeAuthority } from "../src/workflows/manage-storage/checkout-native-authority.js";
import type { CheckoutReclaimCoordinator } from "../src/workflows/manage-storage/checkout-reclaim.js";

it("uses exact published Hyper-V native template candidates without a Docker cache row, retaining ready-cache requirement for Docker and Tart", async () => {
  const db = new Database(":memory:");
  db.defaultSafeIntegers(true);
  try {
    db.exec(`CREATE TABLE installations(singleton INTEGER,installation_id TEXT,controller_epoch INTEGER);
      CREATE TABLE nodes(id TEXT,machine_id TEXT,version INTEGER,runtime_identity_id TEXT,provider_connection_id TEXT,backend_kind TEXT,config_json TEXT,capabilities_json TEXT,admission TEXT,pool_id TEXT);
      CREATE TABLE runtime_identities(id TEXT,native_id TEXT,backend_kind TEXT,engine_storage_json TEXT);
      CREATE TABLE provider_connections(id TEXT,current_revision_id TEXT,runtime_identity_id TEXT,backend_kind TEXT,enabled INTEGER);
      CREATE TABLE provider_connection_revisions(id TEXT,connection_id TEXT,verified_runtime_identity_id TEXT,evidence_json TEXT);
      CREATE TABLE image_artifacts(id TEXT,image_version_id TEXT,backend_kind TEXT,artifact_ref TEXT,content_digest TEXT,guest_os TEXT,architecture TEXT,minimum_cpu_millis INTEGER,minimum_memory_mib INTEGER,minimum_scratch_mib INTEGER,access_recipe_json TEXT,requirements_json TEXT);
      CREATE TABLE image_versions(id TEXT,image_id TEXT,status TEXT);
      CREATE TABLE images(id TEXT,status TEXT);
      CREATE TABLE image_caches(image_artifact_id TEXT,node_id TEXT,observed_state TEXT,desired_state TEXT,digest_verified_at_ms INTEGER);
      CREATE TABLE network_profiles(current_revision_id TEXT,status TEXT);
      CREATE TABLE network_profile_revisions(id TEXT,policy_json TEXT);
      CREATE TABLE capacity_pools(id TEXT,total_cpu_millis INTEGER,system_cpu_millis INTEGER,total_memory_mib INTEGER,system_memory_mib INTEGER,total_scratch_mib INTEGER,system_scratch_mib INTEGER);
      CREATE TABLE capacity_claims(pool_id TEXT,cpu_millis INTEGER,memory_mib INTEGER,scratch_mib INTEGER,state TEXT);`);
    const installationId = uuid(),
      net = uuid();
    db.prepare("INSERT INTO installations VALUES(1,?,1)").run(installationId);
    db.prepare("INSERT INTO network_profiles VALUES(?,'active')").run(net);
    db.prepare("INSERT INTO network_profile_revisions VALUES(?,'{}')").run(net);
    const storage = {
      async get(sql: string, params: readonly unknown[] = []) {
        return db.prepare(sql).get(...params);
      },
      async all(sql: string, params: readonly unknown[] = []) {
        return db.prepare(sql).all(...params);
      },
    } as unknown as Storage;
    const store = new SQLiteCheckoutProviderVerificationStore(storage);
    const authority = new CheckoutNativeAuthority(
      storage,
      {} as CheckoutReclaimCoordinator,
    );
    const cases = [
      ["hyperv", "E:\\native"],
      ["docker", "/docker"],
      ["tart", "/tart"],
    ] as const;
    const fixture = new Map<
      string,
      {
        nodeId: string;
        artifactId: string;
        challenge: CheckoutProviderVerificationChallenge;
      }
    >();
    for (const [kind, path] of cases) {
      const node = uuid(),
        machine = uuid(),
        runtime = uuid(),
        native = uuid(),
        conn = uuid(),
        revision = uuid(),
        pool = uuid(),
        artifactId = uuid(),
        version = uuid(),
        image = uuid();
      db.prepare(
        "INSERT INTO nodes VALUES(?,?,1,?,?,?,'{\"runtimeProfile\":{}}','{}','enabled',?)",
      ).run(node, machine, runtime, conn, kind, pool);
      db.prepare("INSERT INTO runtime_identities VALUES(?,?,?,?)").run(
        runtime,
        native,
        kind,
        JSON.stringify({
          kind: "local",
          path,
          revisionId: uuid(),
          backingId: "a".repeat(64),
        }),
      );
      db.prepare("INSERT INTO provider_connections VALUES(?,?,?,?,1)").run(
        conn,
        revision,
        runtime,
        kind,
      );
      db.prepare(
        "INSERT INTO provider_connection_revisions VALUES(?,?,?,'{}')",
      ).run(revision, conn, runtime);
      db.prepare(
        "INSERT INTO capacity_pools VALUES(?,4000,0,4096,0,1024,0)",
      ).run(pool);
      db.prepare("INSERT INTO images VALUES(?,'active')").run(image);
      db.prepare("INSERT INTO image_versions VALUES(?,?,'published')").run(
        version,
        image,
      );
      db.prepare(
        "INSERT INTO image_artifacts VALUES(?,?,?,?,?,'linux','amd64',1000,512,64,'{}','{}')",
      ).run(
        artifactId,
        version,
        kind,
        "native-" + kind,
        "sha256:" + "b".repeat(64),
      );
      const target = (await store.target(node))!;
      const challenge = {
        verificationId: uuid(),
        registrationId: uuid(),
        installationId,
        controllerEpoch: 1,
        nodeId: node,
        machineId: machine,
        runtimeIdentityId: runtime,
        nativeRuntimeId: native,
        connectionRevisionId: revision,
        backendKind: kind,
      };
      expect(target).toBeDefined();
      fixture.set(kind, { nodeId: node, artifactId, challenge });
    }
    // A published candidate without any native live proof is not a registration;
    // the Hyper-V provider independently proves it in the native qualification protocol.
    const hyperv = fixture.get("hyperv")!;
    const scope = await authority.qualification(
      (await store.target(hyperv.nodeId))!,
      hyperv.challenge,
    );
    expect(scope?.artifacts.map((a) => a.id)).toEqual([hyperv.artifactId]);
    expect(db.prepare("SELECT count(*) n FROM image_caches").get()).toEqual({
      n: 0n,
    });
    expect(
      await authority.qualification((await store.target(hyperv.nodeId))!, {
        ...hyperv.challenge,
        connectionRevisionId: uuid(),
      }),
    ).toBeUndefined();
    for (const kind of ["docker", "tart"]) {
      const f = fixture.get(kind)!;
      const target = (await store.target(f.nodeId))!;
      expect(
        await authority.qualification(target, f.challenge),
      ).toBeUndefined();
      db.prepare(
        "INSERT INTO image_caches VALUES(?,?,'ready','present',1)",
      ).run(f.artifactId, f.nodeId);
      expect(
        (await authority.qualification(target, f.challenge))?.artifacts.map(
          (a) => a.id,
        ),
      ).toEqual([f.artifactId]);
    }
    const draft = uuid(),
      draftImage = uuid(),
      draftArtifact = uuid();
    db.prepare("INSERT INTO images VALUES(?,'active')").run(draftImage);
    db.prepare("INSERT INTO image_versions VALUES(?,?,'draft')").run(
      draft,
      draftImage,
    );
    db.prepare(
      "INSERT INTO image_artifacts VALUES(?,?,'hyperv','draft','sha256:x','linux','amd64',1000,512,64,'{}','{}')",
    ).run(draftArtifact, draft);
    expect(
      (
        await authority.qualification(
          (await store.target(hyperv.nodeId))!,
          hyperv.challenge,
        )
      )?.artifacts.map((a) => a.id),
    ).toEqual([hyperv.artifactId]);
  } finally {
    db.close();
  }
});
