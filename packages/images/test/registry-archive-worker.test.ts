import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { RegistryArchiveWorker, registryArchiveTargets, type RegistryArchiveWork, type RegistryArchiveQueue } from "../src/source-catalog/registry-archive-worker.js";
import { RegistryArchive } from "../src/source-catalog/registry-archive.js";
import { ArtifactRegistryError, bytesBody, collectBytes, copyClosure, registryPinTag, verifyBlobStream, type OciContentRepository, type OciDescriptor, type OciManifest } from "@hitchlet/oci-client";
import type { RegistryObjectRef, RegistryClosureProof } from "@hitchlet/contracts/internal";

class Repository implements OciContentRepository {
    readonly documents = new Map<string, OciManifest>();
    readonly blobs = new Map<string, Buffer>();
    readonly pins: string[] = [];
    writes = 0;
    failPin = false;
    async manifest(ref: string): Promise<OciManifest> {
        const result = this.documents.get(ref);
        if (!result) throw new ArtifactRegistryError("artifact_missing");
        return result;
    }
    async hasBlob(descriptor: OciDescriptor): Promise<boolean> {
        return this.blobs.get(descriptor.digest)?.length === descriptor.size;
    }
    openBlob(descriptor: OciDescriptor): ReadableStream<Uint8Array> {
        const bytes = this.blobs.get(descriptor.digest);
        if (!bytes) throw new ArtifactRegistryError("artifact_missing");
        return bytesBody(bytes);
    }
    async putBlob(descriptor: OciDescriptor, open: () => ReadableStream<Uint8Array>): Promise<void> {
        if (!await this.hasBlob(descriptor)) {
            this.blobs.set(descriptor.digest, await collectBytes(verifyBlobStream(descriptor, open()), descriptor.size));
            this.writes++;
        }
    }
    async pin(manifest: OciManifest): Promise<void> {
        if (this.failPin) throw new ArtifactRegistryError("registry_unavailable");
        this.documents.set(manifest.descriptor.digest, manifest);
        this.documents.set(registryPinTag(manifest.descriptor.digest), manifest);
        this.pins.push(manifest.descriptor.digest);
    }
}
async function fixture() {
    const src = new Repository(), dst = new Repository();
    const sourceRef = randomUUID(), targetRef = randomUUID(), domain = randomUUID();
    const resolve = registryArchiveTargets(new Map([[sourceRef, { snapshot: src }], [targetRef, { snapshot: dst }]]));
    const archive = new RegistryArchive(resolve);
    const root = await archive.seal(sourceRef, { logicalBytes: 4, read: async () => Buffer.from("test") }, { kind: "snapshot" });
    const proof = await archive.verifyReplica(randomUUID(), randomUUID(), root, sourceRef);
    const tasks: RegistryArchiveWork[] = [], completed: Array<[RegistryArchiveWork, RegistryClosureProof]> = [], deferred: Array<[RegistryArchiveWork, unknown]> = [];
    const queue: RegistryArchiveQueue<RegistryArchiveWork> = {
        claim: async () => tasks.shift(),
        complete: async (work, verified) => { completed.push([work, verified]); },
        defer: async (work, error) => { deferred.push([work, error]); },
    };
    const work = (authorizationDomainId = domain): RegistryArchiveWork => ({
        authorizationDomainId, operationId: randomUUID(), replicaId: randomUUID(), sourceRef, targetRef, root, objects: proof.objects,
    });
    let transfers = 0;
    const delivery = { async transferObjects(_operation: string, source: string, destination: string, objects: readonly RegistryObjectRef[]) {
        transfers++;
        expect(source).toBe(sourceRef); expect(destination).toBe(targetRef); expect(objects.at(-1)).toEqual(root);
        await copyClosure(src, dst, await src.manifest(registryPinTag(root.digest)));
    } };
    return { src, dst, resolve, archive, root, proof, tasks, completed, deferred, queue, work, delivery, count: () => transfers };
}
test("archive coalesces same authorized target closure but each fenced claim verifies itself, late reads fresh", async () => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const worker = new RegistryArchiveWorker(f.queue, { async transferObjects(...args) { entered.resolve(); await release.promise; await f.delivery.transferObjects(...args); } }, f.archive);
    const a = f.work(), b = f.work();
    f.tasks.push(a, b);
    const first = worker.reconcile(); await entered.promise;
    const second = worker.reconcile(); release.resolve();
    expect(await Promise.all([first, second])).toEqual([1,1]);
    expect(f.count()).toBe(1);
    expect(f.completed.map(([w,p]) => [w.operationId,p.operationId,w.replicaId,p.replicaId])).toEqual(
        [a,b].map(w => [w.operationId,w.operationId,w.replicaId,w.replicaId]));
    const late = f.work(); f.tasks.push(late);
    expect(await worker.reconcile()).toBe(1);
    expect(f.completed.at(-1)?.[1].replicaId).toBe(late.replicaId);
    expect(f.count()).toBe(1);
    expect(await worker.reconcile()).toBe(0);
});
test("failed pin retains transferred blobs, retry settles only after actual closure readback", async () => {
    const f = await fixture(), worker = new RegistryArchiveWorker(f.queue, f.delivery, f.archive);
    const task = f.work(); f.tasks.push(task); f.dst.failPin = true;
    await worker.reconcile();
    expect(f.completed).toHaveLength(0); expect(f.deferred[0]?.[0]).toBe(task);
    expect(f.dst.writes).toBeGreaterThan(0); const writes = f.dst.writes;
    f.dst.failPin = false; f.tasks.push(task); await worker.reconcile();
    expect(f.completed[0]?.[1].root).toEqual(f.root);
    expect(f.dst.writes).toBe(writes);
    expect(f.dst.pins.at(-1)).toBe(f.root.digest);
});
test("cross-authority overlapping work never shares a transfer, and missing root proof never settles", async () => {
    const f = await fixture();
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let started = 0;
    const worker = new RegistryArchiveWorker(f.queue, { async transferObjects(...args) {
        (started++ === 0 ? first : second).resolve(); await release.promise; await f.delivery.transferObjects(...args);
    } }, f.archive);
    f.tasks.push(f.work(), f.work(randomUUID()));
    const a = worker.reconcile(); await first.promise; const b = worker.reconcile(); await second.promise; release.resolve();
    await Promise.all([a,b]); expect(f.count()).toBe(2); expect(f.completed).toHaveLength(2);
    const wrong = new RegistryArchiveWorker(f.queue, f.delivery, { async verifyReplica(operationId, replicaId, root) {
        return { operationId, replicaId, root, objects: f.proof.objects.filter(o => o.digest !== root.digest), verifiedAtMs: Date.now() };
    } });
    f.tasks.push(f.work()); await wrong.reconcile();
    expect(f.completed).toHaveLength(2); expect(f.deferred.at(-1)?.[1]).toMatchObject({reason:"artifact_invalid"});
    await expect(f.resolve(randomUUID(), "snapshot")).rejects.toMatchObject({reason:"registry_unavailable"});
    await expect(f.resolve(f.work().targetRef, "artifact")).rejects.toMatchObject({reason:"registry_unavailable"});
});
test("cancel after transfer never settles, existing closure is reusable by next claim", async () => {
    const f = await fixture(), stop = new AbortController(), task = f.work(); f.tasks.push(task);
    const worker = new RegistryArchiveWorker(f.queue, { async transferObjects(...args) {
        await f.delivery.transferObjects(...args); stop.abort();
    } }, f.archive, stop.signal);
    await worker.reconcile(); expect(f.completed).toHaveLength(0); expect(f.deferred[0]?.[0]).toBe(task);
    f.tasks.push(task); await new RegistryArchiveWorker(f.queue, f.delivery, f.archive).reconcile();
    expect(f.completed[0]?.[0]).toBe(task); expect(f.count()).toBe(1);
});
