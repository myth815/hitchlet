import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { win32 } from "node:path";
import { readFileSync } from "node:fs";
import { createHash, randomUUID as uuid } from "node:crypto";
import {
  vmStageCapacityClaimId,
  retainedVmStageClaimSql,
} from "../dist/checkout-storage-stage-capacity.js";
import { SQLiteCheckoutStaging } from "../dist/checkout-storage-staging.js";
const hash = (x) => createHash("sha256").update(x).digest("hex");
const digest = (x) => "sha256:" + x.repeat(64);
for (const [backend, headroom] of [
  ["docker", true],
  ["tart", true],
  ["tart", false],
  ["hyperv", true],
])
  test(
    backend +
      (headroom ? "" : " no-headroom") +
      " exact Registry stage intent and actual receiver ACK are additive, allocation-scoped and never alter logical charge",
    async () => {
      const raw = new Database(":memory:");
      raw.pragma("foreign_keys=ON");
      try {
        for (const file of [
          "checkout-storage.sql",
          "checkout-storage-registry-reclaim.sql",
          "checkout-storage-staging.sql",
        ])
          raw.exec(
            readFileSync(new URL("../src/" + file, import.meta.url), "utf8"),
          );
        raw.exec(`CREATE TABLE allocations(id TEXT PRIMARY KEY,ticket_id TEXT,generation INTEGER,control_version INTEGER,purpose TEXT,desired_state TEXT,runtime_identity_id TEXT,node_id TEXT,cleanup_status TEXT DEFAULT 'pending',observed_state TEXT DEFAULT 'present');
 CREATE TABLE operations(id TEXT PRIMARY KEY,allocation_id TEXT,installation_id TEXT,controller_epoch INTEGER,connection_revision_id TEXT,generation INTEGER,control_version INTEGER,state TEXT,owner_token TEXT,locked_until_ms INTEGER,kind TEXT,runtime_identity_id TEXT,CHECK ((installation_id IS NOT NULL)+(allocation_id IS NOT NULL)=1));
 CREATE TABLE checkout_storage_ticket_bindings(ticket_id TEXT,owner_id TEXT,allocation_id TEXT,provision_operation_id TEXT,binding_json TEXT);
 CREATE TABLE installations(singleton INTEGER,installation_id TEXT,controller_epoch INTEGER);
 CREATE TABLE nodes(id TEXT,runtime_identity_id TEXT,provider_connection_id TEXT,pool_id TEXT);
 CREATE TABLE capacity_pools(id TEXT PRIMARY KEY,total_scratch_mib INTEGER,system_scratch_mib INTEGER,version INTEGER,updated_at_ms INTEGER);
 CREATE TABLE capacity_claims(id TEXT PRIMARY KEY,allocation_id TEXT,pool_id TEXT,component TEXT,state TEXT,cpu_millis INTEGER,memory_mib INTEGER,scratch_mib INTEGER,version INTEGER,created_at_ms INTEGER,updated_at_ms INTEGER,released_at_ms INTEGER,release_evidence_ref TEXT);
 CREATE UNIQUE INDEX capacity_component ON capacity_claims(allocation_id,pool_id,component) WHERE state<>'released';
 CREATE TABLE runtime_identities(id TEXT,backend_kind TEXT,native_id TEXT,engine_storage_json TEXT);
 CREATE TABLE provider_connections(id TEXT,current_revision_id TEXT,enabled INTEGER,runtime_identity_id TEXT);`);
        const i = {
          installationId: uuid(),
          allocationId: uuid(),
          generation: 1,
          controlVersion: 1,
          runtimeIdentityId: uuid(),
          connectionRevisionId: uuid(),
          operationId: uuid(),
          purpose: "tenant",
        };
        const owner = uuid(),
          node = uuid(),
          engine = "real-engine",
          ticket = uuid(),
          connection = uuid(),
          path = backend === "hyperv" ? "E:\\Hitchlet" : "/var/lib/hitchlet",
          versionId = uuid(),
          sourceReplicaId = uuid(),
          target = uuid(),
          replicaId = uuid(),
          imageVersionId = uuid(),
          archive = uuid();
        const declared =
            backend === "tart" ? 20000131351 : backend === "docker" ? 50 : 100,
          physical = backend === "tart" ? 20001378304 : 100,
          declaredMiB = Math.ceil(declared / 1048576),
          physicalMiB = Math.ceil(physical / 1048576);
        const root = { source: "delta", digest: digest("a"), sizeBytes: 100 },
          sourceProof = {
            operationId: archive,
            replicaId: sourceReplicaId,
            root,
            objects: [
              root,
              { source: "delta", digest: digest("b"), sizeBytes: declared },
              { source: "delta", digest: digest("c"), sizeBytes: 75 },
            ],
            verifiedAtMs: 1,
          };
        const source = {
          versionId,
          replicaId: sourceReplicaId,
          targetRef: target,
          proof: sourceProof,
        };
        raw
          .prepare("INSERT INTO installations VALUES(1,?,1)")
          .run(i.installationId);
        raw
          .prepare(
            "INSERT INTO allocations(id,ticket_id,generation,control_version,purpose,desired_state,runtime_identity_id,node_id) VALUES(?,?,1,1,'tenant','present',?,?)",
          )
          .run(i.allocationId, ticket, i.runtimeIdentityId, node);
        raw
          .prepare(
            "INSERT INTO operations VALUES(?,?,?,1,?,1,1,'running','token',9999,'allocation.provision',?)",
          )
          .run(
            i.operationId,
            i.allocationId,
            null,
            i.connectionRevisionId,
            i.runtimeIdentityId,
          );
        raw
          .prepare(
            "INSERT INTO checkout_storage_ticket_bindings VALUES(?,?,?,?,?)",
          )
          .run(
            ticket,
            owner,
            i.allocationId,
            i.operationId,
            JSON.stringify({ registrySources: [source] }),
          );
        const pool = uuid();
        raw
          .prepare("INSERT INTO nodes VALUES(?,?,?,?)")
          .run(node, i.runtimeIdentityId, connection, pool);
        raw.prepare("INSERT INTO capacity_pools VALUES(?,10,1,1,0)").run(pool);
        raw
          .prepare(
            "INSERT INTO capacity_claims VALUES(?,?,?,'combined','reserved',1,1,2,1,0,0,NULL,NULL)",
          )
          .run(uuid(), i.allocationId, pool);
        raw
          .prepare("INSERT INTO runtime_identities VALUES(?,?,?,?)")
          .run(
            i.runtimeIdentityId,
            backend,
            engine,
            JSON.stringify({ kind: "local", path }),
          );
        raw
          .prepare("INSERT INTO provider_connections VALUES(?,?,1,?)")
          .run(connection, i.connectionRevisionId, i.runtimeIdentityId);
        raw
          .prepare(
            "INSERT INTO checkout_storage_versions VALUES(?,?,'system',NULL,?,NULL,'[]',100)",
          )
          .run(
            owner,
            versionId,
            JSON.stringify({
              kind: "system",
              versionId,
              imageVersionId,
              parentVersionIds: [],
              logicalBytes: 100,
              createdAt: new Date(0).toISOString(),
            }),
          );
        raw
          .prepare(
            "INSERT INTO checkout_storage_replicas VALUES(?,?,?,'registry',?,?)",
          )
          .run(
            owner,
            sourceReplicaId,
            versionId,
            target,
            JSON.stringify(sourceProof),
          );
        const db = {
          async get(q, v = []) {
            return raw.prepare(q).get(...v);
          },
          async all(q, v = []) {
            return raw.prepare(q).all(...v);
          },
          async run(q, v = []) {
            const r = raw.prepare(q).run(...v);
            return { changes: BigInt(r.changes) };
          },
          async batchTransaction(ss) {
            return raw
              .transaction((list) =>
                list.map((s) => {
                  const r = raw.prepare(s.sql).run(...s.params);
                  if (
                    s.expectChanges !== undefined &&
                    r.changes !== s.expectChanges
                  )
                    throw new Error("cas");
                  return r;
                }),
              )
              .immediate(ss);
          },
        };
        const ledger = new SQLiteCheckoutStaging(db, () => 1000);
        const authority = {
          identity: i,
          ownerId: owner,
          nodeId: node,
          engineId: engine,
          revisionId: i.connectionRevisionId,
          backingPathDigest: "sha256:" + hash(path),
        };
        const common = {
          versionId,
          replicaId,
          sourceReplicaId,
          sourceTargetRef: target,
          sourceProof,
          kind: "system",
          parentVersionIds: [],
        };
        const layerName = "layer-0000-" + uuid().replaceAll("-", "") + ".vhdx";
        const vmRequest = {
          nativeRuntimeNamespaceId: engine,
          selection: {
            identity: i,
            ownerId: owner,
            versionId,
            replicaId,
            sourceReplicaId,
            root,
            slot: { kind: "system" },
            parentVersionIds: [],
            members: [
              {
                name: backend === "hyperv" ? layerName : "disk.img",
                digest: digest("b"),
                sizeBytes: declared,
              },
            ],
            backingPathDigest: authority.backingPathDigest,
            format: backend === "hyperv" ? "vhdx" : "raw-disk",
          },
        };
        const replica =
          backend === "docker"
            ? {
                ...common,
                expectedImageIds: [digest("b"), digest("c")],
                locationRef: "docker-image:" + digest("b"),
              }
            : {
                ...common,
                backendKind: backend,
                nativeRequest: vmRequest,
                locationRef:
                  backend === "hyperv"
                    ? win32.join(
                        path,
                        ".hitchlet-hyperv-registry",
                        i.allocationId,
                        replicaId,
                        layerName,
                      )
                    : "tart-archive:" + engine + ":" + replicaId,
              };
        const prepared = { ...authority, replica };
        const evidenceIdStage = uuid(),
          nativeIdentity = digest("c"),
          layer = {
            path: replica.locationRef,
            digest: nativeIdentity,
            dataWriteGuid: uuid(),
          };
        const receipt = {
          ...replica,
          locationRef:
            backend === "docker"
              ? "docker-image:" + digest("c")
              : replica.locationRef,
          chargedBytes: physical,
          evidenceId: evidenceIdStage,
          nativeIdentity,
          ...(backend === "hyperv" && {
            nativeReceipt: {
              status: "staged",
              replicaId,
              locationRef: replica.locationRef,
              chargedBytes: 100,
              evidenceId: evidenceIdStage,
              nativeIdentity,
              layers: [layer],
            },
          }),
        };
        await assert.rejects(
          () =>
            ledger.recordStagedReplicas({ ...authority, replicas: [receipt] }),
          /authority_mismatch/,
        );
        await assert.rejects(
          () => ledger.prepareStagedReplica({ ...prepared, ownerId: uuid() }),
          /authority_mismatch/,
        );
        if (backend === "tart")
          await assert.rejects(
            () =>
              ledger.prepareStagedReplica({
                ...prepared,
                replica: {
                  ...replica,
                  nativeRequest: {
                    ...vmRequest,
                    selection: {
                      ...vmRequest.selection,
                      members: [
                        {
                          name: "disk.img",
                          digest: digest("d"),
                          sizeBytes: 50,
                        },
                      ],
                    },
                  },
                },
              }),
            /authority_mismatch/,
          );
        if (backend !== "docker") {
          raw
            .prepare("UPDATE capacity_pools SET total_scratch_mib=3 WHERE id=?")
            .run(pool);
          await assert.rejects(() => ledger.prepareStagedReplica(prepared));
          assert.equal(
            raw
              .prepare(
                "SELECT count(*) n FROM checkout_storage_staged_replicas",
              )
              .get().n,
            0,
          );
          assert.equal(
            raw
              .prepare(
                "SELECT count(*) n FROM capacity_claims WHERE component='storage'",
              )
              .get().n,
            0,
          );
          raw
            .prepare("UPDATE capacity_pools SET total_scratch_mib=? WHERE id=?")
            .run(
              backend === "tart"
                ? (headroom ? physicalMiB : declaredMiB) + 3
                : 10,
              pool,
            );
        }
        await ledger.prepareStagedReplica(prepared);
        await ledger.prepareStagedReplica(prepared);
        if (backend !== "docker") {
          const c = raw
            .prepare("SELECT state,scratch_mib FROM capacity_claims WHERE id=?")
            .get(vmStageCapacityClaimId(i));
          assert.deepEqual(c, { state: "committed", scratch_mib: declaredMiB });
          await assert.rejects(
            () =>
              ledger.recordStagedReplicas({
                ...authority,
                replicas: [{ ...receipt, chargedBytes: -1 }],
              }),
            /authority_mismatch/,
          );
        }
        assert.deepEqual(await ledger.readStagedReplicas(i), []);
        await assert.rejects(
          () =>
            ledger.prepareStagedReplica({
              ...prepared,
              replica: { ...replica, sourceTargetRef: uuid() },
            }),
          /authority_mismatch/,
        );
        await assert.rejects(
          () =>
            ledger.recordStagedReplicas({
              ...authority,
              replicas: [
                {
                  ...receipt,
                  nativeIdentity: digest("d"),
                  locationRef: "docker-image:" + digest("d"),
                },
              ],
            }),
          /authority_mismatch/,
        );
        if (backend === "tart" && !headroom) {
          // Real APFS result: exact 20,000,131,351 transferred bytes occupied 20,001,378,304 physical bytes.
          assert.equal(physical - declared, 1246953);
          await assert.rejects(
            () =>
              ledger.recordStagedReplicas({
                ...authority,
                replicas: [receipt],
              }),
            /checkout_staging_capacity_pending/,
          );
          assert.deepEqual(await ledger.readStagedReplicas(i), [receipt]);
          assert.deepEqual(
            raw
              .prepare(
                "SELECT state,scratch_mib FROM capacity_claims WHERE id=?",
              )
              .get(vmStageCapacityClaimId(i)),
            { state: "quarantined", scratch_mib: physicalMiB },
          );
          await assert.rejects(() => ledger.requireVmStageCapacity(i));
          assert.equal(
            raw
              .prepare("SELECT scratch_mib FROM capacity_claims WHERE id=?")
              .get(vmStageCapacityClaimId(i)).scratch_mib,
            physicalMiB,
          );
          raw
            .prepare("UPDATE capacity_pools SET total_scratch_mib=? WHERE id=?")
            .run(physicalMiB + 3, pool);
          await ledger.requireVmStageCapacity(i);
          assert.deepEqual(
            raw
              .prepare(
                "SELECT state,scratch_mib FROM capacity_claims WHERE id=?",
              )
              .get(vmStageCapacityClaimId(i)),
            { state: "committed", scratch_mib: physicalMiB },
          );
        }
        await ledger.recordStagedReplicas({
          ...authority,
          replicas: [receipt],
        });
        await ledger.recordStagedReplicas({
          ...authority,
          replicas: [receipt],
        });
        if (backend !== "docker")
          assert.deepEqual(
            raw
              .prepare(
                "SELECT state,scratch_mib FROM capacity_claims WHERE id=?",
              )
              .get(vmStageCapacityClaimId(i)),
            { state: "committed", scratch_mib: physicalMiB },
          );
        assert.deepEqual(await ledger.readStagedReplicas(i), [receipt]);
        assert.deepEqual(
          await ledger.readStagedReplicas({ ...i, allocationId: uuid() }),
          [],
        );
        assert.deepEqual(
          await ledger.readStagedReplicas({ ...i, generation: 2 }),
          [],
        );
        await assert.rejects(
          () =>
            ledger.recordStagedReplicas({
              ...authority,
              replicas: [{ ...receipt, evidenceId: uuid() }],
            }),
          /authority_mismatch/,
        );
        assert.equal(
          raw
            .prepare("SELECT charged_bytes FROM checkout_storage_versions")
            .get().charged_bytes,
          100,
        );
        assert.equal(
          raw.prepare("SELECT COUNT(*) n FROM checkout_storage_replicas").get()
            .n,
          1,
        );
        if (backend !== "docker")
          raw
            .prepare(
              "UPDATE capacity_claims SET state='quarantined' WHERE id=?",
            )
            .run(vmStageCapacityClaimId(i));
        const cleanupOperationId = uuid(),
          ownerToken = "cleanup-token",
          evidenceId = uuid();
        raw
          .prepare(
            "UPDATE allocations SET control_version=2,desired_state='absent' WHERE id=?",
          )
          .run(i.allocationId);
        raw
          .prepare(
            "INSERT INTO operations VALUES(?,?,?,1,?,1,2,'running',?,9999,'allocation.cleanup',?)",
          )
          .run(
            cleanupOperationId,
            i.allocationId,
            null,
            i.connectionRevisionId,
            ownerToken,
            i.runtimeIdentityId,
          );
        const cleanup = {
          identity: { ...i, controlVersion: 2 },
          cleanupOperationId,
          ownerToken,
          replicaId,
          locationRef: replica.locationRef,
          evidenceId,
          kind: "absent",
        };
        assert.equal(
          (await ledger.readStageCleanup(cleanup.identity))[0].cleaned,
          false,
        );
        await assert.rejects(
          () => ledger.recordStageCleanup({ ...cleanup, ownerToken: "wrong" }),
          /authority_mismatch|cas/,
        );
        if (backend === "hyperv") {
          const bindings = readFileSync(
            new URL("../src/checkout-storage-bindings.sql", import.meta.url),
            "utf8",
          );
          raw.exec(
            bindings.match(
              /CREATE TABLE checkout_storage_return_confirmations \([\s\S]*?\);/,
            )[0],
          );
          assert.equal(
            await ledger.retainHyperVStageDependency(cleanup),
            false,
          );
          const childVersionId = uuid(),
            childReplicaId = uuid(),
            saveId = uuid(),
            stopPointId = uuid(),
            childEvidenceId = uuid(),
            childPath = win32.join(path, "protected", childReplicaId + ".vhdx");
          const fence = {
            allocationId: i.allocationId,
            generation: i.generation,
            operationId: saveId,
            ticketId: ticket,
            leaseId: uuid(),
            controlVersion: 2,
          };
          const childNative = {
            replicaId: childReplicaId,
            locationRef: childPath,
            slotId: uuid(),
            digest: digest("d"),
            layers: [
              layer,
              { path: childPath, digest: digest("d"), dataWriteGuid: uuid() },
            ],
          };
          const childEvidence = {
            replicaId: childReplicaId,
            locationRef: childPath,
            evidenceId: childEvidenceId,
            nativeReceipt: childNative,
            releaseAuthority: {
              backendKind: "hyperv",
              nodeId: node,
              nativeRuntimeNamespaceId: engine,
              identity: { ...i, controlVersion: 2 },
              saveFence: fence,
            },
          };
          raw
            .prepare(
              "INSERT INTO checkout_storage_versions VALUES(?,?,'system',NULL,?,NULL,'[]',20)",
            )
            .run(
              owner,
              childVersionId,
              JSON.stringify({
                kind: "system",
                versionId: childVersionId,
                imageVersionId,
                parentVersionIds: [versionId],
                logicalBytes: 20,
                createdAt: new Date(0).toISOString(),
              }),
            );
          raw
            .prepare("INSERT INTO checkout_storage_parents VALUES(?,?,?)")
            .run(owner, childVersionId, versionId);
          raw
            .prepare(
              "INSERT INTO checkout_storage_replicas VALUES(?,?,?,'local',?,?)",
            )
            .run(
              owner,
              childReplicaId,
              childVersionId,
              childPath,
              JSON.stringify(childEvidence),
            );
          raw
            .prepare(
              "INSERT INTO checkout_storage_operations(owner_id,id,kind,idempotency_key,request_json,state,updated_at,plan_json,receipt_json) VALUES(?,?,'save','save','{}','completed','now',?,?)",
            )
            .run(
              owner,
              saveId,
              JSON.stringify({ fence }),
              JSON.stringify({ stopPointId }),
            );
          raw
            .prepare(
              "INSERT INTO checkout_storage_return_confirmations VALUES(?,?,?,?,NULL)",
            )
            .run(
              owner,
              saveId,
              stopPointId,
              JSON.stringify({
                verifiedAtMs: 1,
                destructionReceipts: [{ kind: "absent" }],
              }),
            );
          await assert.rejects(
            () =>
              ledger.retainHyperVStageDependency({
                ...cleanup,
                ownerToken: "wrong",
              }),
            /authority_mismatch/,
          );
          assert.equal(await ledger.retainHyperVStageDependency(cleanup), true);
          assert.equal(await ledger.retainHyperVStageDependency(cleanup), true);
          const retained = JSON.parse(
            raw
              .prepare(
                "SELECT cleanup_json FROM checkout_storage_staged_replicas",
              )
              .get().cleanup_json,
          );
          assert.equal(retained.kind, "retained");
          assert.equal(retained.heldBytes, 100);
          assert.equal(retained.childReplicaId, childReplicaId);
          assert.equal(retained.capacityClaimId, vmStageCapacityClaimId(i));
          raw
            .prepare(
              `UPDATE capacity_claims SET state='released',released_at_ms=2 WHERE allocation_id=? AND state<>'released' AND NOT ${retainedVmStageClaimSql("capacity_claims")}`,
            )
            .run(i.allocationId);
          assert.deepEqual(
            raw
              .prepare(
                "SELECT component,state,scratch_mib FROM capacity_claims ORDER BY component",
              )
              .all(),
            [
              { component: "combined", state: "released", scratch_mib: 2 },
              { component: "storage", state: "quarantined", scratch_mib: 1 },
            ],
          );
          assert.deepEqual(await ledger.pendingRetainedStageReclaims(), []);
          raw
            .prepare(
              "UPDATE allocations SET cleanup_status='complete',observed_state='absent'",
            )
            .run();
          raw
            .prepare(
              "UPDATE checkout_storage_return_confirmations SET released_at_ms=2",
            )
            .run();
          assert.deepEqual(await ledger.pendingRetainedStageReclaims(), []);
          const grantId = uuid();
          raw
            .prepare(
              "INSERT INTO checkout_storage_native_reclaim_grants VALUES(?,'version',?,?,?,'{}',NULL)",
            )
            .run(owner, childVersionId, childReplicaId, grantId);
          assert.deepEqual(await ledger.pendingRetainedStageReclaims(), []);
          raw
            .prepare(
              "UPDATE checkout_storage_native_reclaim_grants SET proof_json=?",
            )
            .run(JSON.stringify({ kind: "absent", evidenceId: uuid() }));
          const [pending] = await ledger.pendingRetainedStageReclaims();
          assert.equal(pending.dependency.childReplicaId, childReplicaId);
          await ledger.completeRetainedStageReclaim(pending, evidenceId);
          await ledger.completeRetainedStageReclaim(pending, evidenceId);
          assert.deepEqual(await ledger.pendingRetainedStageReclaims(), []);
          assert.equal(
            JSON.parse(
              raw
                .prepare(
                  "SELECT cleanup_json FROM checkout_storage_staged_replicas",
                )
                .get().cleanup_json,
            ).kind,
            "absent",
          );
        } else {
          await ledger.recordStageCleanup(cleanup);
          await ledger.recordStageCleanup(cleanup);
        }
        if (backend !== "docker")
          assert.deepEqual(
            raw
              .prepare(
                "SELECT state,scratch_mib,release_evidence_ref FROM capacity_claims WHERE id=?",
              )
              .get(vmStageCapacityClaimId(i)),
            {
              state: "released",
              scratch_mib: 0,
              release_evidence_ref: evidenceId,
            },
          );
        assert.equal(
          (await ledger.readStageCleanup(cleanup.identity))[0].cleaned,
          true,
        );
        assert.deepEqual(await ledger.readStagedReplicas(i), []);
        assert.equal(
          raw
            .prepare(
              "SELECT charged_bytes FROM checkout_storage_versions WHERE id=?",
            )
            .get(versionId).charged_bytes,
          100,
        );
      } finally {
        raw.close();
      }
    },
  );
