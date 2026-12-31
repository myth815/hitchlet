import { expect, it, vi } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  ClaimedOperation,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import type { Storage } from "@hitchlet/sqlite";
import type { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import type { SQLiteCheckoutStaging } from "@hitchlet/sqlite/checkout-staging";
import { hasPendingVmStageCleanup } from "../src/bootstrap/sqlite/vm-stage-cleanup-claim.js";
import { createVmRegistryStaging } from "../src/bootstrap/providers/runtime/vm-registry-staging.js";

it("requires the current renewable claim only for an original pending VM staged receiver", async () => {
  const raw = new DatabaseSync(":memory:");
  try {
    raw.exec(`CREATE TABLE installations(singleton,installation_id,controller_epoch);
      CREATE TABLE allocations(id,generation,purpose,desired_state,control_version,runtime_identity_id);
      CREATE TABLE operations(id,allocation_id,generation,installation_id,controller_epoch,kind,state,owner_token,control_version,version,runtime_identity_id,connection_revision_id);
      CREATE TABLE checkout_storage_staged_replicas(allocation_id,generation,provision_operation_id,cleanup_json,prepared_json,receipt_json);
      INSERT INTO installations VALUES(1,'install',2);
      INSERT INTO allocations VALUES('allocation',1,'tenant','absent',2,'runtime');
      INSERT INTO operations VALUES('original','allocation',1,NULL,1,'allocation.provision','failed',NULL,1,1,'runtime','revision');
      INSERT INTO operations VALUES('cleanup','allocation',1,NULL,2,'allocation.cleanup','running','token',2,3,'runtime','revision');
      INSERT INTO checkout_storage_staged_replicas VALUES('other',1,'original',NULL,'{}',NULL);`);
    const db = {
      get: async (sql: string, args: readonly SQLInputValue[]) =>
        raw.prepare(sql).get(...args),
    } as unknown as Pick<Storage, "get">;
    const op = {
      id: "cleanup",
      allocationId: "allocation",
      generation: 1,
      controlVersion: 2,
      version: 3,
      purpose: "tenant",
      kind: "allocation.cleanup",
      ownerToken: "token",
      intent: { executionMode: "tart" },
    } as ClaimedOperation;
    const has = (operation = op) =>
      hasPendingVmStageCleanup(db, "install", operation);
    expect(await has()).toBe(false);
    // Real tenant operations carry NULL installation_id. The installation
    // lives in the prepared native authority and the running controller epoch;
    // the receiver may still exist even when the initial ACK was rejected.
    raw
      .prepare(
        "INSERT INTO checkout_storage_staged_replicas VALUES('allocation',1,'original',NULL,?,NULL)",
      )
      .run(
        JSON.stringify({
          identity: {
            installationId: "install",
            runtimeIdentityId: "runtime",
            operationId: "original",
            connectionRevisionId: "revision",
            controlVersion: 1,
          },
        }),
      );
    expect(await has()).toBe(true);
    expect(await has({ ...op, intent: { executionMode: "hyperv" } })).toBe(
      true,
    );
    for (const altered of [
      { ...op, ownerToken: "wrong" },
      { ...op, controlVersion: 1 },
      { ...op, version: 2 },
      { ...op, generation: 2 },
      { ...op, purpose: "validation" },
      { ...op, intent: { executionMode: "docker" } },
      { ...op, kind: "allocation.provision" },
    ])
      expect(await has(altered)).toBe(false);
    raw.exec(
      "UPDATE operations SET installation_id='install' WHERE id='original'",
    );
    expect(await has()).toBe(false);
    raw.exec(
      "UPDATE operations SET installation_id=NULL WHERE id='original'; UPDATE operations SET connection_revision_id='foreign' WHERE id='cleanup'",
    );
    expect(await has()).toBe(false);
    raw.exec(
      "UPDATE operations SET connection_revision_id='revision' WHERE id='cleanup'; UPDATE installations SET controller_epoch=3",
    );
    expect(await has()).toBe(false);
    raw.exec(
      "UPDATE installations SET controller_epoch=2; UPDATE checkout_storage_staged_replicas SET cleanup_json='{}' WHERE allocation_id='allocation'",
    );
    expect(await has()).toBe(false);
  } finally {
    raw.close();
  }
});

it("allows no staged work without a renewable claim, but refuses pending stage without one", async () => {
  const plan = {
    identity: { allocationId: "allocation" },
    executionPhase: "cleanup",
    cleanupAuthorization: { cleanupOperationId: "cleanup" },
  } as unknown as ProvisionPlan;
  const readStageCleanup = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ cleaned: true }])
    .mockResolvedValueOnce([{ cleaned: false }]);
  const db = { get: vi.fn() } as unknown as Storage;
  const channels = {} as DeviceChannels;
  const staging = createVmRegistryStaging(db, channels, undefined, {
    readStageCleanup,
  } as unknown as SQLiteCheckoutStaging);
  await expect(staging.cleanup(plan, "tart")).resolves.toBeUndefined();
  await expect(staging.cleanup(plan, "hyperv")).resolves.toBeUndefined();
  await expect(staging.cleanup(plan, "tart")).rejects.toThrow(
    "VM Registry staging pending",
  );
  expect(db.get).not.toHaveBeenCalled();
});
