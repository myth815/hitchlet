/** An original operation selected from the durable ledger. */
export interface EngineWork
{
    /** Original provision, cleanup or audit cursor identity. */
    readonly operationId: string;
    /** Frozen Engine binding, when the operation projection provides it. */
    readonly runtimeIdentityId?: string | null;
}

/** Running provider calls and the FIFO of eligible work for one Engine. */
interface EngineLane
{
    /** Occupied provider slots for this Engine. */
    active: number;
    /** Items waiting for their claim and original native call. */
    readonly pending: Set<() => Promise<void>>;
}

/** Limits live provider I/O per Engine and coalesces rediscovery of the same operation. */
export class EngineWorkQueue
{
    /** Original identities already queued or running in this lane. */
    private readonly scheduled: Set<string> = new Set<string>();
    /** Provider work currently waiting or running, keyed by frozen Engine identity. */
    private readonly engines: Map<string, EngineLane> = new Map<string, EngineLane>();

    /**
     * Sets the provider I/O fan-out. A supplied shared executor owns one budget.
     * @param width - Number of calls that may run together in each lane.
     * @param shared - Whether one explicitly supplied executor serves all Engines.
     */
    public constructor(private readonly width: number = 4, private readonly shared: boolean = false)
    {
    }

    /**
     * Claims each item only when its Engine has room and observes every resulting failure.
     * @param items - Original ledger identities in due order.
     * @param execute - Acquires the durable claim and advances this item.
     * @param failureMessage - Describes independent multiple failures.
     * @returns The number of identities actually claimed by this pass.
     */
    public async run<T extends EngineWork>(
        items: readonly T[],
        execute: (item: T) => Promise<number>,
        failureMessage: string,
    ): Promise<number>
    {
        if (!(this.width >= 1))
        {
            return 0;
        }
        const tasks: Promise<number>[] = [];
        for (const item of items)
        {
            if (this.scheduled.has(item.operationId))
            {
                continue;
            }
            this.scheduled.add(item.operationId);
            const key: string = this.shared ? "" : item.runtimeIdentityId ?? "";
            const lane: EngineLane = this.engines.get(key) ?? { active: 0, pending: new Set<() => Promise<void>>() };
            this.engines.set(key, lane);
            tasks.push(new Promise<number>((resolve: (value: number) => void, reject: (reason: unknown) => void) =>
            {
                const advance: () => Promise<void> = async (): Promise<void> =>
                {
                    try
                    {
                        resolve(await execute(item));
                    }
                    catch (error: unknown)
                    {
                        reject(error);
                    }
                    finally
                    {
                        this.scheduled.delete(item.operationId);
                    }
                };
                lane.pending.add(advance);
                this.fill(key, lane);
            }));
        }

        let worked: number = 0;
        const failures: unknown[] = [];
        for (const result of await Promise.allSettled(tasks))
        {
            if (result.status === "fulfilled")
            {
                worked += result.value;
            }
            else
            {
                failures.push(result.reason);
            }
        }
        if (failures.length === 1)
        {
            throw failures[0];
        }
        if (failures.length > 1)
        {
            throw new AggregateError(failures, failureMessage);
        }
        return worked;
    }

    /**
     * Starts queued work as individual slots become free.
     * @param key - Engine key associated with the queue.
     * @param lane - In-process work for that Engine.
     */
    private fill(key: string, lane: EngineLane): void
    {
        while (lane.active < this.width && lane.pending.size > 0)
        {
            const job: () => Promise<void> = lane.pending.values().next().value!;
            lane.pending.delete(job);
            lane.active++;
            void job().finally(this.release.bind(this, key, lane));
        }
        if (lane.active === 0 && lane.pending.size === 0)
        {
            this.engines.delete(key);
        }
    }

    /**
     * Returns the completed call's slot to its Engine.
     * @param key - Engine key associated with the queue.
     * @param lane - Engine whose provider call settled.
     */
    private release(key: string, lane: EngineLane): void
    {
        lane.active--;
        this.fill(key, lane);
    }
}
