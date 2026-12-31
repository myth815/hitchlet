import type { Id } from "@hitchlet/contracts";
import { RegistryClosureProofSchema, type RegistryClosureProof, type RegistryObjectRef } from "@hitchlet/contracts/internal";
import { ArtifactRegistryError } from "@hitchlet/oci-client";

/** A fenced replica claim selected from Storage's durable archive queue. */
export interface RegistryArchiveWork
{
    /** Authorization scope within which the destination transfer can be shared. */
    readonly authorizationDomainId: Id;
    /** Storage operation that owns this attempt. */
    readonly operationId: Id;
    /** Receiver replica reserved by this operation. */
    readonly replicaId: Id;
    /** Held source of the already durable local bytes. */
    readonly sourceRef: Id;
    /** Approved logical archive destination. */
    readonly targetRef: Id;
    /** Exact root of the portable replica. */
    readonly root: RegistryObjectRef;
    /** Planned predecessors and root in dependency order. */
    readonly objects: readonly RegistryObjectRef[];
}

/** Storage's durable claim and settlement operations used by the archive lane. */
export interface RegistryArchiveQueue<Work extends RegistryArchiveWork>
{
    /**
     * Claims one due replica after the local version is durable.
     * @returns The original claim and fence, or undefined when the queue is empty.
     */
    claim(): Promise<Work | undefined>;
    /**
     * Settles the original fenced claim with verified receiver evidence.
     * @param work - The Storage claim, including its unchanged fence.
     * @param proof - Complete receiver closure bound to the operation and replica.
     */
    complete(work: Work, proof: RegistryClosureProof): Promise<void>;
    /**
     * Records a retryable or terminal transfer outcome under the original fence.
     * @param work - The claim that encountered the failure.
     * @param error - Failure to classify using Storage's existing operation rules.
     */
    defer(work: Work, error: unknown): Promise<void>;
}

/** Existing Registry archive transfer, including its Relay route. */
export interface RegistryArchiveDelivery
{
    /**
     * Copies the immutable objects using the authorized transport route.
     * @param operationId - Stable Storage operation ID.
     * @param sourceRef - Held source location.
     * @param targetRef - Approved receiver location.
     * @param objects - Ordered portable objects with the root last.
     */
    transferObjects(operationId: Id, sourceRef: Id, targetRef: Id, objects: readonly RegistryObjectRef[]): Promise<void>;
}

/** Receiver-side closure verification for the actual archive location. */
export interface RegistryArchiveReadback
{
    /**
     * Reads and verifies the stored closure for the exact requested replica.
     * @param operationId - - Storage operation to bind to readback evidence.
     * @param replicaId - - Reserved destination replica.
     * @param root - - Exact immutable root.
     * @param targetRef - - Approved receiver location.
     * @param planned - Original source-qualified closure plan to verify.
     * @returns Verified receiver closure.
     */
    verifyReplica(operationId: Id, replicaId: Id, root: RegistryObjectRef, targetRef: Id, planned?: readonly RegistryObjectRef[]): Promise<RegistryClosureProof>;
}

/**
 * Resolves the configured repository or endpoint for a logical Registry source.
 * @param targetRef - Approved archive destination.
 * @param source - Logical source category from the existing Registry object.
 * @returns Connection data for the selected logical source only.
 */
export type RegistryArchiveTarget<Endpoint> = (targetRef: Id, source: RegistryObjectRef["source"]) => Promise<Endpoint>;

/**
 * Creates an explicit source-to-endpoint resolver for transfer and readback.
 * @param bindings - Repository bindings resolved from the controller configuration.
 * @returns Resolver that selects the exact logical endpoint for the authorized target.
 */
export function registryArchiveTargets<Endpoint>(
    bindings: ReadonlyMap<Id, Readonly<Partial<Record<RegistryObjectRef["source"], Endpoint>>>>,
): RegistryArchiveTarget<Endpoint>
{
    const captured: Map<Id, Readonly<Partial<Record<RegistryObjectRef["source"], Endpoint>>>> =
        new Map<Id, Readonly<Partial<Record<RegistryObjectRef["source"], Endpoint>>>>();
    for (const [targetRef, sources] of bindings)
    {
        captured.set(targetRef, { ...sources });
    }
    return async (targetRef: Id, source: RegistryObjectRef["source"]): Promise<Endpoint> =>
    {
        const configured: Readonly<Partial<Record<RegistryObjectRef["source"], Endpoint>>> | undefined = captured.get(targetRef);
        const endpoint: Endpoint | undefined = configured && Object.hasOwn(configured, source) ? configured[source] : undefined;
        if (endpoint === undefined)
        {
            throw new ArtifactRegistryError("registry_unavailable");
        }
        return endpoint;
    };
}

/**
 * Identifies an object within its logical source.
 * @param object - Registry descriptor from the plan or readback.
 * @returns Source-qualified content address.
 */
function objectKey(object: RegistryObjectRef): string
{
    return object.source + "/" + object.digest;
}

/**
 * Indexes descriptors and rejects inconsistent lengths for the same content.
 * @param objects - Descriptors reported by Storage or the receiver.
 * @returns Deduplicated descriptors in their original order.
 */
function indexObjects(objects: readonly RegistryObjectRef[]): Map<string, RegistryObjectRef>
{
    const index: Map<string, RegistryObjectRef> = new Map<string, RegistryObjectRef>();
    for (const object of objects)
    {
        const key: string = objectKey(object);
        const prior: RegistryObjectRef | undefined = index.get(key);
        if (prior && prior.sizeBytes !== object.sizeBytes)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        index.set(key, object);
    }
    return index;
}

/** Drains durable Storage archive claims through Registry transfer and readback. */
export class RegistryArchiveWorker<Work extends RegistryArchiveWork>
{
    /** Shared transfers scoped to the authorized target and exact planned content. */
    private readonly active: Map<string, Promise<RegistryClosureProof>> = new Map<string, Promise<RegistryClosureProof>>();

    /**
     * Injects the Inventory verification authority, clock and identity generator.
     * @param queue - - Durable Storage operations that hold the source and fence the receiver.
     * @param transfer - - Existing Registry and Relay transfer.
     * @param readback - - Receiver-side verification using the same target bindings.
     * @param stop - - Cancellation for the owning controller lane.
     * @param scope - Optional repository serialization boundary.
     */
    public constructor(
        private readonly queue: RegistryArchiveQueue<Work>,
        private readonly transfer: RegistryArchiveDelivery,
        private readonly readback: RegistryArchiveReadback,
        private readonly stop?: AbortSignal,
        private readonly scope?: (work:Work,execute:()=>Promise<void>)=>Promise<void>,
    )
    {
    }

    /**
     * Processes one due Storage claim.
     * @returns One if the worker handled a claim, zero when the queue is empty.
     */
    public async reconcile(): Promise<number>
    {
        this.stop?.throwIfAborted();
        const work: Work | undefined = await this.queue.claim();
        if (!work)
        {
            return 0;
        }

        const execute: () => Promise<void>=async(): Promise<void>=>
        {
            let proof:RegistryClosureProof;
            try
            {
                this.stop?.throwIfAborted();
                proof=await this.ensure(work);
                this.stop?.throwIfAborted();
            } catch(error)
            {
                await this.queue.defer(work,error);
                return;
            }
            await this.queue.complete(work,proof);
        };
        if(this.scope)
        {
            try
            {await this.scope(work,execute);}
            catch(error)
            {await this.queue.defer(work,error);}
        } else
        {
          await execute();
        }
        return 1;
    }

    /**
     * Coalesces overlapping transfers while binding each proof to its own claim.
     * @param work - Current fenced Storage claim.
     * @returns Verified receiver proof for this claim.
     */
    private async ensure(work: Work): Promise<RegistryClosureProof>
    {
        const indexed: Map<string, RegistryObjectRef> = indexObjects([...work.objects, work.root]);
        indexed.delete(objectKey(work.root));
        const objects: readonly RegistryObjectRef[] = [...indexed.values(), work.root];
        const key: string = JSON.stringify([
            work.authorizationDomainId, work.targetRef, objectKey(work.root),
            objects.map((object: RegistryObjectRef): string => objectKey(object) + "/" + object.sizeBytes).sort(),
        ]);
        const active: Promise<RegistryClosureProof> | undefined = this.active.get(key);
        if (active)
        {
            await active;
            this.stop?.throwIfAborted();
            return this.verify(work, objects);
        }

        const attempt: Promise<RegistryClosureProof> = this.copyMissing(work, objects);
        this.active.set(key, attempt);
        try
        {
            return await attempt;
        }
        finally
        {
            this.active.delete(key);
        }
    }

    /**
     * Reuses an already complete receiver or lets the existing transfer resume missing content.
     * @param work - Current fenced Storage claim.
     * @param objects - All planned descriptors in dependency order.
     * @returns Complete closure read back from the receiver.
     */
    private async copyMissing(work: Work, objects: readonly RegistryObjectRef[]): Promise<RegistryClosureProof>
    {
        try
        {
            return await this.verify(work, objects);
        }
        catch (error)
        {
            if (!(error instanceof ArtifactRegistryError) || error.reason !== "artifact_missing")
            {
                throw error;
            }
        }
        this.stop?.throwIfAborted();
        await this.transfer.transferObjects(work.operationId, work.sourceRef, work.targetRef, objects);
        this.stop?.throwIfAborted();
        return this.verify(work, objects);
    }

    /**
     * Binds complete readback evidence to the same receiver, replica and operation.
     * @param work - Current fenced Storage claim.
     * @param objects - Required closure from the durable archive plan.
     * @returns Receiver evidence ready for Storage settlement.
     */
    private async verify(work: Work, objects: readonly RegistryObjectRef[]): Promise<RegistryClosureProof>
    {
        const proof: RegistryClosureProof = await this.readback.verifyReplica(work.operationId, work.replicaId, work.root, work.targetRef, objects);
        if (!RegistryClosureProofSchema.safeParse(proof).success ||
            proof.operationId !== work.operationId || proof.replicaId !== work.replicaId ||
            objectKey(proof.root) !== objectKey(work.root) || proof.root.sizeBytes !== work.root.sizeBytes)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        const actual: Map<string, RegistryObjectRef> = indexObjects(proof.objects);
        for (const object of objects)
        {
            const received: RegistryObjectRef | undefined = actual.get(objectKey(object));
            if (!received)
            {
                throw new ArtifactRegistryError("artifact_missing");
            }
            if (received.sizeBytes !== object.sizeBytes)
            {
                throw new ArtifactRegistryError("artifact_invalid");
            }
        }
        return proof;
    }
}
