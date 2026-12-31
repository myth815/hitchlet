import { z } from "zod";
import { OciDigestSchema } from "@hitchlet/contracts";
import { ArtifactRegistryError } from "./session.js";
import {
  checkDescriptor,
  collectBytes,
  registryPinTag,
  verifyBlobStream,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
} from "./content.js";
import { diskChildCheck, diskSource, isDiskPage } from "./disk-archive.js";

/** Source-qualified original descriptor from Storage. */
export interface ReplicaClosureRef {
  readonly source: "artifact" | "delta" | "snapshot";
  readonly digest: string;
  readonly sizeBytes: number;
}

/** A verified member's exact access form, exposed only to an authorized closure reader. */
export type ReplicaClosureEntry =
  | {
      readonly source: ReplicaClosureRef["source"];
      readonly kind: "blob";
      readonly descriptor: OciDescriptor;
    }
  | {
      readonly source: ReplicaClosureRef["source"];
      readonly kind: "manifest";
      readonly descriptor: OciDescriptor;
      readonly manifest: OciManifest;
      readonly nativeFormat?: z.output<typeof configSchema>["format"];
    };

const nativeType = "application/vnd.hitchlet.native-replica.v1+json";
const count = z.number().int().safe().nonnegative();
const objectSchema = z
  .object({
    source: z.enum(["artifact", "delta", "snapshot"]),
    digest: OciDigestSchema,
    sizeBytes: count,
  })
  .strict();
const configSchema = z
  .object({
    schemaVersion: z.literal(1),
    format: z.enum([
      "vhdx",
      "oci",
      "filesystem",
      "docker-overlay-pax",
      "raw-disk",
      "checkpoint",
    ]),
    parents: z.array(objectSchema).optional(),
    members: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u),
            offset: count,
            fileSizeBytes: count,
            object: objectSchema,
          })
          .strict(),
      )
      .min(1),
    ociManifest: OciDigestSchema.optional(),
    parentVersionIds: z.array(z.string().min(1).max(128)).optional(),
  })
  .strict();
function invalid(): never {
  throw new ArtifactRegistryError("artifact_invalid");
}
function key(ref: ReplicaClosureRef): string {
  return ref.source + "/" + ref.digest;
}
function refOf(
  source: ReplicaClosureRef["source"],
  descriptor: OciDescriptor,
): ReplicaClosureRef {
  return { source, digest: descriptor.digest, sizeBytes: descriptor.size };
}
function exact(expected: ReplicaClosureRef, descriptor: OciDescriptor): void {
  if (
    expected.digest !== descriptor.digest ||
    expected.sizeBytes !== descriptor.size
  )
    invalid();
}

/**
 * Independently verifies receiving Registry pins, configs, and blob content
 * addresses. Native configs bind ranges and exact parent sources; no payload
 * is reread except bounded config/manifest bytes (Distribution HEAD checks
 * the remaining object's recorded digest and size).
 */
export async function verifyReplicaClosure(
  root: ReplicaClosureRef,
  resolve: (
    source: ReplicaClosureRef["source"],
  ) => Promise<OciContentRepository>,
  planned: readonly ReplicaClosureRef[] = [],
  observe?: (entry: ReplicaClosureEntry) => void,
): Promise<readonly ReplicaClosureRef[]> {
  const checked = new Map<string, ReplicaClosureRef>(),
    blobs = new Set<string>(),
    manifests = new Set<string>(),
    active = new Set<string>();
  const repositories = new Map<
    ReplicaClosureRef["source"],
    Promise<OciContentRepository>
  >();
  function repository(
    source: ReplicaClosureRef["source"],
  ): Promise<OciContentRepository> {
    const previous = repositories.get(source);
    if (previous) return previous;
    const opened = resolve(source);
    repositories.set(source, opened);
    return opened;
  }
  function record(object: ReplicaClosureRef): void {
    const previous = checked.get(key(object));
    if (previous && previous.sizeBytes !== object.sizeBytes) invalid();
    checked.set(key(object), object);
  }
  async function blob(
    source: ReplicaClosureRef["source"],
    descriptor: OciDescriptor,
  ): Promise<void> {
    const object = refOf(source, descriptor),
      id = key(object);
    record(object);
    if (blobs.has(id)) return;
    if (!(await (await repository(source)).hasBlob(descriptor)))
      throw new ArtifactRegistryError("artifact_missing");
    blobs.add(id);
    observe?.({ source, kind: "blob", descriptor });
  }
  async function document(
    object: ReplicaClosureRef,
    edge?: OciDescriptor,
  ): Promise<OciManifest> {
    const manifest = await (
      await repository(object.source)
    ).manifest(registryPinTag(object.digest));
    exact(object, manifest.descriptor);
    if (edge) checkDescriptor(edge, manifest.descriptor);
    return manifest;
  }
  async function visit(
    object: ReplicaClosureRef,
    manifest: OciManifest,
    nativeMember = false,
  ): Promise<void> {
    const id = key(object);
    exact(object, manifest.descriptor);
    if (active.has(id)) invalid();
    if (manifests.has(id)) {
      record(object);
      return;
    }
    active.add(id);
    const value = manifest.document,
      diskKind = diskSource(manifest);
    let nativeFormat: z.output<typeof configSchema>["format"] | undefined;
    if (diskKind && diskKind !== object.source) invalid();
    if (value.artifactType === nativeType) {
      if (
        nativeMember ||
        "manifests" in value ||
        value.config.mediaType !== nativeType ||
        value.subject
      )
        invalid();
      await blob(object.source, value.config);
      if (value.config.size > 4 * 1024 * 1024) invalid();
      const repo = await repository(object.source);
      const bytes = await collectBytes(
        verifyBlobStream(value.config, repo.openBlob(value.config)),
        value.config.size,
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString("utf8"));
      } catch {
        invalid();
      }
      const decoded = configSchema.safeParse(parsed);
      if (!decoded.success) invalid();
      const config = decoded.data;
      nativeFormat = config.format;
      if ((config.format === "oci") !== (config.ociManifest !== undefined))
        invalid();
      const names = new Set<string>(),
        members = new Map<string, ReplicaClosureRef>();
      for (const member of config.members) {
        if (
          names.has(member.name) ||
          member.object.source !== object.source ||
          member.offset > member.fileSizeBytes ||
          member.object.sizeBytes > member.fileSizeBytes - member.offset
        )
          invalid();
        names.add(member.name);
        const previous = members.get(member.object.digest);
        if (previous && previous.sizeBytes !== member.object.sizeBytes)
          invalid();
        members.set(member.object.digest, member.object);
      }
      for (const parent of config.parents ?? [])
        await visit(parent, await document(parent));
      const layerMembers = new Set<string>();
      for (const layer of value.layers) {
        const member = members.get(layer.digest);
        if (!member || layer.size !== member.sizeBytes) invalid();
        layerMembers.add(layer.digest);
        await blob(object.source, layer);
      }
      if (config.ociManifest) {
        const ociRoot = members.get(config.ociManifest);
        if (!ociRoot) invalid();
        const graph = new Set<string>(),
          visiting = new Set<string>(),
          nativeDocuments = new Set<string>();
        async function nativeOCI(
          member: ReplicaClosureRef,
          edge?: OciDescriptor,
        ): Promise<void> {
          const expected = members.get(member.digest);
          if (
            !expected ||
            expected.sizeBytes !== member.sizeBytes ||
            visiting.has(member.digest)
          )
            invalid();
          const current = await document(member, edge);
          if (nativeDocuments.has(member.digest)) return;
          visiting.add(member.digest);
          graph.add(member.digest);
          const currentValue = current.document;
          if (
            diskSource(current) ||
            isDiskPage(current) ||
            currentValue.artifactType === nativeType
          )
            invalid();
          if (currentValue.subject)
            await nativeOCI(
              refOf(object.source, currentValue.subject),
              currentValue.subject,
            );
          if ("manifests" in currentValue) {
            if (!currentValue.manifests.length) invalid();
            for (const child of currentValue.manifests)
              await nativeOCI(refOf(object.source, child), child);
          } else {
            for (const layer of [currentValue.config, ...currentValue.layers]) {
              const known = members.get(layer.digest);
              if (!known || known.sizeBytes !== layer.size) invalid();
              graph.add(layer.digest);
              await blob(object.source, layer);
            }
          }
          visiting.delete(member.digest);
          nativeDocuments.add(member.digest);
          record(member);
          manifests.add(key(member));
          observe?.({
            source: member.source,
            kind: "manifest",
            descriptor: current.descriptor,
            manifest: current,
          });
        }
        await nativeOCI(ociRoot);
        if (
          graph.size !== members.size ||
          [...members.keys()].some((digest) => !graph.has(digest)) ||
          [...members.keys()].some(
            (digest) =>
              !nativeDocuments.has(digest) && !layerMembers.has(digest),
          )
        )
          invalid();
      } else if (
        [...members.keys()].some((digest) => !layerMembers.has(digest))
      )
        invalid();
    } else {
      if (
        !nativeMember &&
        !diskKind &&
        !isDiskPage(manifest) &&
        object.source !== "artifact"
      )
        invalid();
      if (value.subject) {
        const subject = refOf(object.source, value.subject);
        await visit(
          subject,
          await document(subject, value.subject),
          nativeMember,
        );
      }
      if ("manifests" in value) {
        const validate = diskChildCheck(manifest);
        for (const edge of value.manifests) {
          let category = object.source;
          if (
            diskKind &&
            edge.annotations?.["io.hitchlet.disk.role"] === "parent"
          ) {
            const candidates = planned.filter(
              (item) =>
                item.digest === edge.digest &&
                item.sizeBytes === edge.size &&
                item.source !== "artifact",
            );
            if (candidates.length === 1) category = candidates[0]!.source;
          }
          let child = refOf(category, edge),
            dependency = await document(child, edge);
          const actualKind = diskSource(dependency);
          if (actualKind && actualKind !== category) {
            child = refOf(actualKind, edge);
            dependency = await document(child, edge);
          }
          validate(edge, dependency);
          await visit(child, dependency, nativeMember);
        }
      } else {
        for (const layer of [value.config, ...value.layers])
          await blob(object.source, layer);
      }
    }
    active.delete(id);
    manifests.add(id);
    record(object);
    observe?.({
      source: object.source,
      kind: "manifest",
      descriptor: manifest.descriptor,
      manifest,
      ...(nativeFormat && { nativeFormat }),
    });
  }
  const rootManifest = await document(root);
  if (isDiskPage(rootManifest)) invalid();
  await visit(root, rootManifest);
  return [...checked.values()];
}
