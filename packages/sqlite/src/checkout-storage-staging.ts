import { createHash } from "node:crypto";
import { posix,win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { RegistryClosureProofSchema, VmNativeArchiveStageSelectionSchema, hyperVVhdxChainSchema, hyperVWorkspaceIdentitySchema, type RegistryClosureProof } from "@hitchlet/contracts/internal";
import { StorageVersionViewSchema } from "@hitchlet/contracts";
import type { ProvisionIdentity, ResolvedCheckout } from "@hitchlet/execution-contract";
import type { Storage } from "./index.js";

export type StagedReplicaReceipt = Readonly<{
  versionId:string;replicaId:string;sourceReplicaId:string;sourceTargetRef:string;sourceProof:RegistryClosureProof;
  kind:"system"|"workspace";parentVersionIds:readonly string[];slotId?:string;locationRef:string;
  /** Exact device request retained before staging; cleanup must not need the source Registry online. */
  nativeRequest?:Readonly<Record<string,unknown>>;
  /** Exact verified OCI config and manifest identity; native Docker storage backends may report either. */
  expectedImageIds?: readonly string[];
  backendKind?: "docker"|"hyperv"|"tart";
  nativeReceipt?: Readonly<Record<string,unknown>>;
  chargedBytes:number;evidenceId:string;nativeIdentity:string;
}>;
type PreparedReplica=Omit<StagedReplicaReceipt,"chargedBytes"|"evidenceId"|"nativeIdentity"|"nativeReceipt">;
type StageAuthority=Readonly<{identity:ProvisionIdentity;ownerId:string;nodeId:string;engineId:string;revisionId:string;backingPathDigest:string}>;
export type StagedReplicaPreparation=StageAuthority & Readonly<{replica:PreparedReplica}>;
export type StagedReplicaBatch=StageAuthority & Readonly<{replicas:readonly StagedReplicaReceipt[]}>;
export type StagedReplicaCleanup=Readonly<{identity:ProvisionIdentity;cleanupOperationId:string;ownerToken:string;replicaId:string;locationRef:string;evidenceId:string;kind:"absent"}>;
export type StagedReplicaCleanupEntry=Readonly<{prepared:StagedReplicaPreparation;receipt?:StagedReplicaReceipt;cleaned:boolean}>;
type StageRow={prepared_json:string;receipt_json:string|null;cleanup_json:string|null};
type AuthorityRow={binding_json:string;engine_storage_json:string;native_id:string;version_json:string;evidence_json:string};
const fail=()=>new Error("checkout_staging_authority_mismatch");
const json=(v:unknown)=>JSON.stringify(v,(_k,x:unknown)=>x!==null&&typeof x==="object"&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[a-f0-9]{12}$/u;
const digest=/^sha256:[a-f0-9]{64}$/u;
function preparation(batch:StagedReplicaBatch,r:StagedReplicaReceipt):StagedReplicaPreparation {
  const {replicas:_,...authority}=batch;const {chargedBytes:__,evidenceId:___,nativeIdentity:____,nativeReceipt:_____,...replica}=r;
  return {...authority,replica:replica.kind==="system"&&replica.expectedImageIds?.length?{...replica,locationRef:"docker-image:"+replica.expectedImageIds[0]}:replica};
}
const active=`FROM checkout_storage_ticket_bindings b JOIN allocations a ON a.id=b.allocation_id AND a.ticket_id=b.ticket_id
 JOIN operations o ON o.id=b.provision_operation_id AND o.allocation_id=a.id
 JOIN installations i ON i.singleton=1 AND i.installation_id=o.installation_id AND i.controller_epoch=o.controller_epoch
 JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
 JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=?
 JOIN provider_connections c ON c.id=n.provider_connection_id AND c.current_revision_id=o.connection_revision_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
 JOIN checkout_storage_versions v ON v.owner_id=b.owner_id AND v.id=?
 JOIN checkout_storage_replicas r ON r.owner_id=v.owner_id AND r.version_id=v.id AND r.id=? AND r.kind='registry' AND r.location_ref=?
 WHERE b.owner_id=? AND a.id=? AND a.generation=? AND a.control_version=? AND a.purpose='tenant' AND a.desired_state='present'
 AND a.runtime_identity_id=? AND a.node_id=? AND ri.native_id=? AND o.id=? AND o.installation_id=? AND o.connection_revision_id=?
 AND o.generation=a.generation AND o.control_version=a.control_version AND o.state='running' AND o.owner_token IS NOT NULL AND o.locked_until_ms>=?
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims gc WHERE gc.owner_id=r.owner_id AND gc.version_id=r.version_id)
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)`;
function args(input:StagedReplicaPreparation,now:number){
  const i=input.identity,r=input.replica;
  return [r.backendKind??"docker",r.versionId,r.sourceReplicaId,r.sourceTargetRef,input.ownerId,i.allocationId,i.generation,i.controlVersion,i.runtimeIdentityId,input.nodeId,input.engineId,i.operationId,i.installationId,input.revisionId,now];
}

/** Native receiver ACKs never add a logical version or consumer-retained charge. */
export class SQLiteCheckoutStaging {
  constructor(private readonly db:Storage,private readonly now:()=>number=Date.now){}
  private readRow(identity:ProvisionIdentity,versionId:string){
    return this.db.get<StageRow>("SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE allocation_id=? AND generation=? AND version_id=?",[identity.allocationId,identity.generation,versionId]);
  }
  private async authorize(input:StagedReplicaPreparation):Promise<AuthorityRow>{
    const i=input.identity,r=input.replica;
    if(i.purpose!=="tenant"||input.revisionId!==i.connectionRevisionId||!uuid.test(r.replicaId)||!uuid.test(r.versionId)||!uuid.test(r.sourceReplicaId))throw fail();
    const row=await this.db.get<AuthorityRow>("SELECT b.binding_json,ri.engine_storage_json,ri.native_id,v.view_json version_json,r.evidence_json "+active,args(input,this.now()));
    if(!row)throw fail();
    const bound=JSON.parse(row.binding_json) as ResolvedCheckout;
    const frozen=bound.registrySources?.find(s=>s.versionId===r.versionId);
    if(!frozen||frozen.replicaId!==r.sourceReplicaId||frozen.targetRef!==r.sourceTargetRef||!isDeepStrictEqual(frozen.proof,r.sourceProof)||
      !isDeepStrictEqual(RegistryClosureProofSchema.parse(JSON.parse(row.evidence_json)),r.sourceProof))throw fail();
    const version=StorageVersionViewSchema.parse(JSON.parse(row.version_json));
    if(version.kind!==r.kind||!isDeepStrictEqual(version.parentVersionIds,r.parentVersionIds)||
      (version.kind==="workspace" ? version.slotId!==r.slotId : r.slotId!==undefined))throw fail();
    const storage=JSON.parse(row.engine_storage_json) as {kind:string;path:string};
    const backend=r.backendKind??"docker",path=backend==="hyperv"?win32:posix;
    if(storage.kind!=="local"||!path.isAbsolute(storage.path)||("sha256:"+hash(storage.path))!==input.backingPathDigest)throw fail();
    if(backend!=="docker"){
      const request=r.nativeRequest,parsed=VmNativeArchiveStageSelectionSchema.safeParse(request?.selection);
      if(!parsed.success||request?.nativeRuntimeNamespaceId!==input.engineId||r.expectedImageIds!==undefined)throw fail();
      const selection=parsed.data,slot=selection.slot;
      if(!isDeepStrictEqual(selection.identity,i)||selection.ownerId!==input.ownerId||
        selection.versionId!==r.versionId||selection.replicaId!==r.replicaId||selection.sourceReplicaId!==r.sourceReplicaId||
        !isDeepStrictEqual(selection.root,r.sourceProof.root)||!isDeepStrictEqual(selection.parentVersionIds,r.parentVersionIds)||
        selection.backingPathDigest!==input.backingPathDigest||slot.kind!==r.kind||(slot.kind==="workspace"&&slot.slotId!==r.slotId)||
        selection.format!==(backend==="hyperv"?"vhdx":"raw-disk")||selection.members.some(m=>!r.sourceProof.objects.some(o=>o.source==="delta"&&o.digest===m.digest&&o.sizeBytes===m.sizeBytes)))throw fail();
      const location=backend==="tart"?"tart-archive:"+input.engineId+":"+r.replicaId:
        win32.join(storage.path,".hitchlet-hyperv-registry",i.allocationId,r.replicaId,selection.members.at(-1)!.name);
      if(r.locationRef!==location)throw fail();
    }else if(r.kind==="system"){
      if(r.nativeRequest!==undefined||r.expectedImageIds?.length!==2||new Set(r.expectedImageIds).size!==2||
        r.expectedImageIds.some(id=>!digest.test(id)||!r.sourceProof.objects.some(o=>o.source==="delta"&&o.digest===id))||
        r.locationRef!=="docker-image:"+r.expectedImageIds[0])throw fail();
    }else{
      if(r.expectedImageIds!==undefined)throw fail();
      if(r.locationRef!=="docker-overlay:"+posix.join(storage.path,".hitchlet-checkout-"+i.runtimeIdentityId,"replicas",r.replicaId,"upper"))throw fail();
      const request=r.nativeRequest;
      if(!request||request.ownerId!==input.ownerId||request.versionId!==r.versionId||request.replicaId!==r.replicaId||request.sourceReplicaId!==r.sourceReplicaId||request.operationId!==i.operationId||
        request.installationId!==i.installationId||request.runtimeIdentityId!==i.runtimeIdentityId||request.nativeEngineId!==input.engineId||request.backingPathDigest!==input.backingPathDigest||
        request.kind!=="workspace"||request.slotId!==r.slotId||request.format!=="docker-overlay-pax"||!isDeepStrictEqual(request.root,r.sourceProof.root)||!isDeepStrictEqual(request.parentVersionIds,r.parentVersionIds))throw fail();
      const member=Array.isArray(request.members)&&request.members.length===1?request.members[0]:undefined;
      if(!member||member.name!=="upper.tar"||member.kind!=="blob"||member.mediaType!=="application/octet-stream"||member.source!=="delta"||!r.sourceProof.objects.some(x=>x.source===member.source&&x.digest===member.digest&&x.sizeBytes===member.sizeBytes))throw fail();
    }
    return row;
  }
  /** Persist original intent before any target native mutation, permitting deterministic lost-ACK recovery. */
  async prepareStagedReplica(input:StagedReplicaPreparation):Promise<void>{
    const r=input.replica,i=input.identity,encoded=json(input);
    const old=await this.readRow(i,r.versionId);
    if(old){if(old.prepared_json!==encoded||old.cleanup_json)throw fail();return;}
    const proof=await this.authorize(input);
    await this.db.run("INSERT INTO checkout_storage_staged_replicas(allocation_id,generation,provision_operation_id,owner_id,version_id,replica_id,source_replica_id,prepared_json) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 "+active+" AND b.binding_json=? AND r.evidence_json=?) ON CONFLICT DO NOTHING",
      [i.allocationId,i.generation,i.operationId,input.ownerId,r.versionId,r.replicaId,r.sourceReplicaId,encoded,...args(input,this.now()),proof.binding_json,proof.evidence_json]);
    if((await this.readRow(i,r.versionId))?.prepared_json!==encoded)throw fail();
  }
  /** Each actual native receiver receipt settles independently; final workload READY still requires the whole selected set. */
  async recordStagedReplicas(batch:StagedReplicaBatch):Promise<void>{
    const i=batch.identity;if(!batch.replicas.length)throw fail();
    const statements=[];
    for(const r of batch.replicas){
      const input=preparation(batch,r),encoded=json(input),receipt=json(r);
      const old=await this.readRow(i,r.versionId);
      if(!old||old.prepared_json!==encoded||old.cleanup_json||!Number.isSafeInteger(r.chargedBytes)||r.chargedBytes<0||!r.evidenceId||!digest.test(r.nativeIdentity)||
        ((r.backendKind??"docker")==="docker"&&r.kind==="system"&&(r.locationRef!=="docker-image:"+r.nativeIdentity||!r.expectedImageIds?.includes(r.nativeIdentity)))||
        (r.backendKind==="hyperv"&&!r.nativeReceipt)||(r.backendKind!=="hyperv"&&r.nativeReceipt!==undefined))throw fail();
      if(r.backendKind==="hyperv"){
        const native=r.nativeReceipt!,layers=hyperVVhdxChainSchema.safeParse(native.layers);
        if(native.status!=="staged"||native.replicaId!==r.replicaId||native.locationRef!==r.locationRef||native.evidenceId!==r.evidenceId||
          native.nativeIdentity!==r.nativeIdentity||native.chargedBytes!==r.chargedBytes||!layers.success||layers.data.at(-1)?.path!==r.locationRef||
          (r.kind==="workspace"?!hyperVWorkspaceIdentitySchema.safeParse(native.workspace).success:native.workspace!==undefined))throw fail();
      }
      if(old.receipt_json){if(old.receipt_json!==receipt)throw fail();continue;}
      const proof=await this.authorize(input);
      statements.push({kind:"run" as const,sql:"UPDATE checkout_storage_staged_replicas SET receipt_json=? WHERE allocation_id=? AND generation=? AND version_id=? AND prepared_json=? AND receipt_json IS NULL AND cleanup_json IS NULL AND EXISTS(SELECT 1 "+active+" AND b.binding_json=? AND r.evidence_json=?)",params:[receipt,i.allocationId,i.generation,r.versionId,encoded,...args(input,this.now()),proof.binding_json,proof.evidence_json],expectChanges:1});
    }
    if(statements.length)await this.db.batchTransaction(statements);
  }
  /** Prepared native commands remain available even when the original stage ACK was lost. */
  async readStageCleanup(identity:ProvisionIdentity):Promise<readonly StagedReplicaCleanupEntry[]>{
    const rows=await this.db.all<StageRow>(`SELECT s.prepared_json,s.receipt_json,s.cleanup_json FROM checkout_storage_staged_replicas s
      JOIN allocations a ON a.id=s.allocation_id AND a.generation=s.generation AND a.runtime_identity_id=?
      JOIN operations o ON o.id=s.provision_operation_id AND o.installation_id=?
      WHERE s.allocation_id=? AND s.generation=? ORDER BY s.version_id`,
      [identity.runtimeIdentityId,identity.installationId,identity.allocationId,identity.generation]);
    return rows.map(row=>({prepared:JSON.parse(row.prepared_json) as StagedReplicaPreparation,...(row.receipt_json?{receipt:JSON.parse(row.receipt_json) as StagedReplicaReceipt}:{}),cleaned:row.cleanup_json!==null}));
  }
  /** An authenticated native absence can settle scratch for this current cleanup only. */
  async recordStageCleanup(input:StagedReplicaCleanup):Promise<void>{
    const i=input.identity;
    if(input.kind!=="absent"||!input.evidenceId)throw fail();
    const row=await this.db.get<StageRow>("SELECT prepared_json,receipt_json,cleanup_json FROM checkout_storage_staged_replicas WHERE allocation_id=? AND generation=? AND replica_id=?",[i.allocationId,i.generation,input.replicaId]);
    if(!row)throw fail();
    const prepared=JSON.parse(row.prepared_json) as StagedReplicaPreparation;
    if(prepared.identity.installationId!==i.installationId||prepared.identity.runtimeIdentityId!==i.runtimeIdentityId||prepared.replica.locationRef!==input.locationRef||prepared.replica.replicaId!==input.replicaId)throw fail();
    // Replayed cleanup may use a renewed owner token; the exact stable observation and original native reference must agree.
    const proof=json({cleanupOperationId:input.cleanupOperationId,replicaId:input.replicaId,locationRef:input.locationRef,evidenceId:input.evidenceId,kind:input.kind});
    if(row.cleanup_json){if(row.cleanup_json!==proof)throw fail();return;}
    const changed=await this.db.run(`UPDATE checkout_storage_staged_replicas SET cleanup_json=?
      WHERE allocation_id=? AND generation=? AND replica_id=? AND prepared_json=? AND cleanup_json IS NULL
      AND EXISTS(SELECT 1 FROM allocations a JOIN operations o ON o.allocation_id=a.id AND o.id=?
      JOIN installations j ON j.singleton=1 AND j.installation_id=o.installation_id AND j.controller_epoch=o.controller_epoch
      WHERE a.id=? AND a.generation=? AND a.control_version=? AND a.runtime_identity_id=? AND a.purpose='tenant'
      AND o.kind='allocation.cleanup' AND o.state='running' AND o.owner_token=? AND o.control_version=a.control_version AND o.generation=a.generation
      AND o.locked_until_ms>=? AND o.installation_id=?)`,
      [proof,i.allocationId,i.generation,input.replicaId,row.prepared_json,input.cleanupOperationId,i.allocationId,i.generation,i.controlVersion,i.runtimeIdentityId,input.ownerToken,this.now(),i.installationId]);
    if(changed.changes!==1n){
      const current=await this.db.get<{cleanup_json:string}>("SELECT cleanup_json FROM checkout_storage_staged_replicas WHERE allocation_id=? AND generation=? AND replica_id=?",[i.allocationId,i.generation,input.replicaId]);
      if(current?.cleanup_json!==proof)throw fail();
    }
  }
  /** Recover only this allocation's staged scratch; no cross-Ticket cache lookup. */
  async readStagedReplicas(identity:ProvisionIdentity):Promise<readonly StagedReplicaReceipt[]>{
    const rows=await this.db.all<{receipt_json:string}>(`SELECT s.receipt_json FROM checkout_storage_staged_replicas s
      JOIN allocations a ON a.id=s.allocation_id AND a.generation=s.generation AND a.runtime_identity_id=?
      JOIN operations o ON o.id=s.provision_operation_id AND o.installation_id=?
      WHERE s.allocation_id=? AND s.generation=? AND s.receipt_json IS NOT NULL AND s.cleanup_json IS NULL ORDER BY s.version_id`,
      [identity.runtimeIdentityId,identity.installationId,identity.allocationId,identity.generation]);
    return rows.map(row=>JSON.parse(row.receipt_json) as StagedReplicaReceipt);
  }
}
