import {randomUUID} from "node:crypto";
import {RegistryArchive,RegistryArchiveWorker} from "@hitchlet/images";
import {ArtifactRegistryError,registryPinTag} from "@hitchlet/oci-client";
import {CapturePlanSchema,RegistryClosureProofSchema} from "@hitchlet/contracts/internal";
import {SaveReceiptSchema} from "@hitchlet/contracts";
import {CheckoutStorageError,type LocalCapturedReplica} from "@hitchlet/resources/checkout-storage";
import type {Storage} from "@hitchlet/sqlite";
import {SQLiteCheckoutStorage,type ArchivePlanningGroup,type StorageContentSource} from "@hitchlet/sqlite/checkout-storage";
import type {DeviceChannels} from "../../../entrypoints/device-channel/channels.js";
import {CheckoutArchiveQueue} from "../../../workflows/manage-storage/checkout-archive-queue.js";
import {DeviceNativeArchiveSource,dockerImageArchiveSelection,dockerWorkspaceArchiveSelection,dockerBlankWorkspaceParentSelection,verifiedDockerBlankWorkspaceParent,type VerifiedDockerWorkspaceParent} from "./device-native-archive-source.js";
import {RegistryArchiveTransfer} from "./registry-upload-tasks.js";
import type {CheckoutRegistryTargets} from "./checkout-registry-targets.js";

const unavailable=()=>new CheckoutStorageError("storage_unavailable","archive_source_unconfirmed");

/** The owner ledger, not the caller, determines the retained source and original save. */
async function openSource(db:Storage,channels:DeviceChannels,stop:AbortSignal,targets:CheckoutRegistryTargets,ownerId:string,operationId:string,versionId:string,sources:readonly StorageContentSource[],sourceRef?:string,frozenTarget?:string){
  const version=sources.find(s=>s.version.view.versionId===versionId);
  if(!version)throw unavailable();
  for(const r of version.replicas){
    if(r.kind!=="local"||r.version_id!==versionId||(sourceRef!==undefined&&sourceRef!==r.id))continue;
    const replica=JSON.parse(r.evidence_json) as LocalCapturedReplica;
    const authority=replica.releaseAuthority;
    if(!authority||authority.backendKind!=="docker"||replica.replicaId!==r.id||replica.locationRef!==r.location_ref)continue;
    const row=await db.get<{plan_json:string;receipt_json:string;stop_point_id:string;released_at_ms:bigint;site_id:string;enrollment_id:string;installation_id:string;runtime_identity_id:string;native_id:string;node_id:string;revision_id:string}>(`
      SELECT o.plan_json,o.receipt_json,f.stop_point_id,f.released_at_ms,m.site_id,e.id enrollment_id,
        i.installation_id,n.runtime_identity_id,ri.native_id,n.id node_id,c.current_revision_id revision_id
      FROM checkout_storage_replicas s
      JOIN checkout_storage_operations o ON o.owner_id=s.owner_id AND o.id=? AND o.kind='save' AND o.state='completed'
      JOIN checkout_storage_return_confirmations f ON f.owner_id=o.owner_id AND f.save_operation_id=o.id AND f.released_at_ms IS NOT NULL
      JOIN nodes n ON n.id=? AND n.runtime_identity_id=? AND n.backend_kind='docker'
      JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.native_id=? AND ri.backend_kind='docker'
      JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
      JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
      JOIN machines m ON m.id=n.machine_id JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL
      JOIN installations i ON i.singleton=1
      WHERE s.owner_id=? AND s.id=? AND s.version_id=? AND s.location_ref=? AND s.evidence_json=?
        AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=s.owner_id AND gc.replica_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims gc WHERE gc.owner_id=s.owner_id AND gc.version_id=s.version_id)`,
      [authority.saveFence.operationId,authority.nodeId,authority.identity.runtimeIdentityId,authority.nativeRuntimeNamespaceId,ownerId,r.id,versionId,r.location_ref,r.evidence_json]);
    if(!row)continue;
    const plan=CapturePlanSchema.parse(JSON.parse(row.plan_json));
    const receipt=SaveReceiptSchema.parse(JSON.parse(row.receipt_json));
    if(receipt.kind!=="checkout"&&receipt.kind!=="versions")continue;
    const system=receipt.system;
    const view=version.version.view;
    const evidence={ownerId,replicaRow:r,version:{versionId,kind:view.kind,parentVersionIds:view.parentVersionIds,logicalBytes:view.logicalBytes,...(view.kind==="workspace"&&{slotId:view.slotId})},replica,
      save:{ownerId,id:authority.saveFence.operationId,plan,receipt:{operationId:receipt.operationId,stopPointId:receipt.stopPointId,system:system??null,workspaces:receipt.workspaces},returnConfirmation:{saveOperationId:authority.saveFence.operationId,stopPointId:row.stop_point_id,releasedAtMs:Number(row.released_at_ms)}}};
    const binding={engineId:row.native_id,nodeId:row.node_id,nativeRuntimeNamespaceId:row.native_id,installationId:row.installation_id,runtimeIdentityId:row.runtime_identity_id,connectionRevisionId:row.revision_id};
    const target=frozenTarget??targets.targetForSite(row.site_id);
    if(!target)throw unavailable();
    const archive={ownerId,operationId,sourceRef:r.id};
    if(view.kind==="system"){
      const selection=dockerImageArchiveSelection(archive,evidence,binding);
      return {source:new DeviceNativeArchiveSource(channels,row.enrollment_id,stop,selection),target,sourceRef:r.id};
    }
    const parent=sources.find(s=>s.version.view.versionId===view.parentVersionIds[0]);
    const parentRow=parent?.replicas.find(x=>x.kind==="registry"&&x.location_ref===target);
    const closure=parentRow&&RegistryClosureProofSchema.parse(JSON.parse(parentRow.evidence_json));
    const parentView=parent?.version.view;
    const seedRow=parent?.replicas.find(x=>x.kind==="local"&&x.location_ref==="blank:workspace");
    let retained:VerifiedDockerWorkspaceParent|undefined=parent&&parentRow&&closure?{
      ownerId,versionId:parent.version.view.versionId,targetRef:target,closure,...(parentView?.kind==="workspace"&&{slotId:parentView.slotId}),
      ...(seedRow&&{blankSeedReplicaId:seedRow.id}),
    }:undefined;
    // Native blank parent publication is an original pinned archive planning effect; the child cannot claim until H reads back the exact seed.
    if(!retained&&!frozenTarget&&seedRow&&parentView?.kind==="workspace"){
      const seed=dockerBlankWorkspaceParentSelection(archive,evidence,binding,{ownerId,version:parentView,replicaRow:seedRow});
      const seedSource=new DeviceNativeArchiveSource(channels,row.enrollment_id,stop,seed);
      const description=await seedSource.describe();
      const seedTarget={targetRef:target,replicaId:randomUUID()};
      const reader=new RegistryArchive(targets.repository);
      let proof;
      try{proof=await reader.verifyReplica(operationId,seedTarget.replicaId,description.manifest,target,description.objects);}
      catch(error){
        if(!(error instanceof ArtifactRegistryError)||error.reason!=="artifact_missing")throw error;
        const direct=new RegistryArchiveTransfer(channels,{resolveSource:async(op,ref)=>{
          if(op!==operationId||ref!==seedRow.id)throw unavailable();
          return seedSource;
        },resolveTarget:targets.endpoint,registryPinTag});
        await direct.transferObjects(operationId,seedRow.id,target,description.objects);
        proof=await reader.verifyReplica(operationId,seedTarget.replicaId,description.manifest,target,description.objects);
      }
      retained=verifiedDockerBlankWorkspaceParent(seed,description,seedTarget,proof);
      await new SQLiteCheckoutStorage(db).registerBlankArchiveParent(ownerId,operationId,parentView.versionId,seedRow.id,target,proof);
    }
    const selection=dockerWorkspaceArchiveSelection(archive,evidence,binding,retained);
    return {source:new DeviceNativeArchiveSource(channels,row.enrollment_id,stop,selection.selection,selection.retainedParent),target,sourceRef:r.id};
  }
  throw unavailable();
}

export function createCheckoutArchiveServing(db:Storage,channels:DeviceChannels,targets:CheckoutRegistryTargets,report:()=>void,concurrency=4){
  const stop=new AbortController();
  const ledger=new SQLiteCheckoutStorage(db);
  const open=(ownerId:string,operationId:string,versionId:string,sources:readonly StorageContentSource[],sourceRef?:string,target?:string)=>openSource(db,channels,stop.signal,targets,ownerId,operationId,versionId,sources,sourceRef,target);
  const planner=async(group:ArchivePlanningGroup)=>Promise.all(group.versions.map(async v=>{
    const selected=await open(group.ownerId,group.operationId,v.versionId,v.sources);
    const target=selected.target;
    const description=await selected.source.describe();
    return {versionId:v.versionId,replicaId:randomUUID(),locationRef:target,sourceRef:selected.sourceRef,root:description.manifest,objects:description.objects};
  }));
  const queue=new CheckoutArchiveQueue(ledger,planner,{stop:stop.signal});
  const transfer=new RegistryArchiveTransfer(channels,{resolveSource:async(operationId,sourceRef)=>{
    const selected=await ledger.archiveQueueSource(operationId,sourceRef);
    return (await open(selected.ownerId,operationId,selected.versionId,selected.sources,sourceRef,selected.targetRef)).source;
  },resolveTarget:targets.endpoint,registryPinTag});
  const worker=new RegistryArchiveWorker(queue,transfer,new RegistryArchive(targets.repository),stop.signal);
  let running:Promise<void>|undefined;let dirty=false,automatic=false;
  function wake(auto=false){
    if(stop.signal.aborted)return;
    dirty=true;automatic=automatic||auto;if(running)return;
    const drain=async()=>{while(!stop.signal.aborted&&await worker.reconcile()){}};
    running=(async()=>{
      while(dirty&&!stop.signal.aborted){
        dirty=false;
        if(automatic){
          automatic=false;
          try{
            for(const item of await ledger.automaticArchiveCandidates()){
              stop.signal.throwIfAborted();
              if(item.backendKind==="docker"&&targets.automaticForSite(item.siteId,item.kind))
                await ledger.enqueueAutomaticArchive(item.ownerId,item.saveOperationId,item.resource).catch(()=>{if(!stop.signal.aborted)report();});
            }
          }catch{if(!stop.signal.aborted)report();}
        }
        // One shared worker coalesces matching closures; unrelated targets/owners progress independently.
        await Promise.allSettled(Array.from({length:concurrency},async()=>{
          try{await drain();}catch{if(!stop.signal.aborted)report();}
        }));
      }
    })().finally(()=>{running=undefined;if(dirty)wake();});
  }
  return {wake,async close(){stop.abort();queue.close();await running;}};
}
