import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  ProfileFrame,
  RuntimeLeaseProfile,
  RuntimeLeaseProfileReceipt,
  RuntimeProfileOom,
} from "@hitchlet/contracts/lease-monitoring";
import {
  LeaseProfileReportSchema,
  leaseProfileReplayWindowMs,
} from "@hitchlet/contracts/lease-monitoring";

import {
  profileTerminalExpired,
  usesSavedMonotonicClock,
  type ProfileTerminalRecord,
  type ProfileTerminalStore,
} from "./profile-terminal-store.js";

type BufferedSample = { frame: ProfileFrame; capturedAt: number };
type ClockOrigin = { wall: number; monotonic: number };
type OomEpoch = { since: number; until: number; clock: ClockOrigin };
type TerminalProfile = ProfileTerminalRecord & { expiry: NodeJS.Timeout };

/** Identifies the same native event across Docker history replays. */
function oomKey(event: RuntimeProfileOom): string {
  return `${event.observedAtMs}/${event.nanoRemainder ?? -1}`;
}

const profileExchangeBudgetMs = 30_000;
const hostMonotonicMs = (): number =>
  Number(process.hrtime.bigint()) / 1_000_000;

const leaseWindowMs = 30_000;
const profileSocketTimeoutMs = 2_000;
const profileClockResolutionMs = 2;

/** Identifies the Linux kernel boot that owns the monotonic timestamps. */
function hostBootId(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return undefined;
  }
}

type Collector = {
  sessionId: string;
  sessionOpenedAtMs: number;
  streamId: string;
  intervalSeconds: number;
  validUntil: number;
  startedAt: number;
  lastReportAt: number | undefined;
  nextSequence: number;
  stopRequested: boolean;
  exited: boolean;
  samples: BufferedSample[];
  clockOrigin: ClockOrigin;
  ingressClock: ClockOrigin;
  ingressClockChanged: boolean;
  sampleCenterOffsetMs: number | undefined;
  stopAt: number | undefined;
  terminalOomDeadline: number | undefined;
  released: boolean;
  ooms: RuntimeProfileOom[];
  oomWindow: {
    since: number;
    wall: number;
    monotonic: number;
    initialized: boolean;
    previous: OomEpoch[];
  };
  beforeOpenOoms: Set<string>;
  nextOomReadAt: number;
  openedAt: number;
};

type ProfileEffects = {
  prepare?(): Promise<void>;
  start(streamId: string): Promise<void>;
  readOoms(since: number, until?: number): Promise<RuntimeProfileOom[]>;
  isRunning(): Promise<boolean>;
};

/** Owns the live collector and its bounded sample buffer in each Runtime allocation. */
export class RuntimeProfiles {
  private readonly collectors = new Map<string, Collector>();
  private readonly terminal = new Map<string, TerminalProfile>();
  private readonly inFlight = new Map<
    string,
    Promise<RuntimeLeaseProfileReceipt>
  >();

  public constructor(
    private readonly now: () => number = Date.now,
    private readonly monotonic: () => number = hostMonotonicMs,
    private readonly terminalStore?: Pick<
      ProfileTerminalStore,
      "read" | "write" | "remove" | "prune"
    >,
    private readonly bootId: string | undefined = hostBootId(),
  ) {}

  public reconcile(
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
    boundedClock = false,
  ): Promise<RuntimeLeaseProfileReceipt> {
    const key = this.key(input.allocationId, input.generation);
    const previous = this.inFlight.get(key);
    const run = (
      previous ? previous.catch(() => undefined) : Promise.resolve()
    ).then(() =>
      boundedClock
        ? this.runBounded(key, input, effects)
        : this.run(key, input, effects),
    );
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
    const now = this.monotonic();
    if (
      !collector ||
      collector.exited ||
      collector.streamId !== input.session ||
      now >= collector.validUntil
    )
      return { stop: true };

    if (input.sample && input.sequence === collector.nextSequence) {
      collector.samples.push({
        frame: {
          streamId: collector.streamId,
          sequence: input.sequence,
          sample: input.sample,
        },
        capturedAt: this.captureTime(
          collector,
          input.sample.observedAtMs,
          input.sampleAgeMs,
          now,
        ),
      });
      if (collector.samples.length > 600) collector.samples.shift();
      collector.nextSequence++;
    } else if (input.sample && input.sequence > collector.nextSequence) {
      throw new RangeError("Profile sample is out of sequence");
    }
    collector.lastReportAt = now;
    return { intervalSeconds: collector.intervalSeconds };
  }

  /** Uses the shared wall clock to remove bounded local delivery delay when its epoch is stable. */
  private captureTime(
    collector: Collector,
    observedWallMs: number,
    ageMs: number | undefined,
    now: number,
  ): number {
    const reportedCapture = Math.max(
      collector.clockOrigin.monotonic,
      now - (ageMs ?? 0),
    );
    if (ageMs === undefined) return reportedCapture;

    const ingress = collector.ingressClock;
    const wall = this.now();
    const projectedWall = ingress.wall + now - ingress.monotonic;
    if (Math.abs(wall - projectedWall) > profileClockResolutionMs) {
      collector.ingressClock = { wall, monotonic: now };
      collector.ingressClockChanged = true;
      return reportedCapture;
    }

    // During a clock change, a report can still contain a sample captured
    // before the new epoch. Keep using its monotonic age across that overlap.
    const uncertainty = profileSocketTimeoutMs + profileClockResolutionMs;
    if (
      collector.ingressClockChanged &&
      reportedCapture - uncertainty < ingress.monotonic
    )
      return reportedCapture;
    const wallCapture = ingress.monotonic + observedWallMs - ingress.wall;
    const deliveryDelay = reportedCapture - wallCapture;
    if (
      wallCapture >= collector.clockOrigin.monotonic &&
      deliveryDelay >= -profileClockResolutionMs &&
      deliveryDelay <= uncertainty
    )
      return Math.min(now, wallCapture);
    return reportedCapture;
  }

  public close(allocationId: string, generation: number): void {
    const key = this.key(allocationId, generation);
    const collector = this.collectors.get(key);
    if (!collector || collector.released) return;
    const now = this.monotonic();
    if (!collector.exited) {
      this.markExited(collector, now, false);
      collector.nextOomReadAt = now;
    }
    // Cleanup is independent of telemetry. Keep its final batch across a lost reply.
    const replayWindowMs = leaseProfileReplayWindowMs;
    collector.released = true;
    const streamId = collector.streamId;
    setTimeout(() => {
      if (this.collectors.get(key)?.streamId === streamId)
        this.collectors.delete(key);
    }, replayWindowMs).unref();
  }

  private key(allocationId: string, generation: number): string {
    return `${allocationId}/${generation}`;
  }

  public async pruneTerminalReceipts(): Promise<void> {
    await this.terminalStore?.prune(this.now(), this.monotonic(), this.bootId);
  }

  /** Returns a stable terminal reply until the Center commits and acknowledges it. */
  private async runBounded(
    key: string,
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
  ): Promise<RuntimeLeaseProfileReceipt> {
    const received = this.monotonic();
    const terminalKey = key + "/" + input.sessionId;
    const cached =
      this.terminal.get(terminalKey) ??
      (await this.terminalStore?.read(terminalKey));
    const replay =
      cached &&
      !profileTerminalExpired(cached, this.now(), received, this.bootId)
        ? cached
        : undefined;
    if (cached && !replay) await this.forgetTerminal(terminalKey);
    if (input.terminalAck !== undefined) {
      if (
        replay?.receipt.terminalId === input.terminalAck &&
        !replay.acknowledged
      )
        await this.acknowledgeTerminal(terminalKey, replay);
      return { state: "off", samples: [] };
    }
    if (replay?.acknowledged) return { state: "off", samples: [] };

    const fallbackClock = this.collectors.get(key)?.clockOrigin ?? {
      wall: this.now(),
      monotonic: received,
    };
    let result: RuntimeLeaseProfileReceipt =
      replay?.receipt ?? (await this.run(key, input, effects, true));
    const savedClock = replay?.clock;
    const clock =
      replay &&
      savedClock &&
      !usesSavedMonotonicClock(replay, received, this.bootId)
        ? {
            wall: savedClock.wall,
            monotonic: received - (this.now() - savedClock.wall),
          }
        : (savedClock ??
          this.collectors.get(key)?.clockOrigin ??
          fallbackClock);
    if (!replay && result.state === "off") {
      const receipt: ProfileTerminalRecord["receipt"] = {
        ...result,
        state: "off",
        terminalId: randomUUID(),
      };
      const terminal: ProfileTerminalRecord = {
        clock,
        receipt,
        ...(this.bootId === undefined ? {} : { bootId: this.bootId }),
        expiresAt: this.monotonic() + leaseProfileReplayWindowMs,
        expiresWall: this.now() + leaseProfileReplayWindowMs,
      };
      await this.terminalStore?.write(terminalKey, terminal);
      const expiry = setTimeout(() => {
        if (
          this.terminal.get(terminalKey)?.receipt.terminalId !==
          receipt.terminalId
        )
          return;
        // Files are pruned outside the request queue. This timer releases only memory.
        this.terminal.delete(terminalKey);
      }, leaseProfileReplayWindowMs).unref();
      this.terminal.set(terminalKey, { ...terminal, expiry });
      if (this.collectors.get(key)?.sessionId === input.sessionId)
        this.collectors.delete(key);
      result = receipt;
    }
    return {
      ...result,
      sampleReceivedClockMs: this.clockAt(clock, received),
      sampleClockMs: this.clockAt(clock, this.monotonic()),
      runtimeNowMs: this.now(),
    };
  }

  /** Retains the closed session until delayed requests can no longer arrive. */
  private async acknowledgeTerminal(
    key: string,
    terminal: ProfileTerminalRecord,
  ): Promise<void> {
    const acknowledged: ProfileTerminalRecord = {
      clock: terminal.clock,
      ...(terminal.bootId === undefined ? {} : { bootId: terminal.bootId }),
      expiresAt: terminal.expiresAt,
      expiresWall: terminal.expiresWall,
      acknowledged: true,
      receipt: {
        state: "off",
        samples: [],
        terminalId: terminal.receipt.terminalId,
      },
    };
    await this.terminalStore?.write(key, acknowledged);
    const active = this.terminal.get(key);
    if (active)
      this.terminal.set(key, { ...acknowledged, expiry: active.expiry });
  }

  private async forgetTerminal(key: string): Promise<void> {
    const terminal = this.terminal.get(key);
    if (terminal) clearTimeout(terminal.expiry);
    this.terminal.delete(key);
    await this.terminalStore?.remove(key);
  }

  private async run(
    key: string,
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
    boundedClock = false,
  ): Promise<RuntimeLeaseProfileReceipt> {
    let collector = this.collectors.get(key);
    if (collector && collector.sessionId !== input.sessionId) {
      if (!input.enabled || input.openedAtMs <= collector.sessionOpenedAtMs)
        return { state: "off", samples: [] };
    } else if (collector) {
      if (!input.enabled) {
        // A valid stop still takes effect on the report stream if Docker is down.
        collector.stopRequested = true;
        collector.validUntil = 0;
      } else if (collector.stopRequested && !collector.exited) {
        return { state: "stopping", samples: [] };
      }
    }

    await effects.prepare?.();
    const now = this.monotonic();
    const wall = this.now();
    const elapsed = (input.controllerNowMs ?? wall) - input.openedAtMs;
    const openedAt = Math.max(0, Math.min(wall, wall - elapsed));
    if (collector && collector.sessionId !== input.sessionId) {
      this.collectors.delete(key);
      collector = undefined;
    }

    if (
      collector &&
      collector.sampleCenterOffsetMs === undefined &&
      input.controllerNowMs !== undefined
    )
      collector.sampleCenterOffsetMs =
        input.controllerNowMs - this.sampleClock(collector, now);

    if (!input.enabled) {
      if (collector) {
        if (input.stopAtMs === undefined) {
          // Opt-out discards pending metrics while Docker evidence can still finish.
          collector.samples = [];
        } else if (
          !boundedClock &&
          collector.sampleCenterOffsetMs !== undefined
        ) {
          const stopAt = Math.min(
            now,
            collector.clockOrigin.monotonic +
              input.stopAtMs -
              (collector.clockOrigin.wall + collector.sampleCenterOffsetMs),
          );
          if (collector.stopAt === undefined || stopAt < collector.stopAt) {
            collector.stopAt = stopAt;
            collector.samples = collector.samples.filter(
              ({ capturedAt }) => capturedAt <= stopAt,
            );
          }
        }
        if (!collector.exited) {
          // The stream revocation ends collection on its next heartbeat. The
          // read-only tool mount belongs to the lease and can be in use elsewhere.
          this.markExited(collector, now, false);
          collector.nextOomReadAt = now;
        }
        const receipt = await this.drainedReceipt(collector, input, effects);
        if (receipt.state === "off" && !boundedClock)
          this.collectors.delete(key);
        return receipt;
      }
      const ooms = await effects.readOoms(
        boundedClock
          ? Math.max(0, openedAt - profileExchangeBudgetMs)
          : openedAt,
      );
      return {
        state: "off",
        samples: [],
        ooms: boundedClock
          ? ooms.map((event) => ({
              ...event,
              sampleClockMs: event.observedAtMs,
            }))
          : ooms,
        runtimeNowMs: this.now(),
      };
    }

    if (collector?.exited)
      return this.drainedReceipt(collector, input, effects);

    if (
      collector &&
      (now >= collector.validUntil ||
        now - (collector.lastReportAt ?? collector.startedAt) >= 8_000)
    ) {
      collector.validUntil = 0;
      const oomsRead = await this.observeOoms(collector, effects, now, true);
      const running = await this.inspectRunning(collector, effects);
      if (collector.exited || !running) {
        this.markExited(collector, now, oomsRead);
        return this.drainedReceipt(collector, input, effects);
      }
      const samples = this.pending(collector, input);
      if (samples.length > 0)
        return this.receipt(collector, samples, "disconnected", input);
      this.collectors.delete(key);
      return this.startCollector(
        key,
        input,
        effects,
        collector.openedAt,
        boundedClock,
        collector,
      );
    }

    if (!collector)
      return this.startCollector(key, input, effects, openedAt, boundedClock);

    collector.validUntil = now + leaseWindowMs;
    collector.intervalSeconds = input.intervalSeconds;
    return this.readLiveReceipt(collector, input, effects, now);
  }

  /** A native read may finish after cleanup has confirmed the allocation absent. */
  private async inspectRunning(
    collector: Collector,
    effects: ProfileEffects,
  ): Promise<boolean> {
    if (collector.exited) return false;
    try {
      return await effects.isRunning();
    } catch (error: unknown) {
      if (collector.exited) return false;
      throw error;
    }
  }

  private async startCollector(
    key: string,
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
    openedAt: number,
    boundedClock: boolean,
    previous?: Collector,
  ): Promise<RuntimeLeaseProfileReceipt> {
    const now = this.monotonic();
    const wall = this.now();
    const clockOrigin = previous?.clockOrigin ?? { wall, monotonic: now };
    const centerClock = input.controllerNowMs;
    const readFrom = boundedClock
      ? Math.max(0, openedAt - profileExchangeBudgetMs)
      : openedAt;
    const collector: Collector = {
      sessionId: input.sessionId,
      sessionOpenedAtMs: input.openedAtMs,
      streamId: randomUUID(),
      intervalSeconds: input.intervalSeconds,
      validUntil: Number.POSITIVE_INFINITY,
      startedAt: now,
      lastReportAt: undefined,
      nextSequence: 0,
      stopRequested: false,
      exited: false,
      samples: [],
      clockOrigin,
      ingressClock: { wall, monotonic: now },
      ingressClockChanged: false,
      sampleCenterOffsetMs:
        previous?.sampleCenterOffsetMs ??
        (centerClock === undefined
          ? undefined
          : centerClock - this.clockAt(clockOrigin, now)),
      stopAt: undefined,
      terminalOomDeadline: undefined,
      released: false,
      ooms: previous?.ooms ?? [],
      oomWindow: previous?.oomWindow ?? {
        since: readFrom,
        wall,
        monotonic: now,
        initialized: false,
        previous: [],
      },
      beforeOpenOoms: previous?.beforeOpenOoms ?? new Set(),
      nextOomReadAt: 0,
      openedAt,
    };
    this.collectors.set(key, collector);
    try {
      await effects.start(collector.streamId);
    } catch (error: unknown) {
      collector.validUntil = 0;
      const running = await this.inspectRunning(collector, effects);
      if (collector.exited)
        return this.drainedReceipt(collector, input, effects);
      if (running) throw error;
      const now = this.monotonic();
      const oomsRead = await this.observeOoms(collector, effects, now, true);
      this.markExited(collector, now, oomsRead);
      return this.drainedReceipt(collector, input, effects);
    }
    if (collector.exited) return this.drainedReceipt(collector, input, effects);
    collector.startedAt = this.monotonic();
    collector.validUntil = collector.startedAt + leaseWindowMs;
    return this.readLiveReceipt(collector, input, effects, collector.startedAt);
  }

  /** Respects a confirmed release even when it arrives during Docker event readback. */
  private async readLiveReceipt(
    collector: Collector,
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
    now: number,
  ): Promise<RuntimeLeaseProfileReceipt> {
    await this.observeOoms(collector, effects, now);
    if (collector.exited) return this.drainedReceipt(collector, input, effects);
    return this.receipt(
      collector,
      this.pending(collector, input),
      collector.lastReportAt === undefined ? "starting" : "running",
      input,
    );
  }

  private async observeOoms(
    collector: Collector,
    effects: ProfileEffects,
    now: number,
    force = false,
  ): Promise<boolean> {
    if (!force && now < collector.nextOomReadAt) return false;
    collector.nextOomReadAt = now + 5_000;
    const wall = this.now();
    const window = collector.oomWindow;
    const elapsed = now - window.monotonic;
    const clockStep = wall - window.wall - elapsed;
    if (Math.abs(clockStep) > 1_000 || window.since > wall) {
      const priorUpperBound = Math.ceil(window.wall + elapsed);
      window.previous.push({
        since: window.since,
        until: priorUpperBound,
        clock: { wall: window.wall, monotonic: window.monotonic },
      });
      if (clockStep > 1_000) {
        // Old timestamps stay on the old clock. If the ranges overlap, the old
        // clock gives the later capture estimate and keeps the cutoff conservative.
        window.since = Math.max(
          0,
          Math.floor(wall - elapsed),
          priorUpperBound + 1,
        );
        window.initialized = true;
      } else {
        // A rewind can put unread evidence from the previous range in the future.
        window.since = Math.max(0, Math.min(wall, window.since + clockStep));
      }
    }
    window.wall = wall;
    window.monotonic = now;

    const events = new Map(
      collector.ooms.map((event) => [oomKey(event), event]),
    );
    let currentComplete = false;
    try {
      const observed = await effects.readOoms(
        window.initialized ? window.since : 0,
      );
      for (const event of observed) {
        if (!window.initialized && event.observedAtMs < window.since)
          collector.beforeOpenOoms.add(oomKey(event));
        this.rememberOom(collector, events, event, { wall, monotonic: now });
      }
      window.initialized = true;
      currentComplete = true;
    } catch {
      // The current interval will be tried again, independent of earlier epochs.
    }

    const remaining: OomEpoch[] = [];
    for (const epoch of window.previous) {
      try {
        const observed = await effects.readOoms(epoch.since, epoch.until);
        for (const event of observed)
          this.rememberOom(collector, events, event, epoch.clock);
        if (epoch.until > wall) remaining.push(epoch);
      } catch {
        remaining.push(epoch);
      }
    }
    window.previous = remaining;
    collector.ooms = [...events.values()].slice(-256);
    return currentComplete && remaining.length === 0;
  }

  /** Maps native event time using the clock epoch in which Docker observed it. */
  private rememberOom(
    collector: Collector,
    events: Map<string, RuntimeProfileOom>,
    event: RuntimeProfileOom,
    clock: ClockOrigin,
  ): void {
    const key = oomKey(event);
    if (collector.beforeOpenOoms.has(key)) return;
    const previous = events.get(key);
    const sampleClockMs =
      previous?.sampleClockMs ??
      this.sampleClock(
        collector,
        clock.monotonic + event.observedAtMs - clock.wall,
      );
    const exitCode = event.exitCode ?? previous?.exitCode;
    events.set(key, {
      ...event,
      sampleClockMs,
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }

  private markExited(
    collector: Collector,
    now: number,
    oomsRead: boolean,
  ): void {
    if (collector.exited) return;
    collector.exited = true;
    collector.validUntil = 0;
    if (!oomsRead) collector.terminalOomDeadline = now + leaseWindowMs;
  }

  private async drainedReceipt(
    collector: Collector,
    input: RuntimeLeaseProfile,
    effects: ProfileEffects,
  ): Promise<RuntimeLeaseProfileReceipt> {
    const now = this.monotonic();
    if (
      collector.terminalOomDeadline !== undefined &&
      (now >= collector.terminalOomDeadline ||
        (await this.observeOoms(collector, effects, now)))
    )
      collector.terminalOomDeadline = undefined;
    const samples = this.pending(collector, input);
    // Samples and Docker evidence finish independently.
    const pending =
      samples.length > 0 || collector.terminalOomDeadline !== undefined;
    return this.receipt(
      collector,
      samples,
      pending ? "stopping" : "off",
      input,
    );
  }

  private pending(
    collector: Collector,
    input: RuntimeLeaseProfile,
  ): BufferedSample[] {
    const cursor = input.cursor;
    if (cursor?.streamId === collector.streamId)
      collector.samples = collector.samples.filter(
        ({ frame }) => frame.sequence > cursor.sequence,
      );
    return collector.samples.slice(0, 120);
  }

  private receipt(
    collector: Collector,
    samples: BufferedSample[],
    state: RuntimeLeaseProfileReceipt["state"],
    input: RuntimeLeaseProfile,
  ): RuntimeLeaseProfileReceipt {
    const tail = samples.at(-1)?.frame;
    const calibrated = input.controllerNowMs !== undefined;
    return {
      state,
      samples: samples.map(({ frame, capturedAt }) =>
        calibrated
          ? {
              ...frame,
              sample: {
                ...frame.sample,
                observedAtMs: this.sampleClock(collector, capturedAt),
              },
            }
          : frame,
      ),
      ooms: calibrated
        ? collector.ooms
        : collector.ooms.map(({ observedAtMs, exitCode }) => ({
            observedAtMs,
            ...(exitCode === undefined ? {} : { exitCode }),
          })),
      runtimeNowMs: this.now(),
      ...(calibrated
        ? { sampleClockMs: this.sampleClock(collector, this.monotonic()) }
        : {}),
      ...(collector.sampleCenterOffsetMs !== undefined && calibrated
        ? { sampleCenterOffsetMs: collector.sampleCenterOffsetMs }
        : {}),
      ...(tail
        ? { cursor: { streamId: collector.streamId, sequence: tail.sequence } }
        : {}),
    };
  }

  private sampleClock(collector: Collector, monotonic: number): number {
    return this.clockAt(collector.clockOrigin, monotonic);
  }

  private clockAt(origin: ClockOrigin, monotonic: number): number {
    return Math.max(0, Math.round(origin.wall + monotonic - origin.monotonic));
  }
}
