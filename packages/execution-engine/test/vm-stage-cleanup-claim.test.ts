import { expect, it, vi } from "vitest";
import { OperationWorker } from "../src/operation-worker.js";
import type { ClaimedOperation } from "@hitchlet/execution-contract";

it.each([
  {mode:"tart",pending:true,save:false,renew:true},
  {mode:"hyperv",pending:true,save:false,renew:true},
  {mode:"tart",pending:false,save:false,renew:false},
  {mode:"hyperv",pending:false,save:false,renew:false},
  {mode:"tart",pending:false,save:true,renew:true},
  {mode:"docker",pending:false,save:false,renew:true},
])("dispatches $mode cleanup with correct original claim (pending=$pending, save=$save)",async ({mode,pending,save,renew}) =>
{
  const op: ClaimedOperation = {id:"cleanup",kind:"allocation.cleanup",purpose:"tenant",allocationId:"allocation",generation:1,controlVersion:2,version:3,attemptCount:1,deadlineMs:null,ownerToken:"token",intent:{executionMode:mode,...(save&&{saveOperationId:"save"})},result:{}} as ClaimedOperation;
  const renewCleanupClaim: import("vitest").Mock<() => Promise<number>> = vi.fn(async()=>50000);
  const hasPendingVmStageCleanup: import("vitest").Mock<() => Promise<boolean>> = vi.fn(async()=>pending);
  const worker: OperationWorker = new OperationWorker({installationId:"install",id:()=>"token",now:()=>1000,execution:{},hasPendingVmStageCleanup} as unknown as ConstructorParameters<typeof OperationWorker>[0],{
    store:{claimOperation:async()=>op,readEnvironmentLifecycle:async()=>({allocationId:"allocation",generation:1,controlVersion:2,desiredState:"absent",cleanupStatus:"pending"}),renewCleanupClaim},
    createAttemptLimit:()=>1,providerFailure:()=>undefined,
  } as unknown as ConstructorParameters<typeof OperationWorker>[1]);
  const cleanup: import("vitest").MockInstance<(op: ClaimedOperation, token: string, claim?: {
  /** Cancellation signal for the original cleanup claim. */
  signal: AbortSignal;
  /**
   * Renews the exact cleanup claim before its current authority expires.
   * @returns New claim deadline in milliseconds.
   */
  renew: () => Promise<number>; }) => Promise<void>> = vi.spyOn(worker as unknown as {
  /**
   * Runs the original cleanup operation under its optional renewable claim.
   * @param op - Original claimed cleanup operation.
   * @param token - Original cleanup owner token.
   * @param claim - Optional renewable exact cleanup claim.
   */
  cleanup:(op:ClaimedOperation,token:string,claim?:{
  /** Cancellation signal for the original cleanup claim. */
  signal:AbortSignal;
  /**
   * Renews the exact cleanup claim before its current authority expires.
   * @returns New claim deadline in milliseconds.
   */
  renew:()=>Promise<number>;})=>Promise<void>;},"cleanup").mockImplementation(async(_op,_token,claim)=>
  {
    expect(!!claim).toBe(renew);
    if(claim)
    {expect(claim.signal.aborted).toBe(false);expect(await claim.renew()).toBe(50000);}
  });
  expect(await worker.run(op.id)).toBe(true);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(renewCleanupClaim).toHaveBeenCalledTimes(renew?2:0);
  if(renew)
  {
    expect(renewCleanupClaim).toHaveBeenCalledWith(op.id,"token",op.version,1000);
  }
  expect(hasPendingVmStageCleanup).toHaveBeenCalledTimes(mode==="docker"?0:1);
});
