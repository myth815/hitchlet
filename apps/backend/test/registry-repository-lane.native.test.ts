import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import {
  RegistryRepositoryLane,
  registryRepositoryIdentity,
} from "../src/bootstrap/providers/runtime/registry-repository-lane.js";
import { RegistryDeleteIntents } from "../src/bootstrap/providers/runtime/registry-delete-intents.js";
import {
  RegistryManifestReclaim,
  type RegistryReclaimGrant,
} from "../src/bootstrap/providers/runtime/registry-manifest-reclaim.js";
import { heldRegistryBody } from "../src/bootstrap/providers/runtime/registry-checkout-content.js";

const target = {
  origin: "https://registry.example",
  repository: "hitchlet-private/delta",
  credential: { username: "test", password: "fixture" },
};
const grant: RegistryReclaimGrant = {
  ownerId: "owner",
  versionId: "version",
  claimId: "claim",
  replicaId: "replica",
  grantId: "grant",
  targetRef: "target",
  root: { source: "delta", digest: "sha256:" + "a".repeat(64), sizeBytes: 100 },
  physicalId: registryRepositoryIdentity(target),
};
const tag = "pin-" + grant.root.digest.slice(7);
const json = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );
const headers = { "Docker-Distribution-API-Version": "registry/2.0" };
it("holds owner export stream and concurrent ordinary writers; exclusive delete waits all and unrelated repository runs independently", async () => {
  const lane = new RegistryRepositoryLane(),
    release = await lane.acquire([grant.physicalId]);
  const body = heldRegistryBody(new ReadableStream({ pull() {} }), release);
  const ordinary = await lane.acquire([grant.physicalId]); // shared, not serial.
  let deleted = false,
    later = false,
    unrelated = false;
  const done = lane.run([grant.physicalId], async () => {
    deleted = true;
  });
  const after = lane.use([grant.physicalId], async () => {
    later = true;
  });
  await lane.use(["other"], async () => {
    unrelated = true;
  });
  expect(unrelated).toBe(true);
  expect(deleted).toBe(false);
  expect(later).toBe(false);
  ordinary();
  await Promise.resolve();
  expect(deleted).toBe(false);
  await body.cancel();
  await Promise.all([done, after]);
  expect(deleted && later).toBe(true);
});
it("native SQLite uncertain DELETE survives new lane, blocks same physical publisher/restore/read, never repeats destructive effect and clears only after original proof", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-registry-lane-"));
  let db = await openStorage(dir);
  let deletions = 0,
    present = true,
    readbackUnavailable = false;
  const fetcher: typeof fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === "DELETE") {
      deletions++;
      present = false;
      readbackUnavailable = true;
      throw Error("lost acknowledgement");
    }
    if (readbackUnavailable) return new Response(null, { status: 503 });
    if (path.includes("/tags/list"))
      return Response.json(
        { name: target.repository, tags: [tag] },
        { headers },
      );
    if (!present)
      return init?.method === "HEAD"
        ? new Response(null, { status: 404, headers })
        : Response.json(
            { errors: [{ code: "MANIFEST_UNKNOWN" }] },
            { status: 404, headers },
          );
    return new Response(null, {
      headers: {
        ...headers,
        "Docker-Content-Digest": grant.root.digest,
        "Content-Type": "application/vnd.oci.image.manifest.v1+json",
        "Content-Length": "100",
      },
    });
  };
  try {
    // Private v11 source checkout plus the proposed v12 DDL; on joint v12 no creation needed.
    const table = await db.get(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='checkout_storage_registry_delete_intents'",
    );
    if (!table) {
      const schema = await readFile(
        new URL(
          "../../../packages/sqlite/src/checkout-storage-registry-delete-intents.sql",
          import.meta.url,
        ),
        "utf8",
      );
      for (const sql of schema
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean))
        await db.run(sql);
    }
    await db.run(
      "INSERT INTO checkout_storage_versions(owner_id,id,kind,view_json,digests_json,charged_bytes) VALUES(?,?,'system','{}','[]',10)",
      [grant.ownerId, grant.versionId],
    );
    await db.run(
      "INSERT INTO checkout_storage_replicas(owner_id,id,version_id,kind,location_ref,evidence_json) VALUES(?,?,?,'registry',?,'{}')",
      [grant.ownerId, grant.replicaId, grant.versionId, grant.targetRef],
    );
    await db.run(
      "INSERT INTO checkout_storage_reclaim_claims(owner_id,version_id,id,plan_json) VALUES(?,?,?,'{}')",
      [grant.ownerId, grant.versionId, grant.claimId],
    );
    await db.run(
      "INSERT INTO checkout_storage_registry_reclaim_grants(owner_id,version_id,replica_id,claim_id,grant_id,physical_id,digest,grant_json) VALUES(?,?,?,?,?,?,?,?)",
      [
        grant.ownerId,
        grant.versionId,
        grant.replicaId,
        grant.claimId,
        grant.grantId,
        grant.physicalId,
        grant.root.digest,
        json(grant),
      ],
    );
    const make = () => {
      const intents = new RegistryDeleteIntents(db),
        lane = new RegistryRepositoryLane((keys) =>
          intents.assertAvailable(keys),
        );
      const adapter = new RegistryManifestReclaim(
        {
          resolveTarget: async () => ({
            ...target,
            reclaim: {
              lane,
              pinTag: () => tag,
              beginDelete: (g) => intents.begin(g),
              rejectDelete: (g) => intents.reject(g),
              holdAbsence: (g) => intents.holdAbsence(g),
            },
          }),
          resolveCatalog: async () => undefined,
        },
        fetcher,
      );
      return { intents, lane, adapter };
    };
    let { lane, adapter } = make();
    const first = await adapter.reconcile(grant, async () => true);
    expect(first.kind).toBe("pending");
    expect(deletions).toBe(1);
    await expect(
      lane.use([grant.physicalId], async () => {}),
    ).rejects.toMatchObject({ code: "storage_unavailable" });
    // Reopen real ledger; old transport is gone, durable intent remains.
    await db.close();
    db = await openStorage(dir);
    ({ lane, adapter } = make());
    readbackUnavailable = false;
    await expect(
      lane.use([grant.physicalId], async () => {}),
    ).rejects.toMatchObject({ code: "storage_unavailable" });
    // HEAD reports still present on ambiguous delivery: no second DELETE.
    present = true;
    expect((await adapter.reconcile(grant, async () => true)).kind).toBe(
      "pending",
    );
    expect(deletions).toBe(1);
    present = false;
    const receipt = await adapter.reconcile(grant, async () => true);
    expect(receipt.kind).toBe("absent");
    expect(deletions).toBe(1);
    await expect(
      lane.use([grant.physicalId], async () => {}),
    ).rejects.toMatchObject({ code: "storage_unavailable" });
    await db.run(
      "UPDATE checkout_storage_registry_reclaim_grants SET proof_json=? WHERE owner_id=? AND grant_id=?",
      [JSON.stringify(receipt), grant.ownerId, grant.grantId],
    );
    await expect(
      lane.use([grant.physicalId], async () => "allowed"),
    ).resolves.toBe("allowed");
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
