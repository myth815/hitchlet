import {randomUUID} from "node:crypto";
import {RegistryArchive,RegistryArchiveWorker} from "@hitchlet/images";
import {registryPinTag} from "@hitchlet/oci-client";
import {CapturePlanSchema} from "@hitchlet/contracts/internal";
import {SaveReceiptSchema} from "@hitchlet/contracts";
import {CheckoutStorageError,type LocalCapturedReplica} from "@hitchlet/resources/checkout-storage";
import type {Storage} from "@hitchlet/sqlite";
import {SQLiteCheckoutStorage,type ArchivePlanningGroup,type StorageContentSource} from "@hitchlet/sqlite/checkout-storage";
import type {DeviceChannels} from "../../../entrypoints/device-channel/channels.js";
import {CheckoutArchiveQueue} from "../../../workflows/manage-storage/checkout-archive-queue.js";
import {DeviceNativeArchiveSource,dockerImageArchiveSelection} from "./device-native-archive-source.js";
import {RegistryArchiveTransfer} from "./registry-upload-tasks.js";
import type {CheckoutRegistryTargets} from "./checkout-registry-targets.js";

const unavailable=()=>new CheckoutStorageError("storage_unavailable","archive_source_unconfirmed");

/** The owner ledger, not the caller, determines the retained source and original save. */
async function openSource(db:Storage,channels:DeviceChannels,stop:AbortSignal,ownerId:string,operationId:string,versionId:string,sources:readonly StorageContentSource[],sourceRef?:string){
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
    const evidence={ownerId,replicaRow:r,version:{versionId,kind:version.version.view.kind,parentVersionIds:version.version.view.parentVersionIds,logicalBytes:version.version.view.logicalBytes},replica,
      save:{ownerId,id:authority.saveFence.operationId,plan,receipt:{operationId:receipt.operationId,stopPointId:receipt.stopPointId,system:system??null},returnConfirmation:{saveOperationId:authority.saveFence.operationId,stopPointId:row.stop_point_id,releasedAtMs:Number(row.released_at_ms)}}};
    const selection=dockerImageArchiveSelection({ownerId,operationId,sourceRef:r.id},evidence,{engineId:row.native_id,nodeId:row.node_id,nativeRuntimeNamespaceId:row.native_id,installationId:row.installation_id,runtimeIdentityId:row.runtime_identity_id,connectionRevisionId:row.revision_id});
    return {source:new DeviceNativeArchiveSource(channels,row.enrollment_id,stop,selection),siteId:row.site_id,sourceRef:r.id};
  }
  throw unavailable();
}

export function createCheckoutArchiveServing(db:Storage,channels:DeviceChannels,targets:CheckoutRegistryTargets,report:()=>void){
  const stop=new AbortController();
  const ledger=new SQLiteCheckoutStorage(db);
  const open=(ownerId:string,operationId:string,versionId:string,sources:readonly StorageContentSource[],sourceRef?:string)=>openSource(db,channels,stop.signal,ownerId,operationId,versionId,sources,sourceRef);
  const planner=async(group:ArchivePlanningGroup)=>Promise.all(group.versions.map(async v=>{
    const selected=await open(group.ownerId,group.operationId,v.versionId,v.sources);
    const target=targets.targetForSite(selected.siteId);
    if(!target)throw unavailable();
    const description=await selected.source.describe();
    return {versionId:v.versionId,replicaId:randomUUID(),locationRef:target,sourceRef:selected.sourceRef,root:description.manifest,objects:description.objects};
  }));
  const queue=new CheckoutArchiveQueue(ledger,planner,{stop:stop.signal});
  const transfer=new RegistryArchiveTransfer(channels,{resolveSource:async(operationId,sourceRef)=>{
    const selected=await ledger.archiveQueueSource(operationId,sourceRef);
    return (await open(selected.ownerId,operationId,selected.versionId,selected.sources,sourceRef)).source;
  },resolveTarget:targets.endpoint,registryPinTag});
  const worker=new RegistryArchiveWorker(queue,transfer,new RegistryArchive(targets.repository),stop.signal);
  let running:Promise<void>|undefined;let dirty=false;
  function wake(){
    if(stop.signal.aborted)return;
    dirty=true;if(running)return;
    running=(async()=>{while(dirty&&!stop.signal.aborted){dirty=false;while(!stop.signal.aborted&&await worker.reconcile()){} }})().catch(()=>{if(!stop.signal.aborted)report();}).finally(()=>{running=undefined;if(dirty)wake();});
  }
  return {wake,async close(){stop.abort();queue.close();await running;}};
}
