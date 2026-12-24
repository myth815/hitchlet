import {
  ProfileSampleSchema,
  SystemProfileReleaseSchema,
  type LeaseMonitoringHistory,
  type ProfileFrame,
  type SystemProfileRelease,
  type SystemProfileScope,
  type SystemProfileStatus,
} from "@hitchlet/contracts/lease-monitoring";
import {
  NodeRuntimeConfigSchema,
  type DeviceProfileSample,
} from "@hitchlet/contracts/admin";
import type {
  SystemProfileRevision,
  SystemProfileSchedule,
  SystemProfileStore,
  SystemProfileTarget,
} from "@hitchlet/maintenance";
import type { Storage } from "./index.js";

type TargetRow = Readonly<{
  runtimeIdentityId: string;
  nativeEngineId: string;
  installationId: string;
  config: string;
}>;

type StoredProfile = Readonly<{
  scope: SystemProfileScope;
  resource_id: string;
  enabled: bigint;
  interval_seconds: bigint;
  release_json: string;
  latest_at_ms: bigint | null;
  process_id: bigint | null;
  failure: SystemProfileStatus["failure"];
  revision: bigint;
}>;

type SystemSample = { stream: string; uptime: bigint; json: string };
const historyLifetimeMs = 7 * 86_400_000;

function optionalNumber(value: bigint | undefined | null): number | null {
  return value == null ? null : Number(value);
}

/** Persists and finds the two independent Inventory profiles. */
export class SQLiteSystemProfiles implements SystemProfileStore {
  public constructor(private readonly storage: Storage) {}

  /** Resolves the exact Docker Runtime for the Engine or for its Ubuntu system. */
  public async target(
    scope: SystemProfileScope,
    resourceId: string,
  ): Promise<SystemProfileTarget | undefined> {
    const row = await this.storage.get<TargetRow>(
      `SELECT n.runtime_identity_id AS runtimeIdentityId, r.native_id AS nativeEngineId,
        i.installation_id AS installationId, n.config_json AS config
        FROM nodes n JOIN runtime_identities r ON n.runtime_identity_id=r.id AND r.backend_kind='docker'
        JOIN machines m ON m.id=n.machine_id JOIN capacity_pools p ON p.id=n.pool_id AND p.machine_id=m.id
        JOIN installations i ON i.singleton=1
        LEFT JOIN allocations parent ON parent.id=p.parent_allocation_id AND parent.machine_id=m.id
        LEFT JOIN image_artifacts image ON image.id=parent.image_artifact_id
        WHERE n.backend_kind='docker' AND json_type(n.config_json,'$.runtimeProfile.runtimeAgent')='object'
          AND CASE WHEN ?='engine' THEN n.id=?
            WHEN p.parent_allocation_id IS NULL THEN m.id=? AND m.host_os='linux'
            ELSE parent.id=? AND parent.desired_state='present' AND image.guest_os='linux' AND image.environment_kind='vm'
          END
        ORDER BY n.id LIMIT 1`,
      [scope, resourceId, resourceId, resourceId],
    );
    if (row === undefined) return undefined;
    const config: unknown = JSON.parse(row.config);
    if (typeof config !== "object" || config === null) {
      throw new TypeError("Node configuration unavailable");
    }
    return {
      runtimeIdentityId: row.runtimeIdentityId,
      nativeEngineId: row.nativeEngineId,
      installationId: row.installationId,
      runtimeProfile: NodeRuntimeConfigSchema.parse(
        (config as Record<string, unknown>).runtimeProfile,
      ),
    };
  }

  public async onDevice(
    scope: SystemProfileScope,
    id: string,
  ): Promise<boolean> {
    if (scope !== "host") return false;
    return Boolean(
      await this.storage.get(
        `SELECT m.id FROM machines m JOIN host_enrollments e ON e.machine_id=m.id
       WHERE m.id=? AND e.device_credential_hash IS NOT NULL
         AND e.host_identity IS NOT NULL`,
        [id],
      ),
    );
  }

  public async saveDevice(id: string, intervalSeconds: number): Promise<void> {
    await this.storage.run(
      `INSERT INTO system_profiles(scope,resource_id,enabled,interval_seconds,release_json,revision)
       VALUES ('host',?,1,?,'null',1) ON CONFLICT(scope,resource_id) DO UPDATE
       SET enabled=1,interval_seconds=excluded.interval_seconds,release_json='null',
         revision=system_profiles.revision+1,failure=NULL`,
      [id, intervalSeconds],
    );
  }

  public async deviceSettings(id: string) {
    const row = await this.storage.get<{
      revision: number;
      interval_seconds: number;
    }>(
      `SELECT revision,interval_seconds FROM system_profiles
       WHERE scope='host' AND resource_id=? AND enabled=1 AND release_json='null'`,
      [id],
    );
    return row
      ? {
          revision: Number(row.revision),
          intervalSeconds: Number(row.interval_seconds),
        }
      : undefined;
  }

  public recordDevice(id: string, profile: DeviceProfileSample, now: number) {
    return this.record(
      { scope: "host", resourceId: id, revision: profile.revision },
      {
        streamId: profile.bootId,
        sequence: profile.uptimeMs,
        sample: {
          ...profile.metrics,
          observedAtMs: now,
        },
      },
      undefined,
    );
  }

  public async status(
    scope: SystemProfileScope,
    resourceId: string,
  ): Promise<SystemProfileStatus> {
    const [target, row, device] = await Promise.all([
      this.target(scope, resourceId),
      this.storage.get<StoredProfile>(
        "SELECT * FROM system_profiles WHERE scope=? AND resource_id=?",
        [scope, resourceId],
      ),
      this.onDevice(scope, resourceId),
    ]);
    return {
      available: device || target !== undefined,
      ...(device ? { agentManaged: true } : {}),
      enabled: Number(row?.enabled ?? 0) === 1,
      intervalSeconds: Number(row?.interval_seconds ?? 5),
      release:
        row && row.release_json !== "null"
          ? SystemProfileReleaseSchema.parse(JSON.parse(row.release_json))
          : null,
      latestAtMs: optionalNumber(row?.latest_at_ms),
      processId: optionalNumber(row?.process_id),
      failure: row?.failure ?? null,
    };
  }

  public async save(
    scope: SystemProfileScope,
    resourceId: string,
    release: SystemProfileRelease,
    intervalSeconds: number,
  ): Promise<void> {
    await this.storage.run(
      `INSERT INTO system_profiles(scope,resource_id,enabled,interval_seconds,release_json,revision)
       VALUES (?,?,1,?,?,1) ON CONFLICT(scope,resource_id) DO UPDATE
       SET enabled=1,interval_seconds=excluded.interval_seconds,release_json=excluded.release_json,
         revision=system_profiles.revision+1,failure=NULL`,
      [scope, resourceId, intervalSeconds, JSON.stringify(release)],
    );
  }

  public async stop(
    scope: SystemProfileScope,
    resourceId: string,
  ): Promise<void> {
    await this.storage.run(
      "UPDATE system_profiles SET enabled=0,revision=revision+1,failure=NULL WHERE scope=? AND resource_id=? AND enabled=1",
      [scope, resourceId],
    );
  }

  public async enabled(): Promise<SystemProfileSchedule[]> {
    const rows = await this.storage.all<StoredProfile>(
      "SELECT * FROM system_profiles WHERE enabled=1 AND release_json<>'null' ORDER BY scope,resource_id",
    );
    return rows.map(
      (row): SystemProfileSchedule => ({
        scope: row.scope,
        resourceId: row.resource_id,
        intervalSeconds: Number(row.interval_seconds),
        release: SystemProfileReleaseSchema.parse(JSON.parse(row.release_json)),
        revision: Number(row.revision),
      }),
    );
  }

  /** Commits a sample only while the persisted configuration matches its caller. */
  public async record(
    row: SystemProfileRevision,
    frame: ProfileFrame,
    pid: number | undefined,
  ): Promise<void> {
    const [scope, id, revision] = [
      row.scope,
      row.resourceId,
      row.revision,
    ] as const;
    const at = frame.sample.observedAtMs;
    const uptime = frame.monotonicAtMs ?? frame.sequence;
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: `INSERT OR IGNORE INTO system_profile_samples(scope,resource_id,stream_id,uptime_ms,at_ms,sample_json)
          SELECT scope,resource_id,?,?,?,? FROM system_profiles
          WHERE scope=? AND resource_id=? AND enabled=1 AND revision=?`,
        params: [
          frame.streamId,
          uptime,
          at,
          JSON.stringify(frame.sample),
          scope,
          id,
          revision,
        ],
      },
      {
        kind: "run",
        sql: `UPDATE system_profiles SET latest_at_ms=?,process_id=?,failure=NULL
          WHERE scope=? AND resource_id=? AND enabled=1 AND revision=? AND (latest_at_ms IS NULL OR latest_at_ms<=?)`,
        params: [at, pid ?? null, scope, id, revision, at],
      },
    ]);
  }

  public async fail(
    row: SystemProfileRevision,
    reason: NonNullable<SystemProfileStatus["failure"]>,
  ): Promise<void> {
    await this.storage.run(
      "UPDATE system_profiles SET failure=? WHERE scope=? AND resource_id=? AND enabled=1 AND revision=? AND failure IS NOT ?",
      [reason, row.scope, row.resourceId, row.revision, reason],
    );
  }

  public async prune(now: number): Promise<void> {
    await this.storage.run("DELETE FROM system_profile_samples WHERE at_ms<?", [
      now - historyLifetimeMs,
    ]);
  }

  public async history(
    scope: SystemProfileScope,
    resourceId: string,
    since: number,
    until: number,
  ): Promise<LeaseMonitoringHistory> {
    const rows =
      until - since <= 3_600_000
        ? await this.storage.all<SystemSample>(
            `SELECT stream,uptime,json FROM (
          SELECT stream_id AS stream,uptime_ms AS uptime,sample_json AS json,at_ms
          FROM system_profile_samples WHERE scope=? AND resource_id=? AND at_ms BETWEEN ? AND ?
          ORDER BY at_ms DESC,uptime_ms DESC LIMIT 3601
        ) ORDER BY at_ms,uptime`,
            [scope, resourceId, since, until],
          )
        : await this.overview(scope, resourceId, since, until);
    return {
      samples: rows.map(({ stream, uptime, json }) => ({
        streamId: stream,
        sequence: Number(uptime),
        monotonicAtMs: Number(uptime),
        sample: ProfileSampleSchema.parse(JSON.parse(json)),
      })),
      events: [],
    };
  }

  private overview(
    scope: SystemProfileScope,
    resourceId: string,
    since: number,
    until: number,
  ) {
    const width = Math.ceil((until - since + 1) / 900);
    return this.storage.all<SystemSample>(
      `WITH RECURSIVE
       params(since,until,width,scope,id) AS (VALUES(?,?,?,?,?)),
       buckets(low,high) AS (
         SELECT since,MIN(until,since+width-1) FROM params UNION ALL
         SELECT low+width,MIN(until,high+width) FROM buckets CROSS JOIN params WHERE low+width<=until
       ),
       samples AS (
         SELECT (SELECT rowid FROM system_profile_samples s
           WHERE s.scope=p.scope AND s.resource_id=p.id AND s.at_ms BETWEEN b.low AND b.high
           ORDER BY s.at_ms,s.uptime_ms LIMIT 1) AS sample
         FROM buckets b CROSS JOIN params p
         UNION
         SELECT (SELECT rowid FROM system_profile_samples s
           WHERE s.scope=p.scope AND s.resource_id=p.id AND s.at_ms BETWEEN b.low AND b.high
           ORDER BY s.at_ms DESC,s.uptime_ms DESC LIMIT 1)
         FROM buckets b CROSS JOIN params p
       )
       SELECT s.stream_id AS stream,s.uptime_ms AS uptime,s.sample_json AS json
       FROM samples JOIN system_profile_samples s ON s.rowid=samples.sample
       ORDER BY s.at_ms,s.uptime_ms`,
      [since, until, width, scope, resourceId],
    );
  }
}
