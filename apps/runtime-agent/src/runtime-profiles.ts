import { randomUUID } from "node:crypto";
import type {
  ProfileFrame,
  RuntimeLeaseProfile,
  RuntimeLeaseProfileReceipt,
} from "@hitchlet/contracts/lease-monitoring";
import { LeaseProfileReportSchema } from "@hitchlet/contracts/lease-monitoring";

type Collector = {
  sessionId: string;
  streamId: string;
  intervalSeconds: number;
  validUntil: number;
  startedAt: number;
  lastReportAt: number | undefined;
  nextSequence: number;
  samples: ProfileFrame[];
};

type ProfileEffects = {
  start(streamId: string): Promise<void>;
  stop(): Promise<void>;
  readOom(since: number): Promise<RuntimeLeaseProfileReceipt["oom"]>;
};

/** Owns the live collector and its bounded sample buffer in each Runtime allocation. */
export class RuntimeProfiles {
  private readonly collectors = new Map<string, Collector>();
  private readonly inFlight = new Map<
    string,
    Promise<RuntimeLeaseProfileReceipt>
  >();

  public constructor(private readonly now: () => number = Date.now) {}

  public reconcile(
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
  ): Promise<RuntimeLeaseProfileReceipt> {
    const key = this.key(input.allocationId, input.generation);
    const previous = this.inFlight.get(key);
    const run = (
      previous ? previous.catch(() => undefined) : Promise.resolve()
    ).then(() => this.run(key, input, effects));
    this.inFlight.set(key, run);
    const finish = (): void => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    };
    void run.then(finish, finish);
    return run;
  }

  public report(
    allocationId: string,
    generation: number,
    raw: unknown,
  ): { stop: true } | { intervalSeconds: number } {
    const input = LeaseProfileReportSchema.parse(raw);
    const collector = this.collectors.get(this.key(allocationId, generation));
    const now = this.now();
    if (
      !collector ||
      collector.streamId !== input.session ||
      now >= collector.validUntil
    )
      return { stop: true };

    if (input.sample && input.sequence === collector.nextSequence) {
      collector.samples.push({
        streamId: collector.streamId,
        sequence: input.sequence,
        sample: input.sample,
      });
      if (collector.samples.length > 600) collector.samples.shift();
      collector.nextSequence++;
    } else if (input.sample && input.sequence > collector.nextSequence) {
      throw new RangeError("Profile sample is out of sequence");
    }
    collector.lastReportAt = now;
    return { intervalSeconds: collector.intervalSeconds };
  }

  public close(allocationId: string, generation: number): void {
    this.collectors.delete(this.key(allocationId, generation));
  }

  private key(allocationId: string, generation: number): string {
    return `${allocationId}/${generation}`;
  }

  private async run(
    key: string,
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
  ): Promise<RuntimeLeaseProfileReceipt> {
    const now = this.now();
    let collector = this.collectors.get(key);
    if (collector && collector.sessionId !== input.sessionId) {
      collector.validUntil = 0;
      await effects.stop();
      this.collectors.delete(key);
      collector = undefined;
    }

    if (!input.enabled) {
      if (collector) collector.validUntil = 0;
      await effects.stop();
      this.collectors.delete(key);
      const oom = await effects.readOom(input.openedAtMs);
      return { state: "off", samples: [], ...(oom ? { oom } : {}) };
    }

    if (
      collector &&
      now - (collector.lastReportAt ?? collector.startedAt) >= 8_000
    ) {
      // Revoke the old stream before starting another process against the same allocation.
      collector.validUntil = 0;
      const oom = await effects.readOom(collector.startedAt);
      if (oom)
        return { state: "off", samples: this.pending(collector, input), oom };
      const samples = this.pending(collector, input);
      if (samples.length > 0)
        return this.receipt(collector, samples, "disconnected");
      await effects.stop();
      this.collectors.delete(key);
      collector = undefined;
    }

    if (!collector) {
      collector = {
        sessionId: input.sessionId,
        streamId: randomUUID(),
        intervalSeconds: input.intervalSeconds,
        validUntil: now + 30_000,
        startedAt: now,
        lastReportAt: undefined,
        nextSequence: 0,
        samples: [],
      };
      this.collectors.set(key, collector);
      try {
        await effects.start(collector.streamId);
      } catch (error) {
        this.collectors.delete(key);
        throw error;
      }
    }
    collector.validUntil = now + 30_000;
    collector.intervalSeconds = input.intervalSeconds;
    const pending = this.pending(collector, input);
    return this.receipt(
      collector,
      pending,
      collector.lastReportAt === undefined ? "starting" : "running",
    );
  }

  private pending(
    collector: Collector,
    input: RuntimeLeaseProfile,
  ): ProfileFrame[] {
    const cursor = input.cursor;
    if (cursor?.streamId === collector.streamId)
      collector.samples = collector.samples.filter(
        (frame) => frame.sequence > cursor.sequence,
      );
    return collector.samples.slice(0, 120);
  }

  private receipt(
    collector: Collector,
    samples: ProfileFrame[],
    state: RuntimeLeaseProfileReceipt["state"],
  ): RuntimeLeaseProfileReceipt {
    const tail = samples.at(-1);
    return {
      state,
      samples,
      ...(tail
        ? { cursor: { streamId: collector.streamId, sequence: tail.sequence } }
        : {}),
    };
  }
}
