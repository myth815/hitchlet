import { randomUUID } from "node:crypto";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import {
  ProfileSampleSchema,
  type LeaseMonitoring,
  type LeaseMonitoringHistory,
  type LeaseMonitoringSettings,
  type RuntimeLeaseProfileReceipt,
} from "@hitchlet/contracts/lease-monitoring";
import type { Storage } from "./index.js";
import { sqliteCurrentTimeMs } from "./transaction-clock.js";
import { activeToolLease } from "./tooling/tool-activation-store.js";

export type ProfileTarget = Readonly<{
  allocationId: string;
  generation: number;
  containerId: string;
  connectionRevisionId: string;
  runtimeIdentityId: string;
  nodeId: string;
}>;

export type LeaseProfileRow = ProfileTarget & {
  leaseId: string;
  ticketId: string;
  sessionId: string;
  openedAtMs: number;
  enabled: number;
  intervalSeconds: number;
  retentionDays: number;
  state: LeaseMonitoring["state"];
  cursorStream: string | null;
  cursorSequence: number | null;
  lastSampleAtMs: number | null;
  live: number;
};

type ProfileWindow = Readonly<{ since: number; until: number }>;
type SampleRow = Readonly<{ stream: string; seq: bigint; json: string }>;

const live = `${activeToolLease} AND l.generation=a.generation`;
const lease =
  "JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id";
const selection = `p.lease_id AS leaseId,p.ticket_id AS ticketId,`.concat(
  `p.allocation_id AS allocationId,p.generation AS generation,p.container_id AS containerId,
  p.connection_revision_id AS connectionRevisionId,p.runtime_identity_id AS runtimeIdentityId,
  p.node_id AS nodeId,p.session_id AS sessionId,p.opened_at_ms AS openedAtMs,p.enabled AS enabled,
  p.interval_seconds AS intervalSeconds,p.retention_days AS retentionDays,p.state AS state,
  p.cursor_stream AS cursorStream,p.cursor_sequence AS cursorSequence,p.last_sample_at_ms AS lastSampleAtMs`,
);
const matchedLease = `JOIN leases l ON l.id=p.lease_id
  JOIN allocations a ON a.id=p.allocation_id JOIN tickets t ON t.id=p.ticket_id`;

/** Stores the lease preference and workload samples beside the serving ledger. */
export class SQLiteLeaseMonitoring {
  public constructor(private readonly storage: Storage) {}

  public async view(
    ticketId: string,
    owner: string | undefined,
  ): Promise<LeaseMonitoring> {
    const ticket = await this.storage.get<{
      available: bigint;
      cpuLimit: bigint | null;
    }>(
      `SELECT (
        SELECT json_extract(a.resource_contract_json,'$.limit.cpuMillis')
        FROM leases l JOIN allocations a ON a.id=l.allocation_id
        WHERE l.ticket_id=t.id AND a.generation=l.generation ORDER BY l.generation DESC LIMIT 1
      ) AS cpuLimit, EXISTS(SELECT 1 FROM leases l JOIN allocations a ON a.id=l.allocation_id
        JOIN nodes n ON n.id=a.node_id AND n.backend_kind='docker'
        WHERE l.ticket_id=t.id AND ${live}
        AND EXISTS(SELECT 1 FROM operations op WHERE op.allocation_id=a.id AND op.generation=a.generation
          AND op.kind='allocation.provision' AND op.state='succeeded'
          AND json_type(op.intent_json,'$.runtimeConfig.runtimeProfile.toolSession')='object')) AS available
        FROM tickets t WHERE t.id=? AND (? IS NULL OR t.consumer_id=?)`,
      [ticketId, owner ?? null, owner ?? null],
    );
    if (!ticket) throw notFound();
    const row = await this.storage.get<LeaseProfileRow>(
      `SELECT ${selection},(${live} AND p.generation=a.generation) AS live
        FROM lease_profiles p ${matchedLease} WHERE p.ticket_id=? ORDER BY p.opened_at_ms DESC LIMIT 1`,
      [ticketId],
    );
    return {
      available: Number(ticket.available) === 1,
      enabled: Number(row?.enabled ?? 0) === 1 && Number(row?.live ?? 0) === 1,
      state: row?.state ?? "off",
      intervalSeconds: Number(row?.intervalSeconds ?? 5),
      retentionDays: Number(row?.retentionDays ?? 7),
      cpuLimitMillis: ticket.cpuLimit === null ? null : Number(ticket.cpuLimit),
      latestAtMs:
        row?.lastSampleAtMs == null ? null : Number(row.lastSampleAtMs),
    };
  }

  public async configure(
    ticketId: string,
    owner: string,
    leaseId: string,
    target: ProfileTarget | undefined,
    settings: LeaseMonitoringSettings,
    now: number,
  ): Promise<LeaseMonitoring> {
    if (!settings.enabled) {
      await this.storage.run(
        `UPDATE lease_profiles SET enabled=0,interval_seconds=?,retention_days=?,
          state=CASE WHEN state='off' THEN 'off' ELSE 'stopping' END
          WHERE ticket_id=? AND lease_id=? AND EXISTS(
            SELECT 1 FROM tickets WHERE id=? AND consumer_id=?)`,
        [
          settings.intervalSeconds,
          settings.retentionDays,
          ticketId,
          leaseId,
          ticketId,
          owner,
        ],
      );
      return this.view(ticketId, owner);
    }
    if (!target) throw conflict("tool_pack_unsupported");
    const result = await this.storage.run(
      `INSERT INTO lease_profiles (lease_id,ticket_id,allocation_id,generation,container_id,
        connection_revision_id,runtime_identity_id,node_id,session_id,opened_at_ms,enabled,interval_seconds,retention_days,state)
       SELECT l.id,t.id,a.id,a.generation,?,?,?,?,?,?,1,?,?,'starting'
       FROM tickets t ${lease} WHERE t.id=? AND t.consumer_id=? AND l.id=? AND a.id=?
         AND a.generation=? AND a.runtime_identity_id=? AND a.node_id=? AND ${live}
       ON CONFLICT(lease_id) DO UPDATE SET
         session_id=CASE WHEN lease_profiles.enabled=1 AND lease_profiles.generation=excluded.generation THEN lease_profiles.session_id ELSE excluded.session_id END,
         opened_at_ms=CASE WHEN lease_profiles.enabled=1 AND lease_profiles.generation=excluded.generation THEN lease_profiles.opened_at_ms ELSE excluded.opened_at_ms END,
         cursor_stream=CASE WHEN lease_profiles.enabled=1 AND lease_profiles.generation=excluded.generation THEN lease_profiles.cursor_stream END,
         cursor_sequence=CASE WHEN lease_profiles.enabled=1 AND lease_profiles.generation=excluded.generation THEN lease_profiles.cursor_sequence END,
         state=CASE WHEN lease_profiles.enabled=1 AND lease_profiles.generation=excluded.generation THEN lease_profiles.state ELSE 'starting' END,
         allocation_id=excluded.allocation_id,generation=excluded.generation,container_id=excluded.container_id,
         connection_revision_id=excluded.connection_revision_id,runtime_identity_id=excluded.runtime_identity_id,node_id=excluded.node_id,
         enabled=1,interval_seconds=excluded.interval_seconds,retention_days=excluded.retention_days`,
      [
        target.containerId,
        target.connectionRevisionId,
        target.runtimeIdentityId,
        target.nodeId,
        randomUUID(),
        now,
        settings.intervalSeconds,
        settings.retentionDays,
        ticketId,
        owner,
        leaseId,
        target.allocationId,
        target.generation,
        target.runtimeIdentityId,
        target.nodeId,
      ],
    );
    if (result.changes !== 1n) throw conflict("lease_not_accessible");
    return this.view(ticketId, owner);
  }

  public async dueProfiles(): Promise<LeaseProfileRow[]> {
    const rows = await this.storage.all<LeaseProfileRow>(`SELECT ${selection},
      (${live} AND p.generation=a.generation) AS live FROM lease_profiles p ${matchedLease}
      WHERE p.enabled=1 OR p.state='stopping' ORDER BY p.lease_id`);
    return rows.map((row) => ({
      ...row,
      generation: Number(row.generation),
      openedAtMs: Number(row.openedAtMs),
      enabled: Number(row.enabled),
      live: Number(row.live),
      intervalSeconds: Number(row.intervalSeconds),
      retentionDays: Number(row.retentionDays),
      cursorSequence:
        row.cursorSequence === null ? null : Number(row.cursorSequence),
    }));
  }

  public async recordResult(
    row: LeaseProfileRow,
    receipt: RuntimeLeaseProfileReceipt,
    now: number,
  ): Promise<void> {
    const current = `p.lease_id=? AND p.session_id=? AND p.generation=?`;
    const canRecord = `p.enabled=1 AND ${live} AND p.generation=a.generation`;
    const identity = [row.leaseId, row.sessionId, row.generation] as const;
    const samples = receipt.samples.filter(
      (frame) =>
        frame.sample.observedAtMs >= row.openedAtMs &&
        frame.sample.observedAtMs <= now + 5_000,
    );
    const writes = samples.map((frame) => ({
      kind: "run" as const,
      sql: `INSERT OR IGNORE INTO lease_profile_samples(lease_id,stream_id,sequence,observed_at_ms,sample_json)
        SELECT p.lease_id,?,?,?,? FROM lease_profiles p ${matchedLease} WHERE ${current} AND ${canRecord}`,
      params: [
        frame.streamId,
        frame.sequence,
        frame.sample.observedAtMs,
        JSON.stringify(frame.sample),
        ...identity,
      ],
    }));
    await this.storage.batchTransaction([
      ...writes,
      {
        kind: "run",
        sql: `UPDATE lease_profiles AS p SET
          cursor_stream=COALESCE(?,cursor_stream),cursor_sequence=COALESCE(?,cursor_sequence),
          last_sample_at_ms=(SELECT max(observed_at_ms) FROM lease_profile_samples s WHERE s.lease_id=p.lease_id),
          state=?,enabled=CASE WHEN ?='off' THEN 0 ELSE enabled END,
          oom_at_ms=COALESCE(oom_at_ms,?),oom_exit_code=COALESCE(oom_exit_code,?)
          WHERE ${current} AND
            (?='off' OR (${
              row.enabled === 1
                ? `EXISTS(SELECT 1 FROM tickets t ${lease}
                 WHERE t.id=p.ticket_id AND l.id=p.lease_id AND ${canRecord})`
                : "p.enabled=0"
            }))`,
        params: [
          receipt.cursor?.streamId ?? null,
          receipt.cursor?.sequence ?? null,
          receipt.state,
          receipt.state,
          receipt.oom?.observedAtMs ?? null,
          receipt.oom?.exitCode ?? null,
          ...identity,
          receipt.state,
        ],
      },
    ]);
  }

  public async prune(now: number): Promise<void> {
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: `DELETE FROM lease_profile_samples AS s WHERE EXISTS(
          SELECT 1 FROM lease_profiles p WHERE p.lease_id=s.lease_id
            AND s.observed_at_ms < ? - p.retention_days * 86400000)`,
        params: [now],
      },
      {
        kind: "run",
        sql: `UPDATE lease_profiles SET
          last_sample_at_ms=CASE WHEN last_sample_at_ms>=?-retention_days*86400000 THEN last_sample_at_ms END,
          oom_at_ms=CASE WHEN oom_at_ms>=?-retention_days*86400000 THEN oom_at_ms END,
          oom_exit_code=CASE WHEN oom_at_ms>=?-retention_days*86400000 THEN oom_exit_code END
          WHERE last_sample_at_ms<?-retention_days*86400000 OR oom_at_ms<?-retention_days*86400000`,
        params: [now, now, now, now, now],
      },
    ]);
  }

  public async history(
    ticketId: string,
    owner: string | undefined,
    since: number,
    until: number,
  ): Promise<LeaseMonitoringHistory> {
    await this.view(ticketId, owner);
    const window = { since, until };
    const rows =
      until - since <= 3_600_000
        ? await this.readRecent(ticketId, window)
        : await this.readOverview(ticketId, window);
    const events = await this.storage.all<{ at: bigint; code: bigint | null }>(
      `SELECT oom_at_ms AS at,oom_exit_code AS code FROM lease_profiles
       WHERE ticket_id=? AND oom_at_ms BETWEEN ? AND ?
         AND oom_at_ms>=${sqliteCurrentTimeMs} - retention_days * 86400000 ORDER BY oom_at_ms`,
      [ticketId, since, until],
    );
    return {
      samples: rows.map(({ stream, seq, json }) => ({
        streamId: stream,
        sequence: Number(seq),
        sample: ProfileSampleSchema.parse(JSON.parse(json)),
      })),
      events: events.map(({ at, code }) => ({
        kind: "oom",
        observedAtMs: Number(at),
        ...(code === null ? {} : { exitCode: Number(code) }),
      })),
    };
  }

  private readRecent(
    ticketId: string,
    window: ProfileWindow,
  ): Promise<SampleRow[]> {
    return this.storage.all<SampleRow>(
      `SELECT stream,seq,json FROM (
         SELECT s.stream_id AS stream,s.sequence AS seq,s.sample_json AS json,s.observed_at_ms
         FROM lease_profiles p JOIN lease_profile_samples s ON s.lease_id=p.lease_id
         WHERE p.ticket_id=? AND s.observed_at_ms BETWEEN ? AND ?
           AND s.observed_at_ms >= ${sqliteCurrentTimeMs} - p.retention_days * 86400000
         ORDER BY s.observed_at_ms DESC,s.stream_id DESC,s.sequence DESC LIMIT 3601
       ) ORDER BY observed_at_ms,stream,seq`,
      [ticketId, window.since, window.until],
    );
  }

  /** Keep the first and last readings of each bucket so short bursts retain their edges. */
  private readOverview(
    ticketId: string,
    window: ProfileWindow,
  ): Promise<SampleRow[]> {
    const bucketMs = Math.ceil((window.until - window.since + 1) / 900);
    return this.storage.all<SampleRow>(
      `WITH RECURSIVE
       params(since,until,width,ticket) AS (VALUES (?,?,?,?)),
       buckets(start,width,until) AS (
         SELECT since,width,until FROM params UNION ALL
         SELECT start+width,width,until FROM buckets WHERE start+width<=until
       ), retained AS (
         SELECT p.lease_id,MAX(params.since,${sqliteCurrentTimeMs} - retention_days * 86400000) AS start
           FROM lease_profiles p JOIN params ON p.ticket_id=params.ticket
       ), selected AS (
         SELECT (SELECT s.rowid FROM lease_profile_samples s
           WHERE s.lease_id=p.lease_id AND s.observed_at_ms>=MAX(b.start,p.start)
             AND s.observed_at_ms<=MIN(b.start+b.width-1,b.until)
           ORDER BY s.observed_at_ms,s.sequence LIMIT 1) AS sample
         FROM retained p CROSS JOIN buckets b WHERE b.start+b.width>p.start
         UNION
         SELECT (SELECT s.rowid FROM lease_profile_samples s
           WHERE s.lease_id=p.lease_id AND s.observed_at_ms>=MAX(b.start,p.start)
             AND s.observed_at_ms<=MIN(b.start+b.width-1,b.until)
           ORDER BY s.observed_at_ms DESC,s.sequence DESC LIMIT 1) AS sample
         FROM retained p CROSS JOIN buckets b WHERE b.start+b.width>p.start
       )
       SELECT s.stream_id AS stream,s.sequence AS seq,s.sample_json AS json
       FROM selected JOIN lease_profile_samples s ON s.rowid=selected.sample
       ORDER BY s.observed_at_ms,s.stream_id,s.sequence`,
      [window.since, window.until, bucketMs, ticketId],
    );
  }
}
