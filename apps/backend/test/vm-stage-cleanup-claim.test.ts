import { expect, it, vi } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ClaimedOperation, ProvisionPlan } from "@hitchlet/execution-contract";
import type { Storage } from "@hitchlet/sqlite";
import type { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import type { SQLiteCheckoutStaging } from "@hitchlet/sqlite/checkout-staging";
import { hasPendingVmStageCleanup } from "../src/bootstrap/sqlite/vm-stage-cleanup-claim.js";
import { createVmRegistryStaging } from "../src/bootstrap/providers/runtime/vm-registry-staging.js";

it("requires the current renewable claim only for an original pending VM staged receiver", async () => {
  const raw = new DatabaseSync(":memory:");
  try {
    raw.exec(`CREATE TABLE installations(singleton,installation_id,controller_epoch);
      CREATE TABLE allocations(id,generation,purpose,desired_state,control_version);
      CREATE TABLE operations(id,allocation_id,generation,installation_id,controller_epoch,kind,state,owner_token,control_version,version);
      CREATE TABLE checkout_storage_staged_replicas(allocation_id,generation,provision_operation_id,cleanup_json);
      INSERT INTO installations VALUES(1,'install',2);
      INSERT INTO allocations VALUES('allocation',1,'tenant','absent',2);
      INSERT INTO operations VALUES('original','allocation',1,'install',1,'allocation.provision','succeeded',NULL,1,1);
      INSERT INTO operations VALUES('cleanup','allocation',1,'install',2,'allocation.cleanup','running','token',2,3);
      INSERT INTO checkout_storage_staged_replicas VALUES('other',1,'original',NULL);`);
    const db = { get: async (sql: string, args: readonly SQLInputValue[]) => raw.prepare(sql).get(...args) } as unknown as Pick<Storage,"get">;
    const op = { id:"cleanup",allocationId:"allocation",generation:1,controlVersion:2,version:3,purpose:"tenant",kind:"allocation.cleanup",ownerToken:"token",intent:{executionMode:"tart"} } as ClaimedOperation;
    const has = (operation = op) => hasPendingVmStageCleanup(db,"install",operation);
    expect(await has()).toBe(false);
    raw.exec("INSERT INTO checkout_storage_staged_replicas VALUES('allocation',1,'original',NULL)");
    expect(await has()).toBe(true);
    expect(await has({...op,intent:{executionMode:"hyperv"}})).toBe(true);
    for(const altered of [
      {...op,ownerToken:"wrong"},{...op,controlVersion:1},{...op,version:2},{...op,generation:2},
      {...op,purpose:"validation"},{...op,intent:{executionMode:"docker"}},{...op,kind:"allocation.provision"},
    ]) expect(await has(altered)).toBe(false);
    raw.exec("UPDATE installations SET controller_epoch=3");
    expect(await has()).toBe(false);
    raw.exec("UPDATE installations SET controller_epoch=2; UPDATE checkout_storage_staged_replicas SET cleanup_json='{}' WHERE allocation_id='allocation'");
    expect(await has()).toBe(false);
  } finally { raw.close(); }
});

it("allows no staged work without a renewable claim, but refuses pending stage without one", async () => {
  const plan = {identity:{allocationId:"allocation"},executionPhase:"cleanup",cleanupAuthorization:{cleanupOperationId:"cleanup"}} as unknown as ProvisionPlan;
  const readStageCleanup = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{cleaned:true}]).mockResolvedValueOnce([{cleaned:false}]);
  const db = {get:vi.fn()} as unknown as Storage;
  const channels = {} as DeviceChannels;
  const staging = createVmRegistryStaging(db,channels,undefined,{readStageCleanup} as unknown as SQLiteCheckoutStaging);
  await expect(staging.cleanup(plan,"tart")).resolves.toBeUndefined();
  await expect(staging.cleanup(plan,"hyperv")).resolves.toBeUndefined();
  await expect(staging.cleanup(plan,"tart")).rejects.toThrow("VM Registry staging pending");
  expect(db.get).not.toHaveBeenCalled();
});
