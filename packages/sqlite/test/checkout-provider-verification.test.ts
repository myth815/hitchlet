import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import {
  InventoryCheckoutProviderVerification,
  type CheckoutProviderVerificationChallenge,
  type NativeCheckoutVerification,
} from "@hitchlet/inventory";
import type {
  CapturePlan,
  StoppedCheckoutProof,
} from "@hitchlet/contracts/internal";
import { initializeSimulatorLedger } from "../src/administration/initialize-ledger.js";
import { SQLiteCheckoutProviderVerificationStore } from "@hitchlet/sqlite/inventory";

const guid = randomUUID;
const fence = () => ({
  operationId: guid(),
  ticketId: guid(),
  leaseId: guid(),
  allocationId: guid(),
  generation: 1,
  controlVersion: 1,
});

/** Disposable native filesystem smoke only in the explicitly isolated Simulator ledger.
 * Physical providers must independently exercise and attest their own complete combination. */
async function verifyDisposable(
  challenge: CheckoutProviderVerificationChallenge,
  directory: string,
): Promise<NativeCheckoutVerification> {
  const plan: CapturePlan = {
    fence: fence(),
    checkoutId: guid(),
    retainExecution: false,
    targets: [
      { slot: { kind: "system" }, parentVersionId: guid(), replicaId: guid() },
      {
        slot: { kind: "workspace", slotId: guid() },
        parentVersionId: guid(),
        replicaId: guid(),
      },
    ],
  };
  const stopPointId = guid();
  const stopped: StoppedCheckoutProof = {
    fence: plan.fence,
    stopPointId,
    disks: [],
  };
  const restoredDisks: { replicaId: string; evidenceId: string }[] = [];
  const files: string[] = [];
  for (const target of plan.targets) {
    const content = Buffer.from(guid());
    const source = join(directory, target.replicaId + ".source");
    const captured = join(directory, target.replicaId + ".capture");
    const restored = join(directory, target.replicaId + ".restore");
    files.push(source, captured, restored);
    await writeFile(source, content, { flag: "wx" });
    await copyFile(source, captured);
    stopped.disks.push({
      ...target,
      stopPointId,
      logicalBytes: content.length,
      evidenceId: guid(),
    });
    await copyFile(captured, restored);
    expect(await readFile(restored)).toEqual(content);
    await writeFile(restored, "independent writable branch");
    expect(await readFile(captured)).toEqual(content);
    restoredDisks.push({ replicaId: target.replicaId, evidenceId: guid() });
  }
  for (const path of files) {
    await rm(path);
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  }
  return {
    source: challenge,
    completionEvidenceId: guid(),
    combinations: [
      {
        capabilityId: guid(),
        evidenceId: guid(),
        kind: "container",
        architecture: "arm64",
        guestOs: "linux",
        accelerators: [],
        network: {
          isolation: "trusted",
          enforcePolicy: false,
          managedProject: false,
        },
        networkEvidenceId: guid(),
        capturePlan: plan,
        stopped,
        restoredDisks,
        cleanupEvidenceId: guid(),
      },
    ],
  };
}

it("records only authenticated exact native checkout observations, without changing admission or inventing checkpoint support", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "hitchlet-provider-verification-"),
  );
  const db = await openStorage(directory);
  try {
    await initializeSimulatorLedger(db);
    const row = (await db.get<{
      id: string;
      admission: string;
      capabilities_json: string;
      version: bigint;
    }>("SELECT id,admission,capabilities_json,version FROM nodes"))!;
    const original = JSON.parse(row.capabilities_json);
    const store = new SQLiteCheckoutProviderVerificationStore(db);
    const verifier = new InventoryCheckoutProviderVerification(store);
    const read = async () =>
      JSON.parse(
        (await db.get<{ capabilities_json: string }>(
          "SELECT capabilities_json FROM nodes WHERE id=?",
          [row.id],
        ))!.capabilities_json,
      );
    expect(
      await verifier.verify(row.id, async () => undefined),
    ).toBeUndefined();
    expect(await read()).toEqual(original);
    const registered = await verifier.verify(
      row.id,
      async (_target, challenge) => verifyDisposable(challenge, directory),
    );
    expect(registered?.capabilities).toMatchObject([
      {
        kind: "container",
        guestOs: "linux",
        executionCheckpoint: "none",
        storage: { workspaceSlotCount: 1, saveAtStopPoint: true },
        network: { managedProject: false, enforcePolicy: false },
      },
    ]);
    expect(await read()).toEqual({
      ...original,
      checkoutProviderRegistration: registered,
    });
    expect(
      (
        await db.get<{ admission: string }>(
          "SELECT admission FROM nodes WHERE id=?",
          [row.id],
        )
      )?.admission,
    ).toBe(row.admission);
    const audit = await db.get<{ safe_details_json: string }>(
      "SELECT safe_details_json FROM audit_entries WHERE action='node.checkout_provider_verified'",
    );
    expect(JSON.parse(audit!.safe_details_json)).toMatchObject({
      registrationId: registered?.registrationId,
      sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    // A verifier cannot relabel an authenticated response from another revision.
    await expect(
      verifier.verify(row.id, async (_target, challenge) => {
        const proof = await verifyDisposable(challenge, directory);
        return {
          ...proof,
          source: { ...challenge, connectionRevisionId: guid() },
        };
      }),
    ).rejects.toThrow("checkout_provider_verification_scope_changed");
    // Same-stop receipt missing a restored disk is not a verified capability.
    await expect(
      verifier.verify(row.id, async (_target, challenge) => {
        const proof = await verifyDisposable(challenge, directory);
        const one = proof.combinations[0]!;
        return {
          ...proof,
          combinations: [
            { ...one, restoredDisks: one.restoredDisks.slice(0, 1) },
          ],
        };
      }),
    ).rejects.toThrow("checkout_provider_disk_verification_incomplete");
    expect((await read()).checkoutProviderRegistration).toEqual(registered);
    // A new controller epoch while native verification runs cannot write stale evidence.
    expect(
      await verifier.verify(row.id, async (_target, challenge) => {
        const proof = await verifyDisposable(challenge, directory);
        await db.run(
          "UPDATE installations SET controller_epoch=controller_epoch+1 WHERE singleton=1",
        );
        return proof;
      }),
    ).toBeUndefined();
    expect((await read()).checkoutProviderRegistration).toEqual(registered);
    // A changed configuration or backing during the actual probe also invalidates the write.
    expect(
      await verifier.verify(row.id, async (_target, challenge) => {
        const proof = await verifyDisposable(challenge, directory);
        await db.run(
          "UPDATE nodes SET config_json=json_set(config_json,'$.testRevision',1) WHERE id=?",
          [row.id],
        );
        return proof;
      }),
    ).toBeUndefined();
    expect((await read()).checkoutProviderRegistration).toEqual(registered);
    // Authenticated unsupported result admits nothing; never invent vendor support.
    const none = await verifier.verify(row.id, async (_target, challenge) => ({
      source: challenge,
      completionEvidenceId: guid(),
      combinations: [],
    }));
    expect(none?.capabilities).toEqual([]);
    expect((await read()).checkoutProviderRegistration.capabilities).toEqual(
      [],
    );
    expect(none?.registrationId).toBe(registered?.registrationId);
    await db.check();
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("ordinary qualification preserves exact native checkout proof and an actual changed configuration invalidates it", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "hitchlet-provider-ordinary-"),
  );
  const db = await openStorage(directory);
  try {
    const seeded = await initializeSimulatorLedger(db);
    const node = (await db.get<{
      id: string;
      machine_id: string;
      version: bigint;
    }>("SELECT id,machine_id,version FROM nodes"))!;
    const revision = (await db.get<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM provider_connections",
    ))!.current_revision_id;
    const networkRevision = (await db.get<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM network_profiles",
    ))!.current_revision_id;
    const config = {
      executionMode: "docker",
      runtimeProfile: { runtimeAgent: { id: guid() }, accessHost: "192.0.2.1" },
    };
    await db.run(
      "UPDATE nodes SET admission='disabled',config_json=?,capabilities_json='{}' WHERE id=?",
      [JSON.stringify(config), node.id],
    );
    const nextRevision = guid(),
      nextNetwork = guid();
    await db.run(
      "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) SELECT ?,connection_id,2,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,?,created_at_ms FROM provider_connection_revisions WHERE id=?",
      [
        nextRevision,
        JSON.stringify({
          transport: "ssh",
          dockerVersion: "24.0.0",
          cpuCount: 32,
          memoryBytes: 68719476736,
        }),
        revision,
      ],
    );
    await db.run(
      "UPDATE provider_connections SET current_revision_id=? WHERE current_revision_id=?",
      [nextRevision, revision],
    );
    await db.run(
      "INSERT INTO network_profile_revisions(id,profile_id,revision,policy_json,created_at_ms) SELECT ?,profile_id,2,json_set(policy_json,'$.dockerMode','bridge'),created_at_ms FROM network_profile_revisions WHERE id=?",
      [nextNetwork, networkRevision],
    );
    await db.run(
      "UPDATE network_profiles SET current_revision_id=? WHERE current_revision_id=?",
      [nextNetwork, networkRevision],
    );
    const store = new SQLiteCheckoutProviderVerificationStore(db);
    const verifier = new InventoryCheckoutProviderVerification(store);
    const registered = await verifier.verify(
      node.id,
      async (_target, challenge) => {
        const receipt = await verifyDisposable(challenge, directory);
        return {
          ...receipt,
          combinations: receipt.combinations.map((c) => ({
            ...c,
            architecture: "amd64",
          })),
        };
      },
    );
    const current = (await store.target(node.id))!;
    const ordinary = new (
      await import("@hitchlet/sqlite/inventory")
    ).SQLiteMachineNodeStore(db);
    const report = {
      runId: guid(),
      sha256: "b".repeat(64),
      scopes: {
        resourceLimits: {
          status: "passed" as const,
          summary: "Disposable fixture resources",
          evidenceRef: "fixture:resourceLimits",
        },
      },
    };
    await ordinary.attestCapabilities({
      nodeId: node.id,
      expectedVersion: current.nodeVersion,
      engineId: "hitchlet-simulator",
      dockerVersion: "24.0.0",
      architecture: "amd64",
      checkedAt: new Date().toISOString(),
      report,
      networkProfileRevisionIds: [nextNetwork],
      storageProfileRevisionIds: [],
      operatorId: seeded.adminId,
      requestId: guid(),
    });
    const after = (await db.get<{
      capabilities_json: string;
      version: bigint;
      admission: string;
    }>("SELECT capabilities_json,version,admission FROM nodes WHERE id=?", [
      node.id,
    ]))!;
    expect(
      JSON.parse(after.capabilities_json).checkoutProviderRegistration,
    ).toEqual(registered);
    expect(after.admission).toBe("enabled");
    await db.run("UPDATE nodes SET admission='disabled' WHERE id=?", [node.id]);
    await ordinary.configureRuntime({
      nodeId: node.id,
      expectedVersion: Number(after.version),
      operatorId: seeded.adminId,
      requestId: guid(),
      config: {
        ...config.runtimeProfile,
        accessHost: "192.0.2.2",
        managementDenyRevisionId: guid(),
      },
    });
    const changed = (await db.get<{ capabilities_json: string }>(
      "SELECT capabilities_json FROM nodes WHERE id=?",
      [node.id],
    ))!;
    expect(
      JSON.parse(changed.capabilities_json).checkoutProviderRegistration,
    ).toBeUndefined();
    await db.check();
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
