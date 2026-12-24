import {
  LocalWorker,
  ShutdownMode,
  TaskPool,
  TaskScheduler,
  TaskState,
  WorkerPool,
} from "@differentiableai/foundation/tasks";

/** Runs bounded asynchronous Provider calls while keeping their original errors for the caller. */
export class ObservationWorkers {
  private readonly tasks = new TaskPool();
  private readonly workers = new WorkerPool();
  private readonly scheduler = new TaskScheduler(this.tasks, this.workers);
  private readonly started: Promise<void>;

  public constructor(public readonly capacity: number) {
    this.started = this.start();
  }

  public async run<T>(operation: () => Promise<T>): Promise<T> {
    await this.started;
    const handle = await this.tasks.submit({
      execute: async () => {
        try {
          return { ok: true as const, value: await operation() };
        } catch (error: unknown) {
          return { ok: false as const, error };
        }
      },
    });
    const outcome = await handle.wait();
    if (outcome.kind !== TaskState.Succeeded)
      throw new Error("Observation execution was not confirmed");
    if (!outcome.value.ok) throw outcome.value.error;
    return outcome.value.value;
  }

  public async close(): Promise<void> {
    try {
      await this.started;
    } finally {
      await this.scheduler.shutdown({ mode: ShutdownMode.Drain });
    }
  }

  private async start(): Promise<void> {
    for (let index = 0; index < this.capacity; index++)
      await this.workers.add(new LocalWorker("observation-" + index));
    await this.scheduler.start();
  }
}
