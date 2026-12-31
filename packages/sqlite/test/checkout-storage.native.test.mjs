import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile, unlink, lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID as uuid } from "node:crypto";
import { SQLiteCheckoutStorage } from "../dist/checkout-storage.js";
import {
  prepareDockerSystemLineage,
  verifyDockerSystemLineage,
} from "../dist/checkout-system-lineage.js";
const digest = (x) => "sha256:" + x.repeat(64);
function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  db.exec(
    readFileSync(
      new URL("../src/checkout-storage.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL("../src/checkout-storage-archive.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL("../src/checkout-system-lineage.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL(
        "../src/checkout-storage-vm-archive-lineage.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL("../src/checkout-storage-registry-reclaim.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL(
        "../src/checkout-storage-registry-delete-intents.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL("../src/checkout-storage-local-eviction.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    "CREATE TABLE installations(singleton INTEGER PRIMARY KEY,controller_epoch INTEGER NOT NULL); INSERT INTO installations VALUES(1,1)",
  );
  db.exec(
    "CREATE TABLE image_artifacts(id TEXT PRIMARY KEY,artifact_ref TEXT NOT NULL,content_digest TEXT NOT NULL)",
  );
  const driver = {
    async get(q, v = []) {
      return db.prepare(q).get(...v);
    },
    async all(q, v = []) {
      return db.prepare(q).all(...v);
    },
    async run(q, v = []) {
      const r = db.prepare(q).run(...v);
      return {
        changes: BigInt(r.changes),
        lastInsertRowid: BigInt(r.lastInsertRowid),
      };
    },
    async batchTransaction(ss) {
      return db
        .transaction((list) =>
          list.map((s) => {
            const p = db.prepare(s.sql),
              v = s.params ?? [];
            if (s.kind === "get") return p.get(...v);
            if (s.kind === "all") return p.all(...v);
            const r = p.run(...v);
            if (s.expectChanges !== undefined && r.changes !== s.expectChanges)
              throw new Error("cas");
            return r;
          }),
        )
        .immediate(ss);
    },
  };
  return { db, driver, storage: new SQLiteCheckoutStorage(driver) };
}
test("complete multi-disk retention, owner scope, original proof, local continuation, archive and release", async () => {
  const { db, driver, storage } = fixture();
  try {
    const owner = uuid(),
      foreign = uuid(),
      ticket = uuid(),
      lease = uuid(),
      alloc = uuid(),
      op = uuid(),
      pin = uuid();
    const initial = storage.prepareNew(owner, pin, {
      imageVersionId: uuid(),
      platform: { kind: "vm", os: "windows", architecture: "amd64" },
      digests: [digest("a")],
      workspaceSeeds: [
        { name: "code", digests: [digest("b")] },
        { name: "assets", digests: [digest("c")] },
      ],
    });
    await driver.batchTransaction(initial.statements);
    assert.equal((await storage.usage(owner)).retainedBytes, 0);
    await storage.setLimit(owner, 10000);
    const fence = {
      operationId: op,
      ticketId: ticket,
      leaseId: lease,
      allocationId: alloc,
      generation: 1,
      controlVersion: 2,
    };
    await assert.rejects(
      () =>
        storage.prepareSave(
          owner,
          initial.disks,
          { mode: "versions", system: false, workspaceSlotIds: [uuid()] },
          fence,
          false,
          1000,
        ),
      /retention_slot_not_in_checkout/,
    );
    const prepared = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      false,
      1000,
    );
    assert.equal(prepared.plan.targets.length, 3);
    await driver.batchTransaction(prepared.statements);
    assert.deepEqual(
      (
        await storage.prepareSave(
          owner,
          initial.disks,
          { mode: "checkout" },
          fence,
          false,
          1000,
        )
      ).plan,
      prepared.plan,
    );
    assert.equal((await storage.usage(owner)).reservedBytes, 1000);
    const stop = uuid();
    const disks = prepared.plan.targets.map((t) => ({
      ...t,
      stopPointId: stop,
      logicalBytes: 100,
      evidenceId: uuid(),
    }));
    const proof = { fence, stopPointId: stop, disks };
    const replicas = disks.map((d) => ({
      replicaId: d.replicaId,
      evidenceId: d.evidenceId,
      locationRef: "protected/" + d.replicaId,
      runtimeIdentityId: "native-host",
      nodeId: uuid(),
      roots: [],
    }));
    await assert.rejects(() =>
      storage.completeSave(
        owner,
        op,
        { ...proof, disks: disks.slice(0, 2) },
        replicas,
      ),
    );
    assert.equal((await storage.getOperation(owner, op)).state, "partial");
    assert.equal(await storage.getSaveReceipt(owner, op), null);
    assert.equal((await storage.usage(owner)).reservedBytes, 1000);
    const result = await storage.completeSave(owner, op, proof, replicas);
    assert.equal(result.kind, "checkout");
    assert.deepEqual(
      await storage.completeSave(owner, op, proof, replicas),
      result,
    );
    assert.deepEqual(await storage.usage(owner), {
      retainedBytes: 300,
      reservedBytes: 0,
      limitBytes: 10000,
    });
    const continued = await storage.resolveEnvironmentDisks(owner, {
      checkout: { mode: "checkout", checkoutId: result.checkoutId },
    });
    assert.equal(continued.system.kind, "vm");
    assert.equal(continued.workspaces.length, 2);
    assert.ok(continued.system.digests.some((d) => d.startsWith("local:")));
    await assert.rejects(
      () => storage.getCheckout(foreign, result.checkoutId),
      /not_found/,
    );
    await assert.rejects(
      () =>
        storage.resolveEnvironmentDisks(owner, {
          checkout: {
            mode: "compose",
            systemVersionId: result.system.versionId,
            workspaces: [
              { slotId: uuid(), versionId: result.workspaces[0].versionId },
            ],
          },
        }),
      /workspace_slot_mismatch/,
    );
    const c = { kind: "checkout", checkoutId: result.checkoutId };
    const [ref1, ref2] = await Promise.all([
      storage.derive(owner, c, "derive"),
      storage.derive(owner, c, "derive"),
    ]);
    assert.deepEqual(ref1, ref2);
    const refs = await storage.listReferences(owner);
    assert.equal(refs.items.length, 2);
    const archive = await storage.archive(owner, c, "archive");
    const targets = [
      result.system.versionId,
      ...result.workspaces.map((w) => w.versionId),
    ].map((versionId, i) => ({
      versionId,
      replicaId: uuid(),
      locationRef: "site:" + i,
      root: { source: "delta", digest: digest(String(i + 1)), sizeBytes: 100 },
    }));
    await storage.bindArchivePlan(owner, archive.id, targets);
    const verified = targets.map((t, i) => ({
      ...t,
      proof: {
        operationId: archive.id,
        replicaId: t.replicaId,
        root: t.root,
        verifiedAtMs: 1,
        objects: [
          t.root,
          {
            source: "artifact",
            digest: digest(["a", "b", "c"][i]),
            sizeBytes: 100,
          },
        ],
      },
    }));
    await assert.rejects(
      () =>
        storage.completeArchive(owner, archive.id, [
          { ...verified[0], replicaId: uuid() },
          ...verified.slice(1),
        ]),
      /archive_proof_mismatch/,
    );
    assert.equal(
      (await storage.completeArchive(owner, archive.id, verified)).state,
      "completed",
    );
    const restored = await storage.resolveEnvironmentDisks(owner, {
      checkout: { mode: "checkout", checkoutId: result.checkoutId },
    });
    assert.ok(restored.system.digests.every((x) => !x.startsWith("local:")));
    const retained = await storage.getCheckout(owner, result.checkoutId);
    assert.equal(retained.workspaces.length, 2);
    await driver.batchTransaction(
      storage.pinSelectionStatements(owner, "active", retained),
    );
    await Promise.all(
      refs.items.map((r, i) =>
        storage.release(owner, r.referenceId, "release" + i),
      ),
    );
    await assert.rejects(
      () => storage.getCheckout(owner, result.checkoutId),
      /not_found/,
    );
    assert.equal(
      (await storage.getVersion(owner, result.system.versionId)).kind,
      "system",
    );
    await driver.batchTransaction(
      storage.releasePinStatements(owner, "active"),
    );
    await assert.rejects(
      () => storage.getVersion(owner, result.system.versionId),
      /not_found/,
    );
    assert.equal(
      (await storage.usage(owner)).retainedBytes,
      300,
      "bytes remain until verified physical reclamation",
    );
    const candidates = await storage.reclaimableVersions(owner);
    assert.equal(candidates.length, 3);
    const claim = await storage.claimReclaim(owner, candidates[0]);
    assert.equal(claim.replicas.length, 2);
    assert.deepEqual(await storage.claimReclaim(owner, candidates[0]), claim);
    await assert.rejects(() =>
      driver.batchTransaction(
        storage.pinSelectionStatements(owner, "stale", retained, false),
      ),
    );
    const registry = {
      resolve: async (target, source) => ({ identity: target + "/" + source }),
      resolveCatalog: async () => undefined,
      reconcile: async (grant, revalidate) => {
        assert.equal(await revalidate(), true);
        return { kind: "absent", grant, evidenceId: uuid() };
      },
    };
    const disposed = await Promise.all(
      claim.replicas.map((r) =>
        r.kind === "registry"
          ? storage.reconcileRegistryReplica(owner, claim, r, registry)
          : { ...r, evidenceId: uuid(), verifiedAbsent: true },
      ),
    );
    await assert.rejects(
      () => storage.completeReclaim(owner, claim.id, disposed.slice(0, 1)),
      /reclaim_proof_mismatch/,
    );
    assert.equal((await storage.usage(owner)).retainedBytes, 300);
    await storage.completeReclaim(owner, claim.id, disposed);
    assert.equal((await storage.usage(owner)).retainedBytes, 200);
    await storage.completeReclaim(owner, claim.id, disposed);
    assert.equal((await storage.usage(owner)).retainedBytes, 200);
    await assert.rejects(
      () => storage.completeReclaim(foreign, claim.id, disposed),
      /not_found/,
    );
  } finally {
    db.close();
  }
});
test("capacity and exact atomic target selection; no writes during prepare", async () => {
  const { db, driver, storage } = fixture();
  try {
    const owner = uuid(),
      initial = storage.prepareNew(owner, uuid(), {
        imageVersionId: uuid(),
        platform: { kind: "container", os: "linux", architecture: "arm64" },
        digests: [digest("a")],
        workspaceSeeds: [],
      });
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM checkout_storage_versions").get().n,
      0,
    );
    await driver.batchTransaction(initial.statements);
    await storage.setLimit(owner, 10);
    const f = () => ({
      operationId: uuid(),
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 1,
    });
    const one = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      f(),
      false,
      9,
    );
    const two = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      f(),
      false,
      9,
    );
    await driver.batchTransaction(one.statements);
    await assert.rejects(() => driver.batchTransaction(two.statements));
    assert.equal((await storage.usage(owner)).reservedBytes, 9);
  } finally {
    db.close();
  }
});

test("execution state exact independent charge, pin and physical absence release", async () => {
  const { db, driver, storage } = fixture();
  try {
    const owner = uuid(),
      foreign = uuid(),
      pin = uuid(),
      op = uuid();
    const initial = storage.prepareNew(owner, pin, {
      imageVersionId: uuid(),
      platform: { kind: "vm", os: "macos", architecture: "arm64" },
      digests: [digest("a")],
      workspaceSeeds: [],
    });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: op,
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const prepared = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      true,
      250,
    );
    await driver.batchTransaction(prepared.statements);
    await storage.setLimit(owner, 300);
    const stop = uuid(),
      checkpointId = uuid();
    const disks = prepared.plan.targets.map((t) => ({
      ...t,
      stopPointId: stop,
      logicalBytes: 100,
      evidenceId: uuid(),
    }));
    const cp = {
      checkpointId,
      checkoutId: prepared.plan.checkoutId,
      stopPointId: stop,
      registrationId: uuid(),
      capabilityId: uuid(),
      identityAuthorityId: uuid(),
      nativeIdentityId: "original-vm",
      compatibilityId: uuid(),
      scope: { kind: "same_instance" },
    };
    const proof = { fence, stopPointId: stop, disks, nativeCheckpoint: cp };
    const replica = {
      replicaId: disks[0].replicaId,
      evidenceId: disks[0].evidenceId,
      locationRef: "disk/path",
      retainedBytes: 80,
      runtimeIdentityId: "runtime",
      roots: [],
    };
    const native = {
      runtimeIdentityId: "runtime",
      checkpointStorage: {
        replicaId: checkpointId,
        locationRef: "state/path",
        chargedBytes: 250,
      },
    };
    await assert.rejects(
      () =>
        storage.completeSave(owner, op, proof, [replica], {
          runtimeIdentityId: "runtime",
        }),
      /checkpoint_storage_mismatch/,
    );
    await assert.rejects(
      () =>
        storage.completeSave(owner, op, proof, [replica], {
          ...native,
          checkpointStorage: {
            ...native.checkpointStorage,
            locationRef: replica.locationRef,
          },
        }),
      /checkpoint_storage_mismatch/,
    );
    await assert.rejects(() =>
      storage.completeSave(owner, op, proof, [replica], native),
    );
    assert.equal((await storage.usage(owner)).retainedBytes, 0);
    assert.equal((await storage.usage(owner)).reservedBytes, 250);
    await storage.setLimit(owner, 400);
    const result = await storage.completeSave(
      owner,
      op,
      proof,
      [replica],
      native,
    );
    assert.equal(result.execution.state, "retained");
    assert.equal((await storage.usage(owner)).retainedBytes, 330);
    assert.deepEqual(
      await storage.completeSave(owner, op, proof, [replica], native),
      result,
    );
    await assert.rejects(
      () =>
        storage.completeSave(owner, op, proof, [replica], {
          ...native,
          checkpointStorage: { ...native.checkpointStorage, chargedBytes: 0 },
        }),
      /checkpoint_replay_mismatch/,
    );
    const absent = {
      checkpointId,
      identityAuthorityId: cp.identityAuthorityId,
      nativeIdentityId: cp.nativeIdentityId,
      locationRef: native.checkpointStorage.locationRef,
      evidenceId: uuid(),
      verifiedAbsent: true,
    };
    await assert.rejects(() => storage.retireCheckpoint(owner, absent));
    const claimed = storage.checkpointClaimStatements(
      owner,
      result.checkoutId,
      "in-use",
    );
    await driver.batchTransaction(claimed);
    const ref = (await storage.listReferences(owner)).items[0];
    await storage.release(owner, ref.referenceId, "release");
    await assert.rejects(() => storage.retireCheckpoint(owner, absent));
    assert.equal((await storage.usage(owner)).retainedBytes, 330);
    await driver.batchTransaction(
      storage.releaseCheckpointClaimStatements(owner, "in-use"),
    );
    await assert.rejects(() => storage.retireCheckpoint(foreign, absent));
    await assert.rejects(() =>
      storage.retireCheckpoint(owner, { ...absent, locationRef: "wrong" }),
    );
    assert.equal((await storage.usage(owner)).retainedBytes, 330);
    assert.deepEqual(await storage.reclaimableVersions(owner), []);
    await storage.retireCheckpoint(owner, absent);
    assert.equal((await storage.usage(owner)).retainedBytes, 80);
    await storage.retireCheckpoint(owner, absent);
    assert.equal((await storage.usage(owner)).retainedBytes, 80);
    assert.equal((await storage.reclaimableVersions(owner)).length, 1);
  } finally {
    db.close();
  }
});

test("durable Storage native grants, exact authority, restart and actual local absence", async () => {
  const { db, driver, storage } = fixture();
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-owned-reclaim-"));
  try {
    const owner = uuid(),
      foreign = uuid(),
      op = uuid();
    const initial = storage.prepareNew(owner, uuid(), {
      imageVersionId: uuid(),
      platform: { kind: "vm", os: "macos", architecture: "arm64" },
      digests: [digest("a")],
      workspaceSeeds: [],
    });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: op,
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const prepared = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      true,
      250,
    );
    await driver.batchTransaction(prepared.statements);
    const stop = uuid(),
      checkpointId = uuid(),
      nodeId = uuid(),
      runtimeIdentityId = uuid();
    const disks = prepared.plan.targets.map((t) => ({
      ...t,
      stopPointId: stop,
      logicalBytes: 80,
      evidenceId: uuid(),
    }));
    const cp = {
      checkpointId,
      checkoutId: prepared.plan.checkoutId,
      stopPointId: stop,
      registrationId: uuid(),
      capabilityId: uuid(),
      identityAuthorityId: uuid(),
      nativeIdentityId: "original-vm",
      compatibilityId: uuid(),
      scope: { kind: "same_instance" },
    };
    const proof = { fence, stopPointId: stop, disks, nativeCheckpoint: cp };
    const origin = {
      backendKind: "tart",
      nodeId,
      nativeRuntimeNamespaceId: uuid(),
      identity: {
        installationId: uuid(),
        runtimeIdentityId,
        connectionRevisionId: uuid(),
        allocationId: fence.allocationId,
        generation: fence.generation,
        operationId: uuid(),
        controlVersion: 2,
        purpose: "tenant",
      },
      saveFence: fence,
    };
    const diskPath = join(dir, "disk"),
      statePath = join(dir, "state");
    await writeFile(diskPath, Buffer.alloc(80));
    await writeFile(statePath, Buffer.alloc(250));
    const replica = {
      replicaId: disks[0].replicaId,
      evidenceId: disks[0].evidenceId,
      locationRef: diskPath,
      retainedBytes: 80,
      runtimeIdentityId,
      nodeId,
      roots: [],
      releaseAuthority: origin,
    };
    const native = {
      runtimeIdentityId,
      checkpointStorage: {
        replicaId: checkpointId,
        locationRef: statePath,
        chargedBytes: 250,
      },
      releaseAuthority: origin,
    };
    await assert.rejects(
      () =>
        storage.completeSave(
          owner,
          op,
          proof,
          [
            {
              ...replica,
              releaseAuthority: {
                ...origin,
                identity: { ...origin.identity, generation: 2 },
              },
            },
          ],
          native,
        ),
      /replica_release_authority_mismatch/,
    );
    const result = await storage.completeSave(
      owner,
      op,
      proof,
      [replica],
      native,
    );
    let terminal = false,
      calls = 0,
      deletes = 0,
      mode = "unknown",
      grants = new Map();
    const port = {
      async verifyReleased(id, authority) {
        assert.equal(id, owner);
        assert.deepEqual(authority, origin);
        return terminal;
      },
      async reconcile(grant) {
        calls++;
        const old = grants.get(grant.replicaId);
        if (old) assert.deepEqual(grant, old);
        else grants.set(grant.replicaId, grant);
        assert.equal(grant.ownerId, owner);
        assert.deepEqual(grant.origin, origin);
        if (mode === "unsupported") return { kind: "unsupported" };
        if (mode === "wrong")
          return {
            kind: "absent",
            grant: { ...grant, ownerId: foreign },
            evidenceId: uuid(),
          };
        const path = grant.locationRef;
        assert.ok(path === diskPath || path === statePath);
        try {
          await unlink(path);
          deletes++;
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
        await assert.rejects(() => lstat(path), { code: "ENOENT" });
        if (mode === "unknown") return { kind: "unknown" };
        return {
          kind: "absent",
          grant,
          evidenceId: "actual-absence:" + grant.grantId,
        };
      },
    };
    await assert.rejects(
      () =>
        storage.reconcileNativeCheckpointReclaim(foreign, checkpointId, port),
      /not_found/,
    );
    assert.equal(
      await storage.reconcileNativeCheckpointReclaim(owner, checkpointId, port),
      false,
    );
    assert.equal(calls, 0);
    terminal = true;
    await assert.rejects(() =>
      storage.reconcileNativeCheckpointReclaim(owner, checkpointId, port),
    );
    assert.equal(calls, 0);
    const ref = (await storage.listReferences(owner)).items[0];
    await storage.release(owner, ref.referenceId, "release");
    assert.deepEqual(await storage.pendingNativeCheckpoints(owner), [
      checkpointId,
    ]);
    mode = "unsupported";
    assert.equal(
      await storage.reconcileNativeCheckpointReclaim(owner, checkpointId, port),
      false,
    );
    assert.equal(calls, 1);
    assert.equal(deletes, 0);
    await assert.rejects(() =>
      driver.batchTransaction(
        storage.checkpointClaimStatements(owner, result.checkoutId, "stale"),
      ),
    );
    mode = "wrong";
    await assert.rejects(
      () => storage.reconcileNativeCheckpointReclaim(owner, checkpointId, port),
      /native_reclaim_proof_mismatch/,
    );
    mode = "unknown";
    assert.equal(
      await storage.reconcileNativeCheckpointReclaim(owner, checkpointId, port),
      false,
    );
    assert.equal(deletes, 1);
    assert.equal((await storage.usage(owner)).retainedBytes, 330);
    const restart = new SQLiteCheckoutStorage(driver);
    mode = "absent";
    assert.equal(
      await restart.reconcileNativeCheckpointReclaim(owner, checkpointId, port),
      true,
    );
    assert.equal(deletes, 1);
    assert.equal((await restart.usage(owner)).retainedBytes, 80);
    assert.deepEqual(await restart.pendingNativeCheckpoints(owner), []);
    const id = result.system.versionId;
    const claim = await restart.claimReclaim(owner, id);
    await assert.rejects(
      () =>
        restart.completeReclaim(owner, claim.id, [
          { ...claim.replicas[0], evidenceId: uuid(), verifiedAbsent: true },
        ]),
      /native_reclaim_proof_required/,
    );
    mode = "unknown";
    assert.equal(
      await restart.reconcileNativeVersionReclaim(owner, id, port),
      false,
    );
    assert.equal(deletes, 2);
    assert.equal((await restart.usage(owner)).retainedBytes, 80);
    assert.deepEqual(await restart.pendingNativeReclaims(owner), [id]);
    const again = new SQLiteCheckoutStorage(driver);
    mode = "absent";
    const pair = await Promise.all([
      again.reconcileNativeVersionReclaim(owner, id, port),
      again.reconcileNativeVersionReclaim(owner, id, port),
    ]);
    assert.deepEqual(pair, [true, true]);
    assert.equal(deletes, 2);
    assert.equal((await again.usage(owner)).retainedBytes, 0);
    const count = calls;
    assert.equal(
      await again.reconcileNativeVersionReclaim(owner, id, port),
      true,
    );
    assert.equal(calls, count);
    assert.deepEqual(await again.pendingNativeReclaims(owner), []);
    assert.equal(grants.size, 2);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive durable group fences partial retry and settles only after every original receiver proof", async () => {
  const { db, driver, storage } = fixture();
  try {
    const owner = uuid(),
      foreign = uuid();
    const initial = storage.prepareNew(owner, uuid(), {
      imageVersionId: uuid(),
      platform: { kind: "vm", os: "windows", architecture: "amd64" },
      digests: [digest("a")],
      workspaceSeeds: [{ name: "project", digests: [digest("b")] }],
    });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: uuid(),
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const prepared = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      false,
      1000,
    );
    await driver.batchTransaction(prepared.statements);
    const stopPointId = uuid();
    const disks = prepared.plan.targets.map((t) => ({
      ...t,
      stopPointId,
      logicalBytes: 100,
      evidenceId: uuid(),
    }));
    const captures = disks.map((d) => ({
      replicaId: d.replicaId,
      evidenceId: d.evidenceId,
      locationRef: "protected/" + d.replicaId,
      runtimeIdentityId: "native-host",
      nodeId: uuid(),
      roots: [],
    }));
    const saved = await storage.completeSave(
      owner,
      fence.operationId,
      { fence, stopPointId, disks },
      captures,
    );
    const op = await storage.archive(
      owner,
      { kind: "checkout", checkoutId: saved.checkoutId },
      "archive-durable",
    );
    const group = await storage.nextArchivePlanningGroup(
      new Date().toISOString(),
    );
    assert.equal(group.ownerId, owner);
    assert.equal(group.operationId, op.id);
    assert.equal(group.versions.length, 2);
    const targets = group.versions.map((v, i) => {
      const source = v.sources.find(
        (s) => s.version.view.versionId === v.versionId,
      ).replicas[0];
      const root = {
        source: "delta",
        digest: digest(String(i + 1)),
        sizeBytes: 100,
      };
      return {
        versionId: v.versionId,
        replicaId: uuid(),
        locationRef: "logical-archive-" + i,
        sourceRef: source.id,
        root,
        objects: [
          root,
          {
            source: "artifact",
            digest: v.sources
              .find((s) => s.version.view.versionId === v.versionId)
              .version.digests.find((d) => !d.startsWith("local:")),
            sizeBytes: 100,
          },
        ],
      };
    });
    await assert.rejects(() =>
      storage.bindArchiveQueue(owner, op.id, [
        { ...targets[0], sourceRef: targets[1].sourceRef },
        targets[1],
      ]),
    );
    assert.equal((await storage.archiveQueueProgress(owner, op.id)).total, 0);
    await storage.bindArchiveQueue(owner, op.id, targets);
    await storage.bindArchiveQueue(owner, op.id, targets);
    assert.deepEqual(await storage.archiveQueueProgress(owner, op.id), {
      total: 2,
      verified: 0,
      claimed: 0,
    });
    const [a, b] = await Promise.all([
      storage.claimArchiveQueue(100, 50),
      storage.claimArchiveQueue(100, 50),
    ]);
    const first = a ?? b,
      second = a && b ? b : await storage.claimArchiveQueue(100, 50);
    assert.ok(first && second && first.replicaId !== second.replicaId);
    assert.equal(await storage.claimArchiveQueue(100, 50), undefined);
    const proof = (work) => ({
      operationId: op.id,
      replicaId: work.replicaId,
      root: work.root,
      objects: work.objects,
      verifiedAtMs: 1,
    });
    await assert.rejects(
      () =>
        storage.completeArchiveQueue(
          { ...first, ownerId: foreign },
          proof(first),
          101,
        ),
      /not_found/,
    );
    await assert.rejects(
      () => storage.completeArchiveQueue(first, proof(second), 101),
      /archive_proof_mismatch/,
    );
    await assert.rejects(
      () =>
        storage.completeArchiveQueue(
          first,
          { ...proof(first), objects: [first.root] },
          101,
        ),
      /archive_proof_mismatch/,
    );
    assert.equal(
      (await storage.archiveQueueSource(op.id, first.sourceRef, 101)).ownerId,
      owner,
    );
    await assert.rejects(
      () => storage.archiveQueueSource(op.id, first.sourceRef, 150),
      /not_found/,
    );
    await storage.completeArchiveQueue(first, proof(first), 101);
    assert.deepEqual(await storage.archiveQueueProgress(owner, op.id), {
      total: 2,
      verified: 1,
      claimed: 1,
    });
    assert.equal((await storage.getOperation(owner, op.id)).state, "running");
    await storage.deferArchiveQueue(second, 150);
    assert.equal((await storage.getOperation(owner, op.id)).state, "partial");
    const reopened = new SQLiteCheckoutStorage(driver);
    assert.equal(await reopened.claimArchiveQueue(149, 50), undefined);
    const retry = await reopened.claimArchiveQueue(150, 50);
    assert.equal(retry.replicaId, second.replicaId);
    assert.notEqual(retry.claimId, second.claimId);
    await assert.rejects(
      () => reopened.completeArchiveQueue(second, proof(second), 151),
      /archive_claim_expired/,
    );
    assert.equal(await reopened.renewArchiveQueue(retry, 175, 50), true);
    const original = reopened.completeArchive.bind(reopened);
    reopened.completeArchive = async () => {
      throw new Error("simulated crash after last proof");
    };
    await assert.rejects(
      () => reopened.completeArchiveQueue(retry, proof(retry), 210),
      /simulated crash/,
    );
    reopened.completeArchive = original;
    assert.deepEqual(await reopened.archiveQueueProgress(owner, op.id), {
      total: 2,
      verified: 2,
      claimed: 0,
    });
    assert.equal((await reopened.getOperation(owner, op.id)).state, "partial");
    const recovered = new SQLiteCheckoutStorage(driver);
    assert.equal(await recovered.settleReadyArchiveQueue(), true);
    assert.equal(
      (await recovered.getOperation(owner, op.id)).state,
      "completed",
    );
    assert.equal(await recovered.claimArchiveQueue(999, 50), undefined);
    assert.equal(await recovered.settleReadyArchiveQueue(), false);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM checkout_storage_replicas WHERE owner_id=? AND kind='registry'",
        )
        .get(owner).n,
      2,
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM checkout_storage_pins WHERE owner_id=? AND pin_id=?",
        )
        .get(owner, op.id).n,
      0,
    );
    await assert.rejects(
      () => recovered.archiveQueueSource(op.id, retry.sourceRef),
      /not_found/,
    );
  } finally {
    db.close();
  }
});

test("blank Workspace archive requires original native seed witness and independent parent closure", async () => {
  const { db, driver, storage } = fixture();
  db.exec(
    readFileSync(
      new URL("../src/checkout-storage-bindings.sql", import.meta.url),
      "utf8",
    ).match(
      /CREATE TABLE checkout_storage_return_confirmations \([\s\S]*?\);/,
    )[0],
  );
  try {
    const owner = uuid(),
      runtime = uuid(),
      nodeId = uuid(),
      installationId = uuid();
    const initial = storage.prepareNew(owner, uuid(), {
      imageVersionId: uuid(),
      platform: { kind: "container", os: "linux", architecture: "arm64" },
      digests: [digest("a")],
      workspaceSeeds: [{ name: "code", digests: ["blank:workspace"] }],
    });
    await driver.batchTransaction(initial.statements);
    const w = initial.disks.workspaces[0],
      fence = {
        operationId: uuid(),
        ticketId: uuid(),
        leaseId: uuid(),
        allocationId: uuid(),
        generation: 1,
        controlVersion: 2,
      };
    const prepared = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "versions", system: false, workspaceSlotIds: [w.slotId] },
      fence,
      false,
      0,
    );
    await driver.batchTransaction(prepared.statements);
    const stopPointId = uuid(),
      target = prepared.plan.targets[0],
      disk = { ...target, stopPointId, logicalBytes: 10, evidenceId: uuid() };
    const proof = { fence, stopPointId, disks: [disk] };
    const releaseAuthority = {
      backendKind: "docker",
      nodeId,
      nativeRuntimeNamespaceId: uuid(),
      identity: {
        installationId,
        runtimeIdentityId: runtime,
        connectionRevisionId: uuid(),
        allocationId: fence.allocationId,
        generation: 1,
        operationId: uuid(),
        controlVersion: 2,
        purpose: "tenant",
      },
      saveFence: fence,
    };
    const seed = {
      ownerId: owner,
      versionId: w.versionId,
      replicaId: w.versionId,
      slotId: w.slotId,
      relativeDir: ".hitchlet-checkout-" + runtime + "/blank",
    };
    const local = {
      replicaId: target.replicaId,
      evidenceId: disk.evidenceId,
      locationRef: "docker-overlay:/actual",
      runtimeIdentityId: runtime,
      nodeId,
      roots: [],
      releaseAuthority,
      blankSeed: seed,
    };
    await assert.rejects(
      () =>
        storage.completeSave(owner, fence.operationId, proof, [
          { ...local, blankSeed: { ...seed, ownerId: uuid() } },
        ]),
      /blank_seed_witness_mismatch/,
    );
    const saved = await storage.completeSave(owner, fence.operationId, proof, [
      local,
    ]);
    assert.equal(
      db
        .prepare(
          "SELECT location_ref FROM checkout_storage_replicas WHERE owner_id=? AND id=?",
        )
        .get(owner, w.versionId).location_ref,
      "blank:workspace",
    );
    const parentVersion = saved.workspaces[0].versionId;
    const nextFence = {
      ...fence,
      operationId: uuid(),
      allocationId: uuid(),
      leaseId: uuid(),
      ticketId: uuid(),
    };
    const nextDisks = {
      ...initial.disks,
      workspaces: [{ ...w, versionId: parentVersion }],
    };
    const next = await storage.prepareSave(
      owner,
      nextDisks,
      { mode: "versions", system: false, workspaceSlotIds: [w.slotId] },
      nextFence,
      false,
      0,
    );
    await driver.batchTransaction(next.statements);
    const newStop = uuid(),
      newDisk = {
        ...next.plan.targets[0],
        stopPointId: newStop,
        logicalBytes: 12,
        evidenceId: uuid(),
      };
    const nextLocal = {
      ...local,
      replicaId: newDisk.replicaId,
      evidenceId: newDisk.evidenceId,
      locationRef: "docker-overlay:/next",
      releaseAuthority: {
        ...releaseAuthority,
        identity: {
          ...releaseAuthority.identity,
          allocationId: nextFence.allocationId,
        },
        saveFence: nextFence,
      },
    };
    delete nextLocal.blankSeed;
    const second = await storage.completeSave(
      owner,
      nextFence.operationId,
      { fence: nextFence, stopPointId: newStop, disks: [newDisk] },
      [nextLocal],
    );
    db.prepare(
      "INSERT INTO checkout_storage_return_confirmations(owner_id,save_operation_id,stop_point_id,released_at_ms) VALUES(?,?,?,1)",
    ).run(owner, fence.operationId, stopPointId);
    const resource = {
        kind: "version",
        versionId: second.workspaces[0].versionId,
      },
      archive = await storage.archive(owner, resource, "blank-native");
    const root = { source: "delta", digest: digest("c"), sizeBytes: 100 },
      parent = { source: "artifact", digest: digest("d"), sizeBytes: 150 },
      middle = { source: "delta", digest: digest("e"), sizeBytes: 120 };
    const targetPlan = {
      versionId: resource.versionId,
      replicaId: uuid(),
      locationRef: "target",
      sourceRef: nextLocal.replicaId,
      root,
      objects: [root],
    };
    await assert.rejects(
      () => storage.bindArchiveQueue(owner, archive.id, [targetPlan]),
      /blank_archive_parent_unverified/,
    );
    const parentProof = {
      operationId: archive.id,
      replicaId: uuid(),
      root: parent,
      objects: [parent],
      verifiedAtMs: 1,
    };
    await assert.rejects(
      () =>
        storage.registerBlankArchiveParent(
          owner,
          archive.id,
          w.versionId,
          uuid(),
          "target",
          parentProof,
        ),
      /blank_archive_witness_mismatch/,
    );
    await storage.registerBlankArchiveParent(
      owner,
      archive.id,
      w.versionId,
      w.versionId,
      "target",
      parentProof,
    );
    const ancestorProof = {
      operationId: archive.id,
      replicaId: uuid(),
      root: middle,
      objects: [middle, parent],
      verifiedAtMs: 2,
    };
    await assert.rejects(
      () =>
        storage.registerAncestorArchiveParent(
          owner,
          archive.id,
          resource.versionId,
          nextLocal.replicaId,
          "target",
          ancestorProof,
        ),
      /archive_ancestor_unbound|archive_ancestor_proof_mismatch/,
    );
    await assert.rejects(
      () =>
        storage.registerAncestorArchiveParent(
          owner,
          archive.id,
          parentVersion,
          nextLocal.replicaId,
          "target",
          ancestorProof,
        ),
      /archive_ancestor_source_missing/,
    );
    await storage.registerAncestorArchiveParent(
      owner,
      archive.id,
      parentVersion,
      local.replicaId,
      "target",
      ancestorProof,
    );
    const blankCross = { ...parentProof, replicaId: uuid() };
    await storage.registerAncestorArchiveParent(
      owner,
      archive.id,
      w.versionId,
      parentProof.replicaId,
      "target-copy",
      blankCross,
    );
    const parentCross = { ...ancestorProof, replicaId: uuid() };
    await storage.registerAncestorArchiveParent(
      owner,
      archive.id,
      parentVersion,
      ancestorProof.replicaId,
      "target-copy",
      parentCross,
    );
    await assert.rejects(
      () =>
        storage.registerAncestorArchiveParent(
          owner,
          archive.id,
          parentVersion,
          ancestorProof.replicaId,
          "target-invalid",
          { ...parentCross, replicaId: uuid(), objects: [middle] },
        ),
      /archive_ancestor_proof_mismatch/,
    );
    await storage.bindArchiveQueue(owner, archive.id, [targetPlan]);
    const work = await storage.claimArchiveQueue(100, 50);
    const childProof = {
      operationId: archive.id,
      replicaId: work.replicaId,
      root,
      objects: [root],
      verifiedAtMs: 1,
    };
    await assert.rejects(
      () => storage.completeArchiveQueue(work, childProof, 101),
      /blank_archive_parent_unverified/,
    );
    await storage.completeArchiveQueue(
      work,
      { ...childProof, objects: [root, middle, parent] },
      101,
    );
    assert.equal(
      (await storage.getOperation(owner, archive.id)).state,
      "completed",
    );
    assert.equal((await storage.usage(owner)).retainedBytes, 22);
  } finally {
    db.close();
  }
});

test("automatic archive uses only live saved resources after confirmed original return, and shares explicit operation", async () => {
  const { db, driver, storage } = fixture();
  try {
    const bindings = readFileSync(
      new URL("../src/checkout-storage-bindings.sql", import.meta.url),
      "utf8",
    );
    db.exec(
      bindings.match(
        /CREATE TABLE checkout_storage_return_confirmations \([\s\S]*?\);/,
      )[0],
    );
    db.exec(
      "CREATE TABLE machines(id TEXT PRIMARY KEY,site_id TEXT NOT NULL); CREATE TABLE nodes(id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,backend_kind TEXT NOT NULL); CREATE TABLE host_enrollments(id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,device_credential_hash TEXT);",
    );
    const owner = uuid(),
      runtime = uuid(),
      nodeId = uuid(),
      machineId = uuid(),
      installationId = uuid();
    db.prepare("INSERT INTO machines VALUES(?,?)").run(machineId, "local");
    db.prepare("INSERT INTO nodes VALUES(?,?,?)").run(
      nodeId,
      machineId,
      "docker",
    );
    const enrollmentId = uuid();
    db.prepare("INSERT INTO host_enrollments VALUES(?,?,?)").run(
      enrollmentId,
      machineId,
      "fixture-proof",
    );
    const initial = storage.prepareNew(owner, uuid(), {
      imageVersionId: uuid(),
      platform: { kind: "container", os: "linux", architecture: "arm64" },
      digests: [digest("a")],
      workspaceSeeds: [],
    });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: uuid(),
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const plan = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      false,
      0,
    );
    await driver.batchTransaction(plan.statements);
    const stopPointId = uuid(),
      target = plan.plan.targets[0],
      disk = { ...target, stopPointId, logicalBytes: 10, evidenceId: uuid() };
    const releaseAuthority = {
      backendKind: "docker",
      nodeId,
      nativeRuntimeNamespaceId: uuid(),
      identity: {
        installationId,
        runtimeIdentityId: runtime,
        connectionRevisionId: uuid(),
        allocationId: fence.allocationId,
        generation: 1,
        operationId: uuid(),
        controlVersion: 2,
        purpose: "tenant",
      },
      saveFence: fence,
    };
    const saved = await storage.completeSave(
      owner,
      fence.operationId,
      { fence, stopPointId, disks: [disk] },
      [
        {
          replicaId: target.replicaId,
          evidenceId: disk.evidenceId,
          locationRef: "docker-image:" + digest("b"),
          runtimeIdentityId: runtime,
          nodeId,
          roots: [],
          releaseAuthority,
        },
      ],
    );
    const resource = { kind: "checkout", checkoutId: saved.checkoutId };
    assert.deepEqual(await storage.automaticArchiveCandidates(), []);
    await assert.rejects(() =>
      storage.enqueueAutomaticArchive(owner, fence.operationId, resource),
    );
    db.prepare(
      "INSERT INTO checkout_storage_return_confirmations VALUES(?,?,?,?,?)",
    ).run(owner, fence.operationId, stopPointId, null, 2);
    assert.deepEqual(await storage.automaticArchiveCandidates(), [
      {
        ownerId: owner,
        saveOperationId: fence.operationId,
        resource,
        kind: "checkout",
        siteId: "local",
        backendKind: "docker",
        enrollmentId,
      },
    ]);
    const [a, b] = await Promise.all([
      storage.enqueueAutomaticArchive(owner, fence.operationId, resource),
      storage.enqueueAutomaticArchive(owner, fence.operationId, resource),
    ]);
    assert.ok((a || b) && !(a && b));
    assert.deepEqual(await storage.automaticArchiveCandidates(), []);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM checkout_storage_operations WHERE owner_id=? AND kind='archive'",
        )
        .get(owner).n,
      1,
    );
    assert.equal(
      await storage.enqueueAutomaticArchive(owner, fence.operationId, resource),
      undefined,
    );
  } finally {
    db.close();
  }
});

test("normalized Docker system archive requires exact independent original and derived lineage before final completion", async () => {
  const { db, driver, storage } = fixture();
  try {
    const owner = uuid(),
      imageVersionId = uuid(),
      artifactDigest = digest("a");
    const initial = storage.prepareNew(owner, uuid(), {
      imageVersionId,
      platform: { kind: "container", os: "linux", architecture: "arm64" },
      digests: [artifactDigest],
      workspaceSeeds: [],
    });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: uuid(),
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const prep = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "versions", system: true, workspaceSlotIds: [] },
      fence,
      false,
      0,
    );
    await driver.batchTransaction(prep.statements);
    const stopPointId = uuid(),
      disk = {
        ...prep.plan.targets[0],
        stopPointId,
        logicalBytes: 10,
        evidenceId: uuid(),
      };
    const local = {
      replicaId: disk.replicaId,
      evidenceId: disk.evidenceId,
      locationRef: "docker-image:sha256:" + digest("b").slice(7),
      runtimeIdentityId: uuid(),
      nodeId: uuid(),
      roots: [],
    };
    const saved = await storage.completeSave(
      owner,
      fence.operationId,
      { fence, stopPointId, disks: [disk] },
      [local],
    );
    const versionId = saved.system.versionId,
      op = await storage.archive(
        owner,
        { kind: "version", versionId },
        "normalized",
      );
    const root = { source: "delta", digest: digest("b"), sizeBytes: 100 },
      priorRoot = {
        source: "artifact",
        digest: artifactDigest,
        sizeBytes: 150,
      };
    const target = {
      versionId,
      replicaId: uuid(),
      locationRef: "target",
      sourceRef: local.replicaId,
      root,
      objects: [root],
    };
    await assert.rejects(
      () => storage.bindArchiveQueue(owner, op.id, [target]),
      /archive_closure_incomplete/,
    );
    const prepared = {
      ownerId: owner,
      operationId: op.id,
      versionId,
      targetReplicaId: target.replicaId,
      targetRef: target.locationRef,
      sourceRef: local.replicaId,
      acceptedArtifactDigest: artifactDigest,
      accepted: { imageVersionId, artifactDigest },
      original: {
        operationId: op.id,
        replicaId: uuid(),
        root: priorRoot,
        objects: [priorRoot],
        verifiedAtMs: 1,
      },
      derivedRoot: root,
      selection: {},
      plan: {},
    };
    await assert.rejects(
      () =>
        prepareDockerSystemLineage(driver, {
          ...prepared,
          acceptedArtifactDigest: digest("f"),
        }),
      /system_archive_lineage_mismatch/,
    );
    await prepareDockerSystemLineage(driver, prepared);
    await storage.bindArchiveQueue(owner, op.id, [target]);
    const work = await storage.claimArchiveQueue(Date.now(), 120000),
      archive = {
        operationId: op.id,
        replicaId: target.replicaId,
        root,
        objects: [root],
        verifiedAtMs: 2,
      };
    await assert.rejects(
      () => storage.completeArchiveQueue(work, archive, Date.now()),
      /system_archive_lineage_unconfirmed/,
    );
    await assert.rejects(
      () =>
        verifyDockerSystemLineage(driver, {
          ...prepared,
          archive: { ...archive, root: priorRoot, objects: [priorRoot] },
          relation: { confirmed: true },
        }),
      /system_archive_lineage_mismatch/,
    );
    const relation = {
      ownerId: owner,
      versionId,
      operationId: op.id,
      imageVersionId,
      original: { replicaId: prepared.original.replicaId, root: priorRoot },
      replacement: { replicaId: target.replicaId, root },
    };
    await verifyDockerSystemLineage(driver, { ...prepared, archive, relation });
    await verifyDockerSystemLineage(driver, {
      ...prepared,
      archive: { ...archive, verifiedAtMs: 3 },
      relation,
    });
    await storage.completeArchiveQueue(work, archive, Date.now());
    assert.equal((await storage.getOperation(owner, op.id)).state, "completed");
    const stored = db
      .prepare(
        "SELECT evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND id=?",
      )
      .get(owner, target.replicaId);
    assert.deepEqual(
      JSON.parse(stored.evidence_json).objects,
      [root],
      "derived closure remains exact, original proof separate",
    );
  } finally {
    db.close();
  }
});

test("Registry reclaim selectively detaches shared owner root, resumes unique receiver absence, and never deletes shared blank seed", async () => {
  const { db, driver, storage } = fixture();
  try {
    const root = { source: "delta", digest: digest("e"), sizeBytes: 100 },
      base = { source: "artifact", digest: digest("a"), sizeBytes: 90 };
    const setup = async (target) => {
      const owner = uuid(),
        pin = uuid(),
        initial = storage.prepareNew(owner, pin, {
          imageVersionId: uuid(),
          platform: { kind: "container", os: "linux", architecture: "arm64" },
          digests: [base.digest],
          workspaceSeeds: [],
        });
      await driver.batchTransaction(initial.statements);
      const fence = {
        operationId: uuid(),
        ticketId: uuid(),
        leaseId: uuid(),
        allocationId: uuid(),
        generation: 1,
        controlVersion: 2,
      };
      const prep = await storage.prepareSave(
        owner,
        initial.disks,
        { mode: "versions", system: true, workspaceSlotIds: [] },
        fence,
        false,
        0,
      );
      await driver.batchTransaction(prep.statements);
      const stopPointId = uuid(),
        disk = {
          ...prep.plan.targets[0],
          stopPointId,
          logicalBytes: 10,
          evidenceId: uuid(),
        };
      const local = {
        replicaId: disk.replicaId,
        evidenceId: disk.evidenceId,
        locationRef: "test:" + disk.replicaId,
        runtimeIdentityId: uuid(),
        nodeId: uuid(),
        roots: [],
      };
      const saved = await storage.completeSave(
        owner,
        fence.operationId,
        { fence, stopPointId, disks: [disk] },
        [local],
      );
      const versionId = saved.system.versionId,
        operation = await storage.archive(
          owner,
          { kind: "version", versionId },
          "archive",
        );
      const targetPlan = {
        versionId,
        replicaId: uuid(),
        locationRef: target,
        root,
      };
      await storage.bindArchivePlan(owner, operation.id, [targetPlan]);
      await storage.completeArchive(owner, operation.id, [
        {
          ...targetPlan,
          proof: {
            operationId: operation.id,
            replicaId: targetPlan.replicaId,
            root,
            objects: [root, base],
            verifiedAtMs: 1,
          },
        },
      ]);
      await driver.batchTransaction(storage.releasePinStatements(owner, pin));
      for (const ref of (await storage.listReferences(owner)).items)
        await storage.release(
          owner,
          ref.referenceId,
          "release-" + ref.referenceId,
        );
      return {
        owner,
        versionId,
        claim: await storage.claimReclaim(owner, versionId),
      };
    };
    const first = await setup("alias-one"),
      second = await setup("alias-two");
    let removes = 0,
      allow = false;
    const registry = {
      resolve: async (_target, source) => ({ identity: "physical/" + source }),
      resolveCatalog: async (ref) =>
        ref === "catalog:exact" ? "physical/delta" : undefined,
      reconcile: async (grant, revalidate) => {
        removes++;
        assert.equal(await revalidate(), true);
        return allow
          ? { kind: "absent", grant, evidenceId: uuid() }
          : { kind: "pending" };
      },
    };
    const settle = async (storage, item, proof) => {
      const other = item.claim.replicas.find((r) => r.kind === "local");
      await storage.completeReclaim(item.owner, item.claim.id, [
        { ...other, evidenceId: uuid(), verifiedAbsent: true },
        proof,
      ]);
    };
    const a = first.claim.replicas.find((r) => r.kind === "registry"),
      b = second.claim.replicas.find((r) => r.kind === "registry");
    await assert.rejects(
      () =>
        settle(storage, first, {
          ...a,
          evidenceId: uuid(),
          verifiedAbsent: true,
        }),
      /registry_reclaim_proof_required/,
    );
    const detached = await storage.reconcileRegistryReplica(
      first.owner,
      first.claim,
      a,
      registry,
    );
    assert.equal(detached.disposition, "detached");
    assert.equal(detached.verifiedAbsent, undefined);
    assert.equal(removes, 0);
    await settle(storage, first, detached);
    assert.equal((await storage.usage(first.owner)).retainedBytes, 0);
    const restarted = new SQLiteCheckoutStorage(driver);
    assert.equal(
      await restarted.reconcileRegistryReplica(
        second.owner,
        second.claim,
        b,
        registry,
      ),
      undefined,
    );
    assert.equal((await restarted.usage(second.owner)).retainedBytes, 10);
    const uncertain = db
      .prepare(
        "SELECT * FROM checkout_storage_registry_reclaim_grants WHERE owner_id=? AND replica_id=?",
      )
      .get(second.owner, b.replicaId);
    db.prepare(
      "INSERT INTO checkout_storage_registry_delete_intents(owner_id,grant_id,physical_id,digest,grant_json) VALUES(?,?,?,?,?)",
    ).run(
      uncertain.owner_id,
      uncertain.grant_id,
      uncertain.physical_id,
      uncertain.digest,
      uncertain.grant_json,
    );
    const raceCatalog = uuid();
    db.prepare(
      "INSERT INTO image_artifacts(id,artifact_ref,content_digest) VALUES(?,?,?)",
    ).run(raceCatalog, "catalog:exact", root.digest);
    assert.equal(
      await restarted.reconcileRegistryReplica(
        second.owner,
        second.claim,
        b,
        registry,
      ),
      undefined,
      "an uncertain physical effect must not be disguised as a shared logical detach",
    );
    assert.equal(removes, 1);
    db.prepare("DELETE FROM image_artifacts WHERE id=?").run(raceCatalog);
    allow = true;
    const absent = await restarted.reconcileRegistryReplica(
      second.owner,
      second.claim,
      b,
      registry,
    );
    assert.equal(absent.verifiedAbsent, true);
    assert.equal(removes, 2);
    await settle(restarted, second, absent);
    assert.equal((await restarted.usage(second.owner)).retainedBytes, 0);
    const third = await setup("alias-three"),
      c = third.claim.replicas.find((r) => r.kind === "registry");
    db.prepare(
      "INSERT INTO image_artifacts(id,artifact_ref,content_digest) VALUES(?,?,?)",
    ).run(uuid(), "catalog:exact", root.digest);
    const catalogDetach = await restarted.reconcileRegistryReplica(
      third.owner,
      third.claim,
      c,
      registry,
    );
    assert.equal(catalogDetach.disposition, "detached");
    assert.equal(removes, 2);
    await settle(restarted, third, catalogDetach);
    const blankOwner = uuid(),
      pin = uuid(),
      initial = storage.prepareNew(blankOwner, pin, {
        imageVersionId: uuid(),
        platform: { kind: "container", os: "linux", architecture: "arm64" },
        digests: [base.digest],
        workspaceSeeds: [{ name: "blank", digests: ["blank:workspace"] }],
      });
    await driver.batchTransaction(initial.statements);
    const w = initial.disks.workspaces[0],
      logical = {
        kind: "logical_blank_seed",
        replicaId: w.versionId,
        locationRef: "blank:workspace",
        versionId: w.versionId,
        slotId: w.slotId,
      };
    db.prepare(
      "INSERT INTO checkout_storage_replicas(owner_id,id,version_id,kind,location_ref,evidence_json) VALUES(?,?,?,'local','blank:workspace',?)",
    ).run(blankOwner, w.versionId, w.versionId, JSON.stringify(logical));
    await driver.batchTransaction(
      storage.releasePinStatements(blankOwner, pin),
    );
    const native = {
      verifyReleased: async () => {
        throw Error("blank is not native removal");
      },
      reconcile: async () => {
        throw Error("blank must not be physically deleted");
      },
    };
    assert.equal(
      await restarted.reconcileNativeVersionReclaim(
        blankOwner,
        w.versionId,
        native,
        registry,
      ),
      true,
    );
    const result = JSON.parse(
      db
        .prepare(
          "SELECT evidence_json FROM checkout_storage_reclaimed_replicas WHERE owner_id=? AND replica_id=?",
        )
        .get(blankOwner, w.versionId).evidence_json,
    );
    assert.equal(result.disposition, "detached");
    assert.equal(result.verifiedAbsent, undefined);
  } finally {
    db.close();
  }
});

test("live logical checkout can retire exactly one local replica only after qualified Registry-only alternate; active reads and ticket pins win", async () => {
  const { db, driver, storage } = fixture();
  try {
    const owner = uuid(),
      imageVersionId = uuid(),
      base = { source: "artifact", digest: digest("a"), sizeBytes: 20 },
      root = { source: "delta", digest: digest("b"), sizeBytes: 100 };
    const initial = storage.prepareNew(owner, uuid(), {
      imageVersionId,
      platform: { kind: "container", os: "linux", architecture: "arm64" },
      digests: [base.digest],
      workspaceSeeds: [],
    });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: uuid(),
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const prep = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "versions", system: true, workspaceSlotIds: [] },
      fence,
      false,
      0,
    );
    await driver.batchTransaction(prep.statements);
    const stopPointId = uuid(),
      disk = {
        ...prep.plan.targets[0],
        stopPointId,
        logicalBytes: 10,
        evidenceId: uuid(),
      },
      nodeId = uuid(),
      runtimeIdentityId = uuid();
    const origin = {
      backendKind: "docker",
      nodeId,
      nativeRuntimeNamespaceId: uuid(),
      identity: {
        installationId: uuid(),
        runtimeIdentityId,
        connectionRevisionId: uuid(),
        allocationId: fence.allocationId,
        generation: 1,
        operationId: uuid(),
        controlVersion: 2,
        purpose: "tenant",
      },
      saveFence: fence,
    };
    const local = {
      replicaId: disk.replicaId,
      evidenceId: disk.evidenceId,
      locationRef: "docker-image:sha256:" + root.digest.slice(7),
      runtimeIdentityId,
      nodeId,
      roots: [],
      releaseAuthority: origin,
    };
    const saved = await storage.completeSave(
      owner,
      fence.operationId,
      { fence, stopPointId, disks: [disk] },
      [local],
    );
    const versionId = saved.system.versionId,
      selected = { systemVersionId: versionId, workspaces: [] };
    const archive = await storage.archive(
      owner,
      { kind: "version", versionId },
      "archive",
    );
    const target = {
      versionId,
      replicaId: uuid(),
      locationRef: "site-target",
      root,
    };
    await storage.bindArchivePlan(owner, archive.id, [target]);
    await storage.completeArchive(owner, archive.id, [
      {
        ...target,
        proof: {
          operationId: archive.id,
          replicaId: target.replicaId,
          root,
          objects: [root, base],
          verifiedAtMs: 1,
        },
      },
    ]);
    let qualified = false,
      deliver = false,
      qualifications = 0,
      removals = 0,
      priorGrant;
    const port = {
      verifyReleased: async (id, auth) =>
        id === owner &&
        auth.saveFence.operationId === origin.saveFence.operationId,
      qualifyAlternate: async (alternate, previous) => {
        qualifications++;
        assert.equal(alternate.versionId, versionId);
        assert.equal(alternate.replicaId, target.replicaId);
        assert.equal(alternate.ancestors.length, 2);
        return qualified
          ? {
              alternate,
              evidenceId: "verified",
              restoreEvidenceId: "restore",
              placementEvidenceId: "placement",
            }
          : undefined;
      },
      reconcile: async (grant) => {
        removals++;
        assert.deepEqual(
          JSON.parse(
            db
              .prepare(
                "SELECT grant_json FROM checkout_storage_native_reclaim_grants WHERE grant_id=?",
              )
              .get(grant.grantId).grant_json,
          ),
          grant,
        );
        if (priorGrant) assert.deepEqual(grant, priorGrant);
        else priorGrant = grant;
        return deliver
          ? { kind: "absent", grant, evidenceId: "native-absence" }
          : { kind: "unknown" };
      },
    };
    const evict = () =>
      storage.reconcileLocalReplicaEviction(
        owner,
        versionId,
        local.replicaId,
        port,
      );
    assert.equal(await evict(), false);
    assert.equal(qualifications, 1);
    assert.equal(removals, 0);
    qualified = true;
    await driver.batchTransaction(
      storage.pinSelectionStatements(owner, "active-ticket", selected),
    );
    assert.equal(await evict(), false);
    assert.equal(qualifications, 1);
    await driver.batchTransaction(
      storage.releasePinStatements(owner, "active-ticket"),
    );
    const content = {
      async read(_owner, _version, _request, sources) {
        assert.ok(
          sources.some((s) => s.replicas.some((r) => r.id === local.replicaId)),
        );
        return {
          kind: "file",
          metadata: {
            contentType: "application/octet-stream",
            contentLength: 10,
          },
          body: new ReadableStream({ pull() {} }),
        };
      },
    };
    const reader = new SQLiteCheckoutStorage(driver, content);
    const stream = await reader.read(owner, {
      resource: { kind: "version", versionId },
      kind: "file",
      path: "proof",
    });
    assert.equal(await evict(), false);
    assert.equal(qualifications, 1);
    await stream.body.cancel();
    assert.equal(await evict(), false);
    assert.equal(removals, 1);
    const sources = await storage.placementSources(owner, selected);
    assert.ok(
      !sources.some((s) => s.replicas.some((r) => r.id === local.replicaId)),
    );
    assert.ok(
      sources.some((s) => s.replicas.some((r) => r.id === target.replicaId)),
    );
    assert.equal((await storage.usage(owner)).retainedBytes, 10);
    assert.equal(
      (await storage.getVersion(owner, versionId)).versionId,
      versionId,
    );
    const restarted = new SQLiteCheckoutStorage(driver);
    deliver = true;
    assert.equal(
      await restarted.reconcileLocalReplicaEviction(
        owner,
        versionId,
        local.replicaId,
        port,
      ),
      true,
    );
    assert.equal(removals, 2);
    assert.equal((await restarted.usage(owner)).retainedBytes, 10);
    assert.ok(
      db
        .prepare(
          "SELECT 1 FROM checkout_storage_reclaimed_replicas WHERE owner_id=? AND replica_id=?",
        )
        .get(owner, local.replicaId),
    );
    for (const ref of (await restarted.listReferences(owner)).items)
      await restarted.release(
        owner,
        ref.referenceId,
        "release-" + ref.referenceId,
      );
    const claim = await restarted.claimReclaim(owner, versionId);
    assert.deepEqual(
      claim.replicas.map((r) => r.replicaId),
      [target.replicaId],
    );
  } finally {
    db.close();
  }
});

test("portable VM archives retain logical ancestry without representing it as a false Registry child", async () => {
  const { db, driver, storage } = fixture();
  try {
    const bindings = readFileSync(
      new URL("../src/checkout-storage-bindings.sql", import.meta.url),
      "utf8",
    );
    db.exec(
      bindings.match(
        /CREATE TABLE checkout_storage_return_confirmations \([\s\S]*?\);/,
      )[0],
    );
    const { prepareVmArchiveLineage, verifyVmArchiveLineage } = await import(
      "../dist/checkout-storage-vm-archive-lineage.js"
    );
    const owner = uuid(),
      initial = storage.prepareNew(owner, uuid(), {
        imageVersionId: uuid(),
        platform: { kind: "vm", os: "windows", architecture: "amd64" },
        digests: [digest("a")],
        workspaceSeeds: [{ name: "code", digests: ["blank:workspace"] }],
      });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: uuid(),
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const prep = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      false,
      0,
    );
    await driver.batchTransaction(prep.statements);
    const stopPointId = uuid(),
      runtimeIdentityId = uuid(),
      nodeId = uuid(),
      releaseAuthority = {
        backendKind: "hyperv",
        nodeId,
        nativeRuntimeNamespaceId: uuid(),
        identity: {
          installationId: uuid(),
          runtimeIdentityId,
          connectionRevisionId: uuid(),
          allocationId: fence.allocationId,
          generation: 1,
          operationId: uuid(),
          controlVersion: 2,
          purpose: "tenant",
        },
        saveFence: fence,
      };
    const disks = prep.plan.targets.map((t) => ({
      ...t,
      stopPointId,
      logicalBytes: 10,
      evidenceId: uuid(),
    }));
    const replicas = disks.map((d) => ({
      replicaId: d.replicaId,
      evidenceId: d.evidenceId,
      locationRef: "protected:" + d.replicaId,
      runtimeIdentityId,
      nodeId,
      roots: [],
      releaseAuthority,
    }));
    const saved = await storage.completeSave(
      owner,
      fence.operationId,
      { fence, stopPointId, disks },
      replicas,
    );
    db.prepare(
      "INSERT INTO checkout_storage_return_confirmations VALUES(?,?,?,?,?)",
    ).run(owner, fence.operationId, stopPointId, null, 2);
    const resolved = await storage.resolveEnvironmentDisks(owner, {
      checkout: { mode: "checkout", checkoutId: saved.checkoutId },
    });
    const content = await storage.placementSources(owner, {
      systemVersionId: resolved.system.versionId,
      workspaces: resolved.workspaces.map((w) => ({
        slotId: w.slotId,
        versionId: w.versionId,
        name: w.name,
      })),
    });
    const op = await storage.archive(
      owner,
      { kind: "checkout", checkoutId: saved.checkoutId },
      "native-vm",
    );
    const prepared = [];
    const targets = [];
    for (const [index, local] of replicas.entries()) {
      const source = content.find((s) =>
          s.replicas.some((r) => r.id === local.replicaId),
        ),
        version = source.version;
      const root = {
          source: "delta",
          digest: digest(index ? "d" : "b"),
          sizeBytes: 100,
        },
        member = {
          source: "delta",
          digest: digest(index ? "e" : "c"),
          sizeBytes: 10,
        };
      const target = {
        versionId: version.view.versionId,
        replicaId: uuid(),
        locationRef: "target",
        sourceRef: local.replicaId,
        root,
        objects: [root, member],
      };
      targets.push(target);
      prepared.push({
        ownerId: owner,
        operationId: op.id,
        versionId: target.versionId,
        targetReplicaId: target.replicaId,
        targetRef: target.locationRef,
        backendKind: "hyperv",
        sourceReplicaId: local.replicaId,
        sourceEvidenceId: local.evidenceId,
        locationRef: local.locationRef,
        authority: releaseAuthority,
        slot: disks[index].slot,
        parentVersionIds: version.view.parentVersionIds,
        originalDigests: version.digests,
        root,
        objects: target.objects,
      });
    }
    await assert.rejects(
      () => storage.bindArchiveQueue(owner, op.id, targets),
      /archive_closure_incomplete|blank_archive_parent_unverified/,
    );
    await assert.rejects(
      () =>
        prepareVmArchiveLineage(driver, {
          ...prepared[0],
          sourceEvidenceId: uuid(),
        }),
      /native_vm_archive_lineage_unconfirmed/,
    );
    for (const p of prepared) await prepareVmArchiveLineage(driver, p);
    await storage.bindArchiveQueue(owner, op.id, targets);
    const proof = (t) => ({
      operationId: op.id,
      replicaId: t.replicaId,
      root: t.root,
      objects: t.objects,
      verifiedAtMs: 2,
    });
    let work = await storage.claimArchiveQueue(Date.now(), 120000),
      target = targets.find((t) => t.replicaId === work.replicaId),
      p = prepared.find((p) => p.targetReplicaId === work.replicaId);
    await assert.rejects(
      () => storage.completeArchiveQueue(work, proof(target), Date.now()),
      /native_vm_archive_lineage_unconfirmed/,
    );
    await assert.rejects(
      () =>
        verifyVmArchiveLineage(driver, p, {
          ...proof(target),
          objects: [target.root],
        }),
      /native_vm_archive_lineage_unconfirmed/,
    );
    await verifyVmArchiveLineage(driver, p, proof(target));
    await verifyVmArchiveLineage(driver, p, {
      ...proof(target),
      verifiedAtMs: 3,
    });
    await storage.completeArchiveQueue(work, proof(target), Date.now());
    work = await storage.claimArchiveQueue(Date.now(), 120000);
    target = targets.find((t) => t.replicaId === work.replicaId);
    p = prepared.find((p) => p.targetReplicaId === work.replicaId);
    await verifyVmArchiveLineage(driver, p, proof(target));
    await storage.completeArchiveQueue(work, proof(target), Date.now());
    assert.equal((await storage.getOperation(owner, op.id)).state, "completed");
    for (const t of targets) {
      const r = db
        .prepare(
          "SELECT evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND id=?",
        )
        .get(owner, t.replicaId);
      assert.deepEqual(JSON.parse(r.evidence_json).objects, t.objects);
    }
  } finally {
    db.close();
  }
});

test("archive visibility follows exact original resource and unavailable service never queues", async () => {
  const { db, driver, storage } = fixture();
  try {
    const owner = uuid(),
      other = uuid();
    const prepare = (o) =>
      storage.prepareNew(o, uuid(), {
        imageVersionId: uuid(),
        platform: { kind: "container", os: "linux", architecture: "arm64" },
        digests: [digest("a")],
        workspaceSeeds: [],
      });
    const first = prepare(owner),
      second = prepare(other);
    await driver.batchTransaction(first.statements);
    await driver.batchTransaction(second.statements);
    const resource = {
      kind: "version",
      versionId: first.disks.systemVersionId,
    };
    assert.equal(await storage.archiveOperation(owner, resource), null);
    await assert.rejects(
      () => storage.archive(owner, resource, "unavailable", false),
      /archive_service_unavailable/,
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM checkout_storage_operations WHERE kind='archive'",
        )
        .get().n,
      0,
    );
    const [a, b] = await Promise.all([
      storage.archive(owner, resource, "one"),
      storage.archive(owner, resource, "two"),
    ]);
    assert.equal(a.id, b.id);
    assert.deepEqual(a.resource, resource);
    assert.equal((await storage.archiveOperation(owner, resource)).id, a.id);
    assert.equal(await storage.archiveOperation(other, resource), null);
    assert.equal(
      (await storage.archive(owner, resource, "one", false)).id,
      a.id,
    );
    assert.equal(
      (await storage.archive(owner, resource, "new-off", false)).id,
      a.id,
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM checkout_storage_operations WHERE kind='archive'",
        )
        .get().n,
      1,
    );
    await assert.rejects(
      () => storage.archive(other, resource, "foreign"),
      /not_found/,
    );
  } finally {
    db.close();
  }
});

test("Hyper-V cold native checkout recognizes exact terminal protected system chain without a Docker cache row", async () => {
  const { db, driver, storage } = fixture();
  try {
    const { SQLiteCheckoutPlacement } = await import(
      "../dist/checkout-placement.js"
    );
    const bindings = readFileSync(
      new URL("../src/checkout-storage-bindings.sql", import.meta.url),
      "utf8",
    );
    db.exec(
      bindings.match(
        /CREATE TABLE checkout_storage_return_confirmations \([\s\S]*?\);/,
      )[0],
    );
    db.exec(
      "ALTER TABLE installations ADD COLUMN installation_id TEXT; ALTER TABLE image_artifacts ADD COLUMN image_version_id TEXT; ALTER TABLE image_artifacts ADD COLUMN backend_kind TEXT; ALTER TABLE image_artifacts ADD COLUMN environment_kind TEXT; ALTER TABLE image_artifacts ADD COLUMN guest_os TEXT; ALTER TABLE image_artifacts ADD COLUMN architecture TEXT; CREATE TABLE nodes(id TEXT,runtime_identity_id TEXT,provider_connection_id TEXT); CREATE TABLE runtime_identities(id TEXT,backend_kind TEXT,native_id TEXT); CREATE TABLE provider_connections(id TEXT,enabled INTEGER,runtime_identity_id TEXT,current_revision_id TEXT); CREATE TABLE provider_connection_revisions(id TEXT,connection_id TEXT,verified_runtime_identity_id TEXT);",
    );
    const owner = uuid(),
      nodeId = uuid(),
      runtimeIdentityId = uuid(),
      namespace = uuid(),
      connectionId = uuid(),
      revisionId = uuid(),
      installationId = uuid(),
      imageVersionId = uuid(),
      artifactId = uuid(),
      artifactDigest = digest("a");
    db.prepare("UPDATE installations SET installation_id=?").run(
      installationId,
    );
    db.prepare("INSERT INTO image_artifacts VALUES(?,?,?,?,?,?,?,?)").run(
      artifactId,
      "sealed",
      artifactDigest,
      imageVersionId,
      "hyperv",
      "vm",
      "windows",
      "amd64",
    );
    db.prepare("INSERT INTO nodes VALUES(?,?,?)").run(
      nodeId,
      runtimeIdentityId,
      connectionId,
    );
    db.prepare("INSERT INTO runtime_identities VALUES(?,'hyperv',?)").run(
      runtimeIdentityId,
      namespace,
    );
    db.prepare("INSERT INTO provider_connections VALUES(?,1,?,?)").run(
      connectionId,
      runtimeIdentityId,
      revisionId,
    );
    db.prepare("INSERT INTO provider_connection_revisions VALUES(?,?,?)").run(
      revisionId,
      connectionId,
      runtimeIdentityId,
    );
    const initial = storage.prepareNew(owner, uuid(), {
      imageVersionId,
      platform: { kind: "vm", os: "windows", architecture: "amd64" },
      digests: [artifactDigest],
      workspaceSeeds: [],
    });
    await driver.batchTransaction(initial.statements);
    const fence = {
      operationId: uuid(),
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: uuid(),
      generation: 1,
      controlVersion: 2,
    };
    const prep = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      false,
      0,
    );
    await driver.batchTransaction(prep.statements);
    const stopPointId = uuid(),
      disk = {
        ...prep.plan.targets[0],
        stopPointId,
        logicalBytes: 10,
        evidenceId: uuid(),
      };
    const locationRef = "E:\\hitchlet\\child.vhdx",
      base = {
        path: "E:\\hitchlet\\mother.vhdx",
        digest: digest("b"),
        dataWriteGuid: uuid(),
      },
      head = { path: locationRef, digest: digest("c"), dataWriteGuid: uuid() };
    const authority = {
      backendKind: "hyperv",
      nodeId,
      nativeRuntimeNamespaceId: namespace,
      identity: {
        installationId,
        runtimeIdentityId,
        connectionRevisionId: revisionId,
        allocationId: fence.allocationId,
        generation: 1,
        operationId: uuid(),
        controlVersion: 2,
        purpose: "tenant",
      },
      saveFence: fence,
    };
    const local = {
      replicaId: disk.replicaId,
      evidenceId: disk.evidenceId,
      locationRef,
      runtimeIdentityId,
      nodeId,
      roots: [],
      releaseAuthority: authority,
      nativeRuntimeNamespaceId: namespace,
      nativeReceipt: {
        replicaId: disk.replicaId,
        locationRef,
        digest: head.digest,
        parentDigest: base.digest,
        layers: [base, head],
      },
    };
    const saved = await storage.completeSave(
      owner,
      fence.operationId,
      { fence, stopPointId, disks: [disk] },
      [local],
    );
    const selection = await storage.resolveEnvironmentDisks(owner, {
      checkout: { mode: "checkout", checkoutId: saved.checkoutId },
    });
    const provider = {
      registrationId: uuid(),
      engineId: nodeId,
      runtimeIdentityId,
      connectionRevisionId: revisionId,
      identityAuthorityId: installationId,
      capabilities: [
        {
          capabilityId: uuid(),
          evidenceId: uuid(),
          verifiedAtMs: 1,
          kind: "vm",
          architecture: "amd64",
          guestOs: "windows",
          accelerators: [],
          network: {
            isolation: "trusted",
            enforcePolicy: false,
            managedProject: false,
          },
          storage: { workspaceSlotCount: 0, saveAtStopPoint: true },
          executionCheckpoint: "none",
        },
      ],
    };
    const candidate = {
      nodeId,
      runtimeIdentityId,
      connectionRevisionId: revisionId,
      executionMode: "hyperv",
      artifact: { id: artifactId, guestOs: "windows", architecture: "amd64" },
      capabilities: { checkoutProviderRegistration: provider },
      imageCached: false,
    };
    const contract = {
      kind: "vm",
      resources: { accelerators: [] },
      checkout: { mode: "checkout", checkoutId: saved.checkoutId },
    };
    const placement = new SQLiteCheckoutPlacement(driver, storage),
      network = { mode: "trusted_nat" };
    const observe = () =>
      placement.observe({
        consumerId: owner,
        candidate,
        contract,
        disks: selection,
        network,
      });
    assert.equal((await observe()).disk.kind, "waiting");
    db.prepare(
      "INSERT INTO checkout_storage_return_confirmations VALUES(?,?,?,?,?)",
    ).run(owner, fence.operationId, stopPointId, null, 2);
    assert.equal((await observe()).disk.kind, "ready");
    assert.equal(
      (
        await placement.observe({
          consumerId: owner,
          candidate: { ...candidate, executionMode: "docker" },
          contract,
          disks: selection,
          network,
        })
      ).disk.kind,
      "waiting",
    );
    db.prepare("UPDATE image_artifacts SET content_digest=? WHERE id=?").run(
      digest("f"),
      artifactId,
    );
    assert.equal((await observe()).disk.kind, "waiting");
    db.prepare("UPDATE image_artifacts SET content_digest=? WHERE id=?").run(
      artifactDigest,
      artifactId,
    );
    db.prepare("UPDATE runtime_identities SET native_id=? WHERE id=?").run(
      uuid(),
      runtimeIdentityId,
    );
    assert.equal((await observe()).disk.kind, "waiting");
  } finally {
    db.close();
  }
});
