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
