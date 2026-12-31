import { ArtifactRegistryError } from "./session.js";
import {
  checkDescriptor,
  registryPinTag,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
} from "./content.js";
import { diskChildCheck, diskSource, isDiskPage } from "./disk-archive.js";

/** Immutable manifest facts. The pinned image manifests keep their blobs live. */
export interface OciClosureObject {
  readonly descriptor: OciDescriptor;
  readonly source: "artifact" | "delta" | "snapshot";
}

interface ClosureVisit {
  readonly manifest: OciManifest;
  readonly source: OciClosureObject["source"];
}

export function closureRoot(manifest: OciManifest): OciClosureObject {
  if (isDiskPage(manifest)) {
    throw new ArtifactRegistryError("artifact_invalid");
  }
  return {
    source: diskSource(manifest) ?? "artifact",
    descriptor: manifest.descriptor,
  };
}

/**
 * Verifies each anchor in a receiving repository and checks the referenced blobs
 * using Distribution's content addresses. No disk payload is downloaded here.
 */
export async function verifyClosure(
  target: OciContentRepository,
  root: OciManifest,
): Promise<readonly OciClosureObject[]> {
  return walkClosure(root, target);
}

/**
 * Streams missing blobs through the upload digest check and pins every manifest
 * independently. The requested root is the last tag published.
 */
export async function copyClosure(
  source: OciContentRepository,
  target: OciContentRepository,
  root: OciManifest,
): Promise<readonly OciClosureObject[]> {
  return walkClosure(root, target, source);
}

async function walkClosure(
  root: OciManifest,
  target: OciContentRepository,
  source?: OciContentRepository,
): Promise<readonly OciClosureObject[]> {
  const manifests = new Map<string, OciClosureObject>();
  const blobs = new Map<string, number>();
  const active = new Set<string>();
  const rootObject = closureRoot(root);

  async function blob(descriptor: OciDescriptor): Promise<void> {
    const priorSize = blobs.get(descriptor.digest);
    if (priorSize !== undefined) {
      if (priorSize !== descriptor.size) {
        throw new ArtifactRegistryError("artifact_invalid");
      }
      return;
    }
    if (source) {
      await target.putBlob(descriptor, () => source.openBlob(descriptor));
    } else if (!(await target.hasBlob(descriptor))) {
      throw new ArtifactRegistryError("artifact_missing");
    }
    blobs.set(descriptor.digest, descriptor.size);
  }

  async function child(edge: OciDescriptor): Promise<OciManifest> {
    const reference = source ? edge.digest : registryPinTag(edge.digest);
    const manifest = await (source ?? target).manifest(reference);
    checkDescriptor(edge, manifest.descriptor);
    return manifest;
  }

  async function visit({
    manifest,
    source: kind,
  }: ClosureVisit): Promise<void> {
    const { descriptor, document } = manifest;
    if (active.has(descriptor.digest)) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const checked = manifests.get(descriptor.digest);
    if (checked) {
      checkDescriptor(checked.descriptor, descriptor);
      return;
    }
    active.add(descriptor.digest);
    if ("manifests" in document) {
      const validateChild = diskChildCheck(manifest);
      for (const edge of document.manifests) {
        const dependency = await child(edge);
        validateChild(edge, dependency);
        await visit({
          manifest: dependency,
          source: diskSource(dependency) ?? kind,
        });
      }
    } else {
      await blob(document.config);
      for (const layer of document.layers) {
        await blob(layer);
      }
    }
    if (source) {
      await target.pin(manifest);
    }
    manifests.set(descriptor.digest, { source: kind, descriptor });
    active.delete(descriptor.digest);
  }

  await visit({ manifest: root, source: rootObject.source });
  return [...manifests.values()];
}
