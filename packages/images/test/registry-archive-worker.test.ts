import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { RegistryArchiveWorker, registryArchiveTargets, type RegistryArchiveWork, type RegistryArchiveQueue, type RegistryArchiveTarget, type RegistryArchiveDelivery } from "../src/source-catalog/registry-archive-worker.js";
import { RegistryArchive } from "../src/source-catalog/registry-archive.js";
import { ArtifactRegistryError, bytesBody, collectBytes, copyClosure, registryPinTag, verifyBlobStream, type OciContentRepository, type OciDescriptor, type OciManifest } from "@hitchlet/oci-client";
import type { RegistryObjectRef, RegistryClosureProof } from "@hitchlet/contracts/internal";

/** In-memory content repository used to exercise exact Registry closure readback. */
class Repository implements OciContentRepository
{
    /** Manifests indexed by digest and protected pin reference. */
    public readonly documents: Map<string, OciManifest> = new Map<string, OciManifest>();
    /** Verified bytes indexed by content digest. */
    public readonly blobs: Map<string, Buffer<ArrayBufferLike>> = new Map<string, Buffer>();
    /** Digest sequence of successful receiver pin writes. */
    public readonly pins: string[] = [];
    /** Physical blob writes, excluding already retained content. */
    public writes: number = 0;
    /** Injected receiver failure before publishing a pin. */
    public failPin: boolean = false;
    /**
     * Reads an exact source or receiver manifest.
     * @param ref - Requested exact manifest or protected pin reference.
     * @returns Exact stored manifest or original missing error.
     */
    public async manifest(ref: string): Promise<OciManifest>
    {
        const result: OciManifest | undefined = this.documents.get(ref);
        if (!result)
        {
          throw new ArtifactRegistryError("artifact_missing");
        }
        return result;
    }
    /**
     * Checks presence and expected size of immutable blob bytes.
     * @param descriptor - Expected immutable descriptor and size.
     * @returns Whether bytes of the expected size are present.
     */
    public async hasBlob(descriptor: OciDescriptor): Promise<boolean>
    {
        return this.blobs.get(descriptor.digest)?.length === descriptor.size;
    }
    /**
     * Opens the stored bytes of the requested descriptor.
     * @param descriptor - Expected immutable descriptor and size.
     * @returns Stream of the verified original blob bytes.
     */
    public openBlob(descriptor: OciDescriptor): ReadableStream<Uint8Array>
    {
        const bytes: Buffer<ArrayBufferLike> | undefined = this.blobs.get(descriptor.digest);
        if (!bytes)
        {
          throw new ArtifactRegistryError("artifact_missing");
        }
        return bytesBody(bytes);
    }
    /**
     * Writes verified bytes only when not already present.
     * @param descriptor - Expected immutable descriptor and size.
     * @param open - Callback opening the original byte stream.
     */
    public async putBlob(descriptor: OciDescriptor, open: () => ReadableStream<Uint8Array>): Promise<void>
    {
        if (!await this.hasBlob(descriptor))
        {
            this.blobs.set(descriptor.digest, await collectBytes(verifyBlobStream(descriptor, open()), descriptor.size));
            this.writes++;
        }
    }
    /**
     * Records the protected receiver pin after transfer.
     * @param manifest - Exact immutable manifest to publish.
     */
    public async pin(manifest: OciManifest): Promise<void>
    {
        if (this.failPin)
        {
          throw new ArtifactRegistryError("registry_unavailable");
        }
        this.documents.set(manifest.descriptor.digest, manifest);
        this.documents.set(registryPinTag(manifest.descriptor.digest), manifest);
        this.pins.push(manifest.descriptor.digest);
    }
}
/** Independent in-memory source/receiver with original claim and readback evidence. */
interface ArchiveFixture
{
    /** Immutable source repository. */
    src: Repository;
    /** Destination repository where pins and blobs are settled. */
    dst: Repository;
    /** Authorized source-aware repository lookup. */
    resolve: RegistryArchiveTarget<Repository>;
    /** Archive readback operation. */
    archive: RegistryArchive;
    /** Exact immutable root being copied. */
    root: RegistryObjectRef;
    /** Original verified source closure. */
    proof: RegistryClosureProof;
    /** Fenced work claims awaiting transfer. */
    tasks: RegistryArchiveWork[];
    /** Work and target closure receipts actually settled. */
    completed: Array<[RegistryArchiveWork, RegistryClosureProof]>;
    /** Work and original error retained for retry. */
    deferred: Array<[RegistryArchiveWork, unknown]>;
    /** Claim and settlement adapter. */
    queue: RegistryArchiveQueue<RegistryArchiveWork>;
    /**
     * Creates an independent original claim.
     * @param authorizationDomainId - Optional distinct authority for isolation cases.
     * @returns New fenced archive claim.
     */
    work(authorizationDomainId?: string): RegistryArchiveWork;
    /** Transfer adapter exercising the stored closure. */
    delivery: RegistryArchiveDelivery;
    /**
     * Reads the count of physical transfers.
     * @returns Number of transfer invocations.
     */
    count(): number;
}

/**
 * Creates the exact independent Registry repositories and work queue.
 * @returns Fixture with source closure and instrumented destination.
 */
async function fixture(): Promise<ArchiveFixture>
{
    const src: Repository = new Repository(), dst: Repository = new Repository();
    const sourceRef: string = randomUUID(), targetRef: string = randomUUID(), domain: string = randomUUID();
    const resolve: RegistryArchiveTarget<Repository> = registryArchiveTargets(new Map<string, Pick<Record<"snapshot", Repository>, "snapshot">>([[sourceRef, { snapshot: src }], [targetRef, { snapshot: dst }]]));
    const archive: RegistryArchive = new RegistryArchive(resolve);
    const root: RegistryObjectRef = await archive.seal(sourceRef, { logicalBytes: 4, read: async () => Buffer.from("test") }, { kind: "snapshot" });
    const proof: RegistryClosureProof = await archive.verifyReplica(randomUUID(), randomUUID(), root, sourceRef);
    const tasks: RegistryArchiveWork[] = [], completed: Array<[RegistryArchiveWork, RegistryClosureProof]> = [], deferred: Array<[RegistryArchiveWork, unknown]> = [];
    const queue: RegistryArchiveQueue<RegistryArchiveWork> = {
        claim: async () => tasks.shift(),
        complete: async (work: RegistryArchiveWork, verified: RegistryClosureProof) =>
        { completed.push([work, verified]); },
        defer: async (work: RegistryArchiveWork, error: unknown) =>
        { deferred.push([work, error]); },
    };
    const work: (authorizationDomainId?: string) => RegistryArchiveWork = (authorizationDomainId: string = domain): RegistryArchiveWork => ({
        authorizationDomainId, operationId: randomUUID(), replicaId: randomUUID(), sourceRef, targetRef, root, objects: proof.objects,
    });
    let transfers: number = 0;
    const delivery: RegistryArchiveDelivery = {
    /**
     * Exercises the original transfer callback and its synchronization boundary.
     * @param _operation - Original archive operation identity.
     * @param source - Authorized source location.
     * @param destination - Authorized receiver location.
     * @param objects - Original ordered content closure.
     */
    async transferObjects(_operation: string, source: string, destination: string, objects: readonly RegistryObjectRef[]): Promise<void>
    {
        transfers++;
        expect(source).toBe(sourceRef); expect(destination).toBe(targetRef); expect(objects.at(-1)).toEqual(root);
        await copyClosure(src, dst, await src.manifest(registryPinTag(root.digest)));
    } };
    return { src, dst, resolve, archive, root, proof, tasks, completed, deferred, queue, work, delivery, count: () => transfers };
}
test("archive coalesces same authorized target closure but each fenced claim verifies itself, late reads fresh", async () =>
{
    const f: ArchiveFixture = await fixture();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers<void>(), release: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const worker: RegistryArchiveWorker<RegistryArchiveWork> = new RegistryArchiveWorker(f.queue, {
    /**
     * Exercises the original transfer callback and its synchronization boundary.
     * @param args - Unchanged original transfer arguments.
     */
    async transferObjects(...args: [operationId: string, sourceRef: string, targetRef: string, objects: readonly RegistryObjectRef[]]): Promise<void>
    { entered.resolve(); await release.promise; await f.delivery.transferObjects(...args); } }, f.archive);
    const a: RegistryArchiveWork = f.work(), b: RegistryArchiveWork = f.work();
    f.tasks.push(a, b);
    const first: Promise<number> = worker.reconcile(); await entered.promise;
    const second: Promise<number> = worker.reconcile(); release.resolve();
    expect(await Promise.all([first, second])).toEqual([1,1]);
    expect(f.count()).toBe(1);
    expect(f.completed.map(([w,p]) => [w.operationId,p.operationId,w.replicaId,p.replicaId])).toEqual(
        [a,b].map(w => [w.operationId,w.operationId,w.replicaId,w.replicaId]));
    const late: RegistryArchiveWork = f.work(); f.tasks.push(late);
    expect(await worker.reconcile()).toBe(1);
    expect(f.completed.at(-1)?.[1].replicaId).toBe(late.replicaId);
    expect(f.count()).toBe(1);
    expect(await worker.reconcile()).toBe(0);
});
test("failed pin retains transferred blobs, retry settles only after actual closure readback", async () =>
{
    const f: ArchiveFixture = await fixture(), worker: RegistryArchiveWorker<RegistryArchiveWork> = new RegistryArchiveWorker(f.queue, f.delivery, f.archive);
    const task: RegistryArchiveWork = f.work(); f.tasks.push(task); f.dst.failPin = true;
    await worker.reconcile();
    expect(f.completed).toHaveLength(0); expect(f.deferred[0]?.[0]).toBe(task);
    expect(f.dst.writes).toBeGreaterThan(0); const writes: number = f.dst.writes;
    f.dst.failPin = false; f.tasks.push(task); await worker.reconcile();
    expect(f.completed[0]?.[1].root).toEqual(f.root);
    expect(f.dst.writes).toBe(writes);
    expect(f.dst.pins.at(-1)).toBe(f.root.digest);
});
test("cross-authority overlapping work never shares a transfer, and missing root proof never settles", async () =>
{
    const f: ArchiveFixture = await fixture();
    const first: PromiseWithResolvers<void> = Promise.withResolvers<void>(), second: PromiseWithResolvers<void> = Promise.withResolvers<void>(), release: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    let started: number = 0;
    const worker: RegistryArchiveWorker<RegistryArchiveWork> = new RegistryArchiveWorker(f.queue, {
    /**
     * Exercises the original transfer callback and its synchronization boundary.
     * @param args - Unchanged original transfer arguments.
     */
    async transferObjects(...args: [operationId: string, sourceRef: string, targetRef: string, objects: readonly RegistryObjectRef[]]): Promise<void>
    {
        (started++ === 0 ? first : second).resolve(); await release.promise; await f.delivery.transferObjects(...args);
    } }, f.archive);
    f.tasks.push(f.work(), f.work(randomUUID()));
    const a: Promise<number> = worker.reconcile(); await first.promise; const b: Promise<number> = worker.reconcile(); await second.promise; release.resolve();
    await Promise.all([a,b]); expect(f.count()).toBe(2); expect(f.completed).toHaveLength(2);
    const wrong: RegistryArchiveWorker<RegistryArchiveWork> = new RegistryArchiveWorker(f.queue, f.delivery, {
    /**
     * Returns receiver readback for the original requested replica.
     * @param operationId - Stable original Storage operation identity.
     * @param replicaId - Reserved exact replica identity.
     * @param root - Expected immutable content root.
     * @returns Independent closure evidence for the requested replica.
     */
    async verifyReplica(operationId: string, replicaId: string, root: RegistryObjectRef): Promise<RegistryClosureProof>
    {
        return { operationId, replicaId, root, objects: f.proof.objects.filter(o => o.digest !== root.digest), verifiedAtMs: Date.now() };
    } });
    f.tasks.push(f.work()); await wrong.reconcile();
    expect(f.completed).toHaveLength(2); expect(f.deferred.at(-1)?.[1]).toMatchObject({reason:"artifact_invalid"});
    await expect(f.resolve(randomUUID(), "snapshot")).rejects.toMatchObject({reason:"registry_unavailable"});
    await expect(f.resolve(f.work().targetRef, "artifact")).rejects.toMatchObject({reason:"registry_unavailable"});
});
test("cancel after transfer never settles, existing closure is reusable by next claim", async () =>
{
    const f: ArchiveFixture = await fixture(), stop: AbortController = new AbortController(), task: RegistryArchiveWork = f.work(); f.tasks.push(task);
    const worker: RegistryArchiveWorker<RegistryArchiveWork> = new RegistryArchiveWorker(f.queue, {
    /**
     * Exercises the original transfer callback and its synchronization boundary.
     * @param args - Unchanged original transfer arguments.
     */
    async transferObjects(...args: [operationId: string, sourceRef: string, targetRef: string, objects: readonly RegistryObjectRef[]]): Promise<void>
    {
        await f.delivery.transferObjects(...args); stop.abort();
    } }, f.archive, stop.signal);
    await worker.reconcile(); expect(f.completed).toHaveLength(0); expect(f.deferred[0]?.[0]).toBe(task);
    f.tasks.push(task); await new RegistryArchiveWorker(f.queue, f.delivery, f.archive).reconcile();
    expect(f.completed[0]?.[0]).toBe(task); expect(f.count()).toBe(1);
});
