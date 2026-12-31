import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ArtifactRepositorySchema, ArtifactSourceSchema, ArtifactRegistryCredentialSchema, SaveArtifactSourceSchema } from "@hitchlet/contracts";
import type {RegistryObjectRef} from "@hitchlet/contracts/internal";
import {ArtifactRegistryError, DistributionRepository,privateRegistryPrefix} from "@hitchlet/oci-client";
import {SQLiteArtifactSourceStore} from "@hitchlet/sqlite/images";
import type {Storage} from "@hitchlet/sqlite";
import type {SecretReader} from "@hitchlet/runtime-client";

const repository=ArtifactRepositorySchema.refine(value=>value.startsWith(privateRegistryPrefix),"Storage Registry repositories are private");
const source=z.union([
  z.strictObject({artifactSourceId:ArtifactSourceSchema.shape.id,repository}),
  z.strictObject({origin:SaveArtifactSourceSchema.shape.origin,credentialRef:z.string().min(1).optional(),repository}),
]);
const target=z.strictObject({id:z.uuid(),siteIds:z.array(z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u)).default([]),sources:z.strictObject({artifact:source,delta:source,snapshot:source}),autoArchive:z.strictObject({checkout:z.boolean().default(true),system:z.boolean().default(true),workspace:z.boolean().default(true)}).default({checkout:true,system:true,workspace:true})});
const configuration=z.strictObject({targets:z.array(target).min(1),defaultTargetId:z.uuid().optional()}).superRefine((value,ctx)=>{
  const ids=value.targets.map(x=>x.id);
  const sites=value.targets.flatMap(x=>x.siteIds);
  if(new Set(ids).size!==ids.length||new Set(sites).size!==sites.length||(value.defaultTargetId&&!ids.includes(value.defaultTargetId)))
    ctx.addIssue({code:"custom",message:"Duplicate or unknown Storage Registry target"});
});

/** Logical Registry categories map to operator-configured independent endpoints, invisible to consumers. */
export async function createCheckoutRegistryTargets(storage:Storage,secrets:SecretReader|undefined,file:string){
  const config=configuration.parse(JSON.parse(await readFile(file,"utf8")));
  const catalog=new SQLiteArtifactSourceStore(storage);
  const byId=new Map(config.targets.map(t=>[t.id,t]));
  const bySite=new Map(config.targets.flatMap(t=>t.siteIds.map(site=>[site,t.id] as const)));
  async function endpoint(targetRef:string,kind:RegistryObjectRef["source"]){
    const configured=byId.get(targetRef)?.sources[kind];
    if(!configured)throw new ArtifactRegistryError("registry_unavailable");
    const record="artifactSourceId" in configured ? await catalog.find(configured.artifactSourceId) : undefined;
    if("artifactSourceId" in configured&&!record)throw new ArtifactRegistryError("registry_unavailable");
    const origin=record?.source.origin??("origin" in configured?configured.origin:undefined);
    if(!origin)throw new ArtifactRegistryError("registry_unavailable");
    const credentialRef=record?.credentialRef??("credentialRef" in configured?configured.credentialRef:undefined);
    if(credentialRef&&!secrets)throw new ArtifactRegistryError("registry_auth_required");
    const credential=credentialRef?ArtifactRegistryCredentialSchema.parse(JSON.parse(await secrets!.get(credentialRef))):undefined;
    return {origin,repository:configured.repository,...(credential&&{credential})};
  }
  const targetForSite=(siteId:string)=>bySite.get(siteId)??config.defaultTargetId;
  return {endpoint,targetForSite,
    automaticForSite:(siteId:string,kind:"checkout"|"system"|"workspace")=>{
      const id=targetForSite(siteId);return !!id&&byId.get(id)?.autoArchive[kind]===true;
    },
    repository:async(targetRef:string,kind:RegistryObjectRef["source"])=>{
      const ep=await endpoint(targetRef,kind);return new DistributionRepository(ep.origin,ep.repository,ep.credential);
    }};
}
export type CheckoutRegistryTargets=Awaited<ReturnType<typeof createCheckoutRegistryTargets>>;
