import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import {mkdtemp,writeFile,unlink,lstat,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import { randomUUID as uuid } from "node:crypto";
import { SQLiteCheckoutStorage } from "../dist/checkout-storage.js";
const digest=(x)=>"sha256:"+x.repeat(64);
function fixture(){
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");
 db.exec(readFileSync(new URL("../src/checkout-storage.sql",import.meta.url),"utf8"));
 const driver={
  async get(q,v=[]){return db.prepare(q).get(...v)},
  async all(q,v=[]){return db.prepare(q).all(...v)},
  async run(q,v=[]){const r=db.prepare(q).run(...v);return{changes:BigInt(r.changes),lastInsertRowid:BigInt(r.lastInsertRowid)}},
  async batchTransaction(ss){return db.transaction(list=>list.map(s=>{const p=db.prepare(s.sql),v=s.params??[];
   if(s.kind==="get")return p.get(...v);if(s.kind==="all")return p.all(...v);
   const r=p.run(...v);if(s.expectChanges!==undefined&&r.changes!==s.expectChanges)throw new Error("cas");return r;})).immediate(ss);}
 };
 return {db,driver,storage:new SQLiteCheckoutStorage(driver)};
}
test("complete multi-disk retention, owner scope, original proof, local continuation, archive and release",async()=>{
 const {db,driver,storage}=fixture();
 try{
 const owner=uuid(),foreign=uuid(),ticket=uuid(),lease=uuid(),alloc=uuid(),op=uuid(),pin=uuid();
 const initial=storage.prepareNew(owner,pin,{imageVersionId:uuid(),platform:{kind:"vm",os:"windows",architecture:"amd64"},digests:[digest("a")],workspaceSeeds:[{name:"code",digests:[digest("b")]},{name:"assets",digests:[digest("c")]}]});
 await driver.batchTransaction(initial.statements);assert.equal((await storage.usage(owner)).retainedBytes,0);
 await storage.setLimit(owner,10000);
 const fence={operationId:op,ticketId:ticket,leaseId:lease,allocationId:alloc,generation:1,controlVersion:2};
 await assert.rejects(()=>storage.prepareSave(owner,initial.disks,{mode:"versions",system:false,workspaceSlotIds:[uuid()]},fence,false,1000),/retention_slot_not_in_checkout/);
 const prepared=await storage.prepareSave(owner,initial.disks,{mode:"checkout"},fence,false,1000);
 assert.equal(prepared.plan.targets.length,3);await driver.batchTransaction(prepared.statements);
 assert.deepEqual((await storage.prepareSave(owner,initial.disks,{mode:"checkout"},fence,false,1000)).plan,prepared.plan);
 assert.equal((await storage.usage(owner)).reservedBytes,1000);
 const stop=uuid();const disks=prepared.plan.targets.map(t=>({...t,stopPointId:stop,logicalBytes:100,evidenceId:uuid()}));
 const proof={fence,stopPointId:stop,disks};
 const replicas=disks.map(d=>({replicaId:d.replicaId,evidenceId:d.evidenceId,locationRef:"protected/"+d.replicaId,runtimeIdentityId:"native-host",nodeId:uuid(),roots:[]}));
 await assert.rejects(()=>storage.completeSave(owner,op,{...proof,disks:disks.slice(0,2)},replicas));
 assert.equal((await storage.getOperation(owner,op)).state,"partial");assert.equal(await storage.getSaveReceipt(owner,op),null);
 assert.equal((await storage.usage(owner)).reservedBytes,1000);
 const result=await storage.completeSave(owner,op,proof,replicas);assert.equal(result.kind,"checkout");
 assert.deepEqual(await storage.completeSave(owner,op,proof,replicas),result);
 assert.deepEqual(await storage.usage(owner),{retainedBytes:300,reservedBytes:0,limitBytes:10000});
 const continued=await storage.resolveEnvironmentDisks(owner,{checkout:{mode:"checkout",checkoutId:result.checkoutId}});
 assert.equal(continued.system.kind,"vm");assert.equal(continued.workspaces.length,2);assert.ok(continued.system.digests.some(d=>d.startsWith("local:")));
 await assert.rejects(()=>storage.getCheckout(foreign,result.checkoutId),/not_found/);
 await assert.rejects(()=>storage.resolveEnvironmentDisks(owner,{checkout:{mode:"compose",systemVersionId:result.system.versionId,workspaces:[{slotId:uuid(),versionId:result.workspaces[0].versionId}]}}),/workspace_slot_mismatch/);
 const c={kind:"checkout",checkoutId:result.checkoutId};const [ref1,ref2]=await Promise.all([storage.derive(owner,c,"derive"),storage.derive(owner,c,"derive")]);assert.deepEqual(ref1,ref2);
 const refs=await storage.listReferences(owner);assert.equal(refs.items.length,2);
 const archive=await storage.archive(owner,c,"archive");
 const targets=[result.system.versionId,...result.workspaces.map(w=>w.versionId)].map((versionId,i)=>({versionId,replicaId:uuid(),locationRef:"site:"+i,root:{source:"delta",digest:digest(String(i+1)),sizeBytes:100}}));
 await storage.bindArchivePlan(owner,archive.id,targets);
 const verified=targets.map((t,i)=>({...t,proof:{operationId:archive.id,replicaId:t.replicaId,root:t.root,verifiedAtMs:1,objects:[t.root,{source:"artifact",digest:digest(["a","b","c"][i]),sizeBytes:100}]}}));
 await assert.rejects(()=>storage.completeArchive(owner,archive.id,[{...verified[0],replicaId:uuid()},...verified.slice(1)]),/archive_proof_mismatch/);
 assert.equal((await storage.completeArchive(owner,archive.id,verified)).state,"completed");
 const restored=await storage.resolveEnvironmentDisks(owner,{checkout:{mode:"checkout",checkoutId:result.checkoutId}});assert.ok(restored.system.digests.every(x=>!x.startsWith("local:")));
 const retained=await storage.getCheckout(owner,result.checkoutId);
 assert.equal(retained.workspaces.length,2);
 await driver.batchTransaction(storage.pinSelectionStatements(owner,"active",retained));
 await Promise.all(refs.items.map((r,i)=>storage.release(owner,r.referenceId,"release"+i)));
 await assert.rejects(()=>storage.getCheckout(owner,result.checkoutId),/not_found/);
 assert.equal((await storage.getVersion(owner,result.system.versionId)).kind,"system");
 await driver.batchTransaction(storage.releasePinStatements(owner,"active"));
 await assert.rejects(()=>storage.getVersion(owner,result.system.versionId),/not_found/);
 assert.equal((await storage.usage(owner)).retainedBytes,300,"bytes remain until verified physical reclamation");
 const candidates=await storage.reclaimableVersions(owner);
 assert.equal(candidates.length,3);
 const claim=await storage.claimReclaim(owner,candidates[0]);assert.equal(claim.replicas.length,2);
 assert.deepEqual(await storage.claimReclaim(owner,candidates[0]),claim);
 await assert.rejects(()=>driver.batchTransaction(storage.pinSelectionStatements(owner,"stale",retained,false)));
 const disposed=claim.replicas.map(r=>({...r,evidenceId:uuid(),verifiedAbsent:true}));
 await assert.rejects(()=>storage.completeReclaim(owner,claim.id,disposed.slice(0,1)),/reclaim_proof_mismatch/);
 assert.equal((await storage.usage(owner)).retainedBytes,300);
 await storage.completeReclaim(owner,claim.id,disposed);
 assert.equal((await storage.usage(owner)).retainedBytes,200);
 await storage.completeReclaim(owner,claim.id,disposed);
 assert.equal((await storage.usage(owner)).retainedBytes,200);
 await assert.rejects(()=>storage.completeReclaim(foreign,claim.id,disposed),/not_found/);
 }finally{db.close()}
});
test("capacity and exact atomic target selection; no writes during prepare",async()=>{
 const {db,driver,storage}=fixture();try{
 const owner=uuid(),initial=storage.prepareNew(owner,uuid(),{imageVersionId:uuid(),platform:{kind:"container",os:"linux",architecture:"arm64"},digests:[digest("a")],workspaceSeeds:[]});
 assert.equal(db.prepare("SELECT count(*) AS n FROM checkout_storage_versions").get().n,0);
 await driver.batchTransaction(initial.statements);await storage.setLimit(owner,10);
 const f=()=>({operationId:uuid(),ticketId:uuid(),leaseId:uuid(),allocationId:uuid(),generation:1,controlVersion:1});
 const one=await storage.prepareSave(owner,initial.disks,{mode:"checkout"},f(),false,9);
 const two=await storage.prepareSave(owner,initial.disks,{mode:"checkout"},f(),false,9);
 await driver.batchTransaction(one.statements);
 await assert.rejects(()=>driver.batchTransaction(two.statements));assert.equal((await storage.usage(owner)).reservedBytes,9);
 }finally{db.close()}
});

test("execution state exact independent charge, pin and physical absence release",async()=>{
 const {db,driver,storage}=fixture();
 try{
 const owner=uuid(), foreign=uuid(), pin=uuid(), op=uuid();
 const initial=storage.prepareNew(owner,pin,{imageVersionId:uuid(),platform:{kind:"vm",os:"macos",architecture:"arm64"},digests:[digest("a")],workspaceSeeds:[]});
 await driver.batchTransaction(initial.statements);
 const fence={operationId:op,ticketId:uuid(),leaseId:uuid(),allocationId:uuid(),generation:1,controlVersion:2};
 const prepared=await storage.prepareSave(owner,initial.disks,{mode:"checkout"},fence,true,250);
 await driver.batchTransaction(prepared.statements);await storage.setLimit(owner,300);
 const stop=uuid(),checkpointId=uuid();
 const disks=prepared.plan.targets.map(t=>({...t,stopPointId:stop,logicalBytes:100,evidenceId:uuid()}));
 const cp={checkpointId,checkoutId:prepared.plan.checkoutId,stopPointId:stop,registrationId:uuid(),capabilityId:uuid(),identityAuthorityId:uuid(),nativeIdentityId:"original-vm",compatibilityId:uuid(),scope:{kind:"same_instance"}};
 const proof={fence,stopPointId:stop,disks,nativeCheckpoint:cp};
 const replica={replicaId:disks[0].replicaId,evidenceId:disks[0].evidenceId,locationRef:"disk/path",retainedBytes:80,runtimeIdentityId:"runtime",roots:[]};
 const native={runtimeIdentityId:"runtime",checkpointStorage:{replicaId:checkpointId,locationRef:"state/path",chargedBytes:250}};
 await assert.rejects(()=>storage.completeSave(owner,op,proof,[replica],{runtimeIdentityId:"runtime"}),/checkpoint_storage_mismatch/);
 await assert.rejects(()=>storage.completeSave(owner,op,proof,[replica],{...native,checkpointStorage:{...native.checkpointStorage,locationRef:replica.locationRef}}),/checkpoint_storage_mismatch/);
 await assert.rejects(()=>storage.completeSave(owner,op,proof,[replica],native));assert.equal((await storage.usage(owner)).retainedBytes,0);assert.equal((await storage.usage(owner)).reservedBytes,250);
 await storage.setLimit(owner,400);const result=await storage.completeSave(owner,op,proof,[replica],native);
 assert.equal(result.execution.state,"retained");assert.equal((await storage.usage(owner)).retainedBytes,330);
 assert.deepEqual(await storage.completeSave(owner,op,proof,[replica],native),result);
 await assert.rejects(()=>storage.completeSave(owner,op,proof,[replica],{...native,checkpointStorage:{...native.checkpointStorage,chargedBytes:0}}),/checkpoint_replay_mismatch/);
 const absent={checkpointId,identityAuthorityId:cp.identityAuthorityId,nativeIdentityId:cp.nativeIdentityId,locationRef:native.checkpointStorage.locationRef,evidenceId:uuid(),verifiedAbsent:true};
 await assert.rejects(()=>storage.retireCheckpoint(owner,absent));
 const claimed=storage.checkpointClaimStatements(owner,result.checkoutId,"in-use");await driver.batchTransaction(claimed);
 const ref=(await storage.listReferences(owner)).items[0];await storage.release(owner,ref.referenceId,"release");
 await assert.rejects(()=>storage.retireCheckpoint(owner,absent));assert.equal((await storage.usage(owner)).retainedBytes,330);
 await driver.batchTransaction(storage.releaseCheckpointClaimStatements(owner,"in-use"));
 await assert.rejects(()=>storage.retireCheckpoint(foreign,absent));
 await assert.rejects(()=>storage.retireCheckpoint(owner,{...absent,locationRef:"wrong"}));
 assert.equal((await storage.usage(owner)).retainedBytes,330);assert.deepEqual(await storage.reclaimableVersions(owner),[]);
 await storage.retireCheckpoint(owner,absent);assert.equal((await storage.usage(owner)).retainedBytes,80);
 await storage.retireCheckpoint(owner,absent);assert.equal((await storage.usage(owner)).retainedBytes,80);
 assert.equal((await storage.reclaimableVersions(owner)).length,1);
 }finally{db.close()}
});

test("durable Storage native grants, exact authority, restart and actual local absence",async()=>{
 const {db,driver,storage}=fixture(); const dir=await mkdtemp(join(tmpdir(),"hitchlet-owned-reclaim-"));
 try{
 const owner=uuid(),foreign=uuid(),op=uuid();
 const initial=storage.prepareNew(owner,uuid(),{imageVersionId:uuid(),platform:{kind:"vm",os:"macos",architecture:"arm64"},digests:[digest("a")],workspaceSeeds:[]});
 await driver.batchTransaction(initial.statements);
 const fence={operationId:op,ticketId:uuid(),leaseId:uuid(),allocationId:uuid(),generation:1,controlVersion:2};
 const prepared=await storage.prepareSave(owner,initial.disks,{mode:"checkout"},fence,true,250);await driver.batchTransaction(prepared.statements);
 const stop=uuid(),checkpointId=uuid(),nodeId=uuid(),runtimeIdentityId=uuid();
 const disks=prepared.plan.targets.map(t=>({...t,stopPointId:stop,logicalBytes:80,evidenceId:uuid()}));
 const cp={checkpointId,checkoutId:prepared.plan.checkoutId,stopPointId:stop,registrationId:uuid(),capabilityId:uuid(),identityAuthorityId:uuid(),nativeIdentityId:"original-vm",compatibilityId:uuid(),scope:{kind:"same_instance"}};
 const proof={fence,stopPointId:stop,disks,nativeCheckpoint:cp};
 const origin={backendKind:"tart",nodeId,nativeRuntimeNamespaceId:uuid(),identity:{installationId:uuid(),runtimeIdentityId,connectionRevisionId:uuid(),allocationId:fence.allocationId,generation:fence.generation,operationId:uuid(),controlVersion:2,purpose:"tenant"},saveFence:fence};
 const diskPath=join(dir,"disk"),statePath=join(dir,"state");await writeFile(diskPath,Buffer.alloc(80));await writeFile(statePath,Buffer.alloc(250));
 const replica={replicaId:disks[0].replicaId,evidenceId:disks[0].evidenceId,locationRef:diskPath,retainedBytes:80,runtimeIdentityId,nodeId,roots:[],releaseAuthority:origin};
 const native={runtimeIdentityId,checkpointStorage:{replicaId:checkpointId,locationRef:statePath,chargedBytes:250},releaseAuthority:origin};
 await assert.rejects(()=>storage.completeSave(owner,op,proof,[{...replica,releaseAuthority:{...origin,identity:{...origin.identity,generation:2}}}],native),/replica_release_authority_mismatch/);
 const result=await storage.completeSave(owner,op,proof,[replica],native);
 let terminal=false,calls=0,deletes=0,mode="unknown",grants=new Map();
 const port={async verifyReleased(id,authority){assert.equal(id,owner);assert.deepEqual(authority,origin);return terminal},async reconcile(grant){
  calls++;const old=grants.get(grant.replicaId);if(old)assert.deepEqual(grant,old);else grants.set(grant.replicaId,grant);
  assert.equal(grant.ownerId,owner);assert.deepEqual(grant.origin,origin);
  if(mode==="unsupported")return {kind:"unsupported"};
  if(mode==="wrong")return {kind:"absent",grant:{...grant,ownerId:foreign},evidenceId:uuid()};
  const path=grant.locationRef;assert.ok(path===diskPath||path===statePath);
  try{await unlink(path);deletes++;}catch(e){if(e.code!=="ENOENT")throw e;}
  await assert.rejects(()=>lstat(path),{code:"ENOENT"});
  if(mode==="unknown")return {kind:"unknown"};
  return {kind:"absent",grant,evidenceId:"actual-absence:"+grant.grantId};
 }};
 await assert.rejects(()=>storage.reconcileNativeCheckpointReclaim(foreign,checkpointId,port),/not_found/);
 assert.equal(await storage.reconcileNativeCheckpointReclaim(owner,checkpointId,port),false);assert.equal(calls,0);
 terminal=true;await assert.rejects(()=>storage.reconcileNativeCheckpointReclaim(owner,checkpointId,port));assert.equal(calls,0);
 const ref=(await storage.listReferences(owner)).items[0];await storage.release(owner,ref.referenceId,"release");
 assert.deepEqual(await storage.pendingNativeCheckpoints(owner),[checkpointId]);
 mode="unsupported";assert.equal(await storage.reconcileNativeCheckpointReclaim(owner,checkpointId,port),false);assert.equal(calls,1);assert.equal(deletes,0);
 await assert.rejects(()=>driver.batchTransaction(storage.checkpointClaimStatements(owner,result.checkoutId,"stale")));
 mode="wrong";await assert.rejects(()=>storage.reconcileNativeCheckpointReclaim(owner,checkpointId,port),/native_reclaim_proof_mismatch/);
 mode="unknown";assert.equal(await storage.reconcileNativeCheckpointReclaim(owner,checkpointId,port),false);assert.equal(deletes,1);assert.equal((await storage.usage(owner)).retainedBytes,330);
 const restart=new SQLiteCheckoutStorage(driver);mode="absent";assert.equal(await restart.reconcileNativeCheckpointReclaim(owner,checkpointId,port),true);assert.equal(deletes,1);assert.equal((await restart.usage(owner)).retainedBytes,80);
 assert.deepEqual(await restart.pendingNativeCheckpoints(owner),[]);
 const id=result.system.versionId;const claim=await restart.claimReclaim(owner,id);
 await assert.rejects(()=>restart.completeReclaim(owner,claim.id,[{...claim.replicas[0],evidenceId:uuid(),verifiedAbsent:true}]),/native_reclaim_proof_required/);
 mode="unknown";assert.equal(await restart.reconcileNativeVersionReclaim(owner,id,port),false);assert.equal(deletes,2);assert.equal((await restart.usage(owner)).retainedBytes,80);
 assert.deepEqual(await restart.pendingNativeReclaims(owner),[id]);
 const again=new SQLiteCheckoutStorage(driver);mode="absent";const pair=await Promise.all([again.reconcileNativeVersionReclaim(owner,id,port),again.reconcileNativeVersionReclaim(owner,id,port)]);assert.deepEqual(pair,[true,true]);assert.equal(deletes,2);assert.equal((await again.usage(owner)).retainedBytes,0);
 const count=calls;assert.equal(await again.reconcileNativeVersionReclaim(owner,id,port),true);assert.equal(calls,count);
 assert.deepEqual(await again.pendingNativeReclaims(owner),[]);assert.equal(grants.size,2);
 }finally{db.close();await rm(dir,{recursive:true,force:true})}
});
