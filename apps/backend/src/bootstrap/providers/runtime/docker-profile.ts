import { createHash } from "node:crypto";
import {
  ProfileSampleSchema,
  type RuntimeLeaseProfileReceipt,
  type RuntimeProfileOom,
} from "@hitchlet/contracts/lease-monitoring";
import {
  DockerAllocationRuntime,
  type DockerEngineTransport,
} from "@hitchlet/provider-docker";
import type {
  LeaseMonitoringProfile,
  LeaseMonitoringTarget,
} from "@hitchlet/maintenance";
import type { DockerLeaseProfileAllocations } from "@hitchlet/runtime-client";

export class DockerLeaseProfile {
  constructor(
    private readonly allocations: DockerLeaseProfileAllocations,
    private readonly docker: {
      forDeviceRevision(
        revisionId: string,
      ): Promise<DockerEngineTransport | undefined>;
    },
    private readonly now: () => number = Date.now,
  ) {}

  async supports(profile: LeaseMonitoringTarget) {
    return Boolean(await this.runtime(profile));
  }

  async sample(
    row: LeaseMonitoringProfile,
    enabled: boolean,
  ): Promise<RuntimeLeaseProfileReceipt> {
    if (!enabled) return { state: "off", samples: [] };
    const now = this.now();
    if (
      row.state === "running" &&
      row.lastSampleAtMs !== null &&
      now - row.lastSampleAtMs < row.intervalSeconds * 1000
    )
      return { state: "running", samples: [] };
    const runtime = await this.runtime(row);
    if (!runtime) throw new Error("Docker device is unavailable");
    const { container, stats, engineTime } = await runtime.statistics(
      row.containerId,
    );
    const state = record(container.State);
    const startedAt = state.StartedAt;
    const sampleAt = this.now();
    const until =
      [record(stats).read, engineTime]
        .filter((value): value is string => typeof value === "string")
        .map((value) => Date.parse(value))
        .find((time) => time > 0) ?? sampleAt;
    const eventClockOffsetMs = sampleAt - until;
    const since = Math.max(
      0,
      Math.min(
        row.eventsReadThroughMs ?? row.openedAtMs - eventClockOffsetMs,
        until,
      ) - 2_000,
    );
    const events = await runtime
      .events(row.containerId, since, until)
      .catch(() => undefined);
    const eventsReceipt = events
      ? {
          eventsReadThroughMs: until,
          eventClockOffsetMs,
          ooms: readOoms(events, row.containerId, since, until),
        }
      : {};
    if (state.Running !== true || typeof startedAt !== "string")
      return { state: "disconnected", samples: [], ...eventsReceipt };
    const stream = createHash("sha256")
      .update(row.sessionId + "/" + startedAt)
      .digest("hex");
    const streamId =
      stream.slice(0, 8) +
      "-" +
      stream.slice(8, 12) +
      "-4" +
      stream.slice(13, 16) +
      "-8" +
      stream.slice(17, 20) +
      "-" +
      stream.slice(20, 32);
    const sequence =
      row.cursorStream === streamId ? (row.cursorSequence ?? 0) + 1 : 1;
    return {
      state: "running",
      samples: [{ streamId, sequence, sample: counters(stats, sampleAt) }],
      ...eventsReceipt,
    };
  }

  private async runtime(profile: LeaseMonitoringTarget) {
    const target = await this.allocations
      .target(profile.allocationId)
      .catch(() => undefined);
    if (
      !target ||
      target.provider !== "docker" ||
      target.identity.generation !== profile.generation ||
      target.identity.runtimeIdentityId !== profile.runtimeIdentityId ||
      !target.nativeIds.includes(profile.containerId)
    )
      return undefined;
    const transport = await this.docker.forDeviceRevision(target.revisionId);
    return transport && new DockerAllocationRuntime(transport, target);
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function counter(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function counters(value: unknown, observedAtMs: number) {
  const stats = record(value);
  const memory = record(stats.memory_stats);
  const cpu = counter(record(record(stats.cpu_stats).cpu_usage).total_usage);
  const networks = Object.values(record(stats.networks)).map(record);
  const disk = record(stats.blkio_stats).io_service_bytes_recursive;
  const blocks = Array.isArray(disk) ? disk.map(record) : [];
  const sum = (items: Record<string, unknown>[], name: string) =>
    items.reduce((total, item) => total + (counter(item[name]) ?? 0), 0);
  return ProfileSampleSchema.parse({
    observedAtMs,
    cpuUsageMicros: cpu === undefined ? undefined : Math.floor(cpu / 1000),
    memoryBytes: counter(memory.usage),
    memoryLimitBytes: counter(memory.limit),
    diskReadBytes: Array.isArray(disk)
      ? sum(
          blocks.filter((item) => item.op === "read" || item.op === "Read"),
          "value",
        )
      : undefined,
    diskWriteBytes: Array.isArray(disk)
      ? sum(
          blocks.filter((item) => item.op === "write" || item.op === "Write"),
          "value",
        )
      : undefined,
    networkRxBytes: stats.networks ? sum(networks, "rx_bytes") : undefined,
    networkTxBytes: stats.networks ? sum(networks, "tx_bytes") : undefined,
  });
}

function readOoms(
  events: Awaited<ReturnType<DockerAllocationRuntime["events"]>>,
  containerId: string,
  from: number,
  until: number,
) {
  let recent: RuntimeProfileOom | undefined;
  const result: RuntimeProfileOom[] = [];
  for (const { event, nanos } of events) {
    const actor = record(event.Actor);
    if (!nanos || actor.ID !== containerId) continue;
    const clock = BigInt(nanos);
    const observedAtMs = Number(clock / 1_000_000n);
    if (observedAtMs < from || observedAtMs > until) continue;
    if (event.Action === "oom") {
      recent = { observedAtMs, nanoRemainder: Number(clock % 1_000_000n) };
      result.push(recent);
    } else if (event.Action === "kill") {
      recent = undefined;
    } else if (event.Action === "die" && recent) {
      if (
        record(actor.Attributes).exitCode === "137" &&
        observedAtMs - recent.observedAtMs <= 2000
      )
        recent.exitCode = 137;
      recent = undefined;
    }
  }
  return result.slice(-256);
}
