import type { Id } from "@hitchlet/contracts";
import type { RegistryClosureProof, RegistryObjectRef } from "@hitchlet/contracts/internal";
import {
    ArtifactRegistryError, closureRoot, ociIndexType, openDisk, registryPinTag, sealDisk, verifyReplicaClosure,
    type DiskCapture, type DiskSeal, type OciContentRepository, type OciClosureObject, type OciManifest, type OpenDisk,
} from "@hitchlet/oci-client";

/**
 * Maps a Storage-authorized opaque location to its exact Registry repository.
 * @param targetRef - Replica location from Storage.
 * @param source - Logical Registry source of the requested object.
 * @returns Authorized access to that repository.
 */
export type RegistryRepositoryResolver = (targetRef: Id, source: RegistryObjectRef["source"]) => Promise<OciContentRepository>;

/** Registry seal intent over an immutable parent held by Storage. */
export type ArchiveSeal =
    | {
        /** Captures a complete raw image. */
        readonly kind: "snapshot";
    }
    | {
        /** Captures dirty chunks over an existing portable image. */
        readonly kind: "delta";
        /** Exact parent held in the destination repository for this operation. */
        readonly parent: RegistryObjectRef;
        /** Verified dirty chunk ordinals from the stopped disk. */
        readonly changedChunks: AsyncIterable<number> | Iterable<number>;
    };

/**
 * Records an immutable Registry manifest in Storage's representation.
 * @param object - Verified manifest and logical source.
 * @returns Digest and byte length of the manifest document.
 */
function storageObject(object: OciClosureObject): RegistryObjectRef
{
    return { source: object.source, digest: object.descriptor.digest, sizeBytes: object.descriptor.size };
}

/**
 * Checks a manifest returned by a configured origin or a receiving repository.
 * @param expected - Registry object authorized by the caller.
 * @param manifest - Verified manifest bytes from the repository.
 */
export function assertRegistryRoot(expected: RegistryObjectRef, manifest: OciManifest): void
{
    const actual: RegistryObjectRef = storageObject(closureRoot(manifest));
    if (actual.source !== expected.source || actual.digest !== expected.digest || actual.sizeBytes !== expected.sizeBytes)
    {
        throw new ArtifactRegistryError("artifact_invalid");
    }
}

/** Registry archive operations behind Storage's replica and reference ledger. */
export class RegistryArchive
{
    /**
     * Binds authorized replica resolution and the evidence clock.
     * @param repository - Resolves the repository allowed for this Storage operation.
     * @param now - Evidence timestamp provider.
     */
    public constructor(
        private readonly repository: RegistryRepositoryResolver,
        private readonly now: () => number = Date.now,
    )
    {
    }

    /**
     * Seals disk bytes at an already captured stop point.
     * @param targetRef - Authorized location owned by the archive operation.
     * @param capture - Stable stopped disk and its seekable byte reader.
     * @param seal - Snapshot or dirty chunks over a held sealed parent.
     * @returns Sealed manifest after the exact root has been published and read back.
     */
    public async seal(targetRef: Id, capture: DiskCapture, seal: ArchiveSeal): Promise<RegistryObjectRef>
    {
        if (seal.kind === "delta" && seal.parent.source === "artifact")
        {
            throw new ArtifactRegistryError("artifact_unsupported");
        }
        const target: OciContentRepository = await this.repository(targetRef, seal.kind);
        if (seal.kind === "delta")
        {
            assertRegistryRoot(seal.parent, await target.manifest(registryPinTag(seal.parent.digest)));
        }
        const plan: DiskSeal = seal.kind === "snapshot" ? seal : {
            kind: "delta",
            parent: { mediaType: ociIndexType, digest: seal.parent.digest, size: seal.parent.sizeBytes },
            changedChunks: seal.changedChunks,
        };
        const descriptor: Awaited<ReturnType<typeof sealDisk>> = await sealDisk(target, capture, plan);
        return storageObject({ source: seal.kind, descriptor });
    }

    /**
     * Rechecks the receiver's manifest pins, disk geometry and referenced blobs.
     * @param operationId - - Storage archive or copy operation.
     * @param replicaId - - Storage receiver replica.
     * @param root - - Exact root from Storage.
     * @param targetRef - - Authorized destination location.
     * @param planned - Original source-qualified closure plan to verify.
     * @returns Closure evidence for registering the portable replica.
     */
    public async verifyReplica(operationId: Id, replicaId: Id, root: RegistryObjectRef, targetRef: Id,
        planned: readonly RegistryObjectRef[] = []): Promise<RegistryClosureProof>
    {
        const objects: readonly import("@hitchlet/oci-client").ReplicaClosureRef[] = await verifyReplicaClosure(root, (source: "artifact" | "delta" | "snapshot") => this.repository(targetRef, source), planned);
        return { operationId, replicaId, root, objects: [...objects], verifiedAtMs: this.now() };
    }

    /**
     * Opens a repeatable raw disk stream for a held archive replica.
     * @param root - Exact disk object held by Storage.
     * @param targetRef - Authorized location of that disk.
     * @returns Known length and byte-range reader for restore or portable export.
     */
    public async openDisk(root: RegistryObjectRef, targetRef: Id): Promise<OpenDisk>
    {
        if (root.source === "artifact")
        {
            throw new ArtifactRegistryError("artifact_unsupported");
        }
        const target: OciContentRepository = await this.repository(targetRef, root.source);
        const manifest: OciManifest = await target.manifest(registryPinTag(root.digest));
        assertRegistryRoot(root, manifest);
        return openDisk(target, { mediaType: ociIndexType, digest: root.digest, size: root.sizeBytes });
    }
}
