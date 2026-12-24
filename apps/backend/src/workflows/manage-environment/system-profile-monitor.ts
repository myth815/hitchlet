import { createHash } from "node:crypto";
import {
  ApplicationError,
  notFound,
} from "@hitchlet/contracts/application-errors";
import {
  RuntimeSystemProfileSampleSchema,
  type RuntimeSystemProfileRequest,
  type SystemProfileScope,
  type SystemProfileSettings,
} from "@hitchlet/contracts/lease-monitoring";
import type { ArtifactSources } from "@hitchlet/images";
import { RuntimeAgentResponseError } from "@hitchlet/runtime-client";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import type {
  SQLiteSystemProfiles,
  SystemProfileRow,
} from "@hitchlet/sqlite/lease-monitoring";
import { runtimeAgentTransport } from "../../bootstrap/providers/runtime/runtime-credentials.js";
import { ObservationWorkers } from "../../entrypoints/background/observation-workers.js";

type ProfileSecrets = { get(ref: string): Promise<string> };

function streamId(runtime: string, identity: string): string {
  const bytes = createHash("sha256")
    .update(JSON.stringify([runtime, identity]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/** Drives opted-in native profiles independently of tenant workload collectors. */
export class SystemProfileMonitor {
  private readonly workers = new ObservationWorkers(4);
  private readonly next = new Map<string, { revision: number; atMs: number }>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private tick: Promise<void> | null = null;
  private closed = false;
  private prunedAt = 0;

  public constructor(
    private readonly store: SQLiteSystemProfiles,
    private readonly sources: Pick<
      ArtifactSources,
      "pinSystemProfile" | "systemProfileConnection"
    >,
    private readonly secrets: ProfileSecrets,
    private readonly report: (error: unknown) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.timer = setInterval(() => this.wake(), 1_000);
    this.timer.unref();
    this.wake();
  }

  public status(scope: SystemProfileScope, id: string) {
    return this.store.status(scope, id);
  }

  public history(
    scope: SystemProfileScope,
    id: string,
    since: number,
    until: number,
  ) {
    return this.store.history(scope, id, since, until);
  }

  public async configure(
    scope: SystemProfileScope,
    id: string,
    input: SystemProfileSettings,
  ) {
    if (input.enabled) {
      if (await this.store.onDevice(scope, id)) {
        await this.store.saveDevice(id, input.intervalSeconds);
      } else {
        if (!(await this.store.target(scope, id))) throw notFound();
        if (!input.source) throw new ApplicationError("invalid_request");
        const release = await this.sources.pinSystemProfile(input.source);
        await this.store.save(scope, id, release, input.intervalSeconds);
        this.wake();
      }
    } else {
      await this.store.stop(scope, id);
    }
    return this.store.status(scope, id);
  }

  public async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.tick;
    await Promise.allSettled(this.active.values());
    await this.workers.close();
  }

  private wake(): void {
    if (this.closed || this.tick) return;
    this.tick = this.advance()
      .catch(this.report)
      .finally(() => {
        this.tick = null;
      });
  }

  private async advance(): Promise<void> {
    const now = this.now();
    const tickAt = performance.now();
    const wanted = (await this.store.enabled()).map((row) => ({
      row,
      key: row.scope + "/" + row.resourceId,
    }));
    if (this.closed) return;
    const keys = new Set(wanted.map(({ key }) => key));
    for (const key of this.next.keys())
      if (!keys.has(key)) this.next.delete(key);
    const readiness = ({ row, key }: (typeof wanted)[number]): number => {
      const next = this.next.get(key);
      return next?.revision === row.revision ? next.atMs : 0;
    };
    for (const candidate of wanted.sort(
      (left, right) => readiness(left) - readiness(right),
    )) {
      if (this.active.size >= this.workers.capacity) break;
      const { key, row } = candidate;
      if (this.active.has(key) || readiness(candidate) > tickAt) continue;
      this.next.set(key, {
        revision: row.revision,
        atMs: tickAt + row.intervalSeconds * 1000,
      });
      const operation: Promise<void> = this.workers
        .run(() => this.collect(row))
        .catch(this.report)
        .finally(() => this.active.delete(key));
      this.active.set(key, operation);
    }
    if (now - this.prunedAt >= 60_000) {
      await this.store.prune(now);
      this.prunedAt = now;
    }
  }

  private async collect(row: SystemProfileRow): Promise<void> {
    try {
      const source = await this.sources.systemProfileConnection(
        row.release.origin,
      );
      if (!source) {
        await this.store.fail(row, "source_changed");
        return;
      }
      const bound = await this.store.target(row.scope, row.resourceId);
      if (!bound) {
        await this.store.fail(row, "runtime_unavailable");
        return;
      }
      const profile = NodeRuntimeConfigSchema.parse(
        JSON.parse(bound.config).runtimeProfile,
      );
      const request: RuntimeSystemProfileRequest = {
        scope: row.scope,
        release: row.release,
        nativeEngineId: bound.nativeEngineId,
        installationId: bound.installationId,
        runtimeIdentityId: bound.runtimeIdentityId,
        ...source,
      };
      const transport = runtimeAgentTransport(profile, this.secrets, 30_000);
      const sample = RuntimeSystemProfileSampleSchema.parse(
        await transport.exchangeJson("/v1/system-profile", request),
      );
      if ((sample.pid !== undefined) !== (row.scope === "engine"))
        throw new Error("Profile Runtime returned a different scope");
      await this.store.record(
        row,
        {
          streamId: streamId(bound.runtimeIdentityId, sample.identity),
          sequence: sample.uptimeMs,
          monotonicAtMs: sample.uptimeMs,
          sample: { ...sample.sample, observedAtMs: this.now() },
        },
        sample.pid,
      );
    } catch (error) {
      await this.store.fail(
        row,
        error instanceof RuntimeAgentResponseError && error.statusCode === 404
          ? "unsupported_runtime"
          : "runtime_unavailable",
      );
      this.report(error);
    }
  }
}
