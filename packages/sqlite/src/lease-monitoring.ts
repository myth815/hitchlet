import { randomUUID } from "node:crypto";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import {
  ProfileSampleSchema,
  leaseProfileReplayWindowMs,
  type LeaseMonitoring,
  type LeaseMonitoringHistory,
  type LeaseMonitoringSettings,
  type RuntimeLeaseProfileReceipt,
} from "@hitchlet/contracts/lease-monitoring";
import type {
  LeaseMonitoringProfile,
  LeaseMonitoringSelection,
  LeaseMonitoringStore,
  LeaseMonitoringTarget,
} from "@hitchlet/maintenance";
import type { Storage } from "./index.js";
import { sqliteCurrentTimeMs } from "./transaction-clock.js";
import { activeToolLease } from "./tooling/tool-activation-store.js";

type ProfileWindow = Readonly<{ since: number; until: number }>;
type SampleRow = Readonly<{ stream: string; seq: bigint; json: string }>;
type SelectionRow = Readonly<{
  allocationId: string;
  generation: bigint | number;
  runtimeIdentityId: string;
  nodeId: string;
  leaseId: string;
  containerId: string;
  connectionRevisionId: string | null;
}>;
type DueProfileRow = Readonly<{
  leaseId: string;
  ticketId: string;
  allocationId: string;
  generation: bigint | number;
  containerId: string;
  connectionRevisionId: string;
  runtimeIdentityId: string;
  nodeId: string;
  sessionId: string;
  openedAtMs: bigint | number;
  enabled: bigint | number;
  intervalSeconds: bigint | number;
  retentionDays: bigint | number;
  state: LeaseMonitoring["state"];
  cursorStream: string | null;
  cursorSequence: bigint | number | null;
  cursorClockOffset: bigint | number | null;
  restartPending: bigint | number | null;
  lastSampleAtMs: bigint | number | null;
  eventsReadThroughMs: bigint | number | null;
  live: bigint | number;
  stopAtMs: bigint | number | null;
}>;

const live = `${activeToolLease} AND l.generation=a.generation`;
const stopAt = `CASE
  WHEN t.phase IN ('releasing','released') AND l.state IN ('revoking','revoked')
    THEN MIN(t.termination_requested_at_ms, COALESCE(l.expires_at_ms,t.termination_requested_at_ms))
  WHEN t.phase='ready' AND l.state='active' AND l.expires_at_ms<=${sqliteCurrentTimeMs}
    THEN l.expires_at_ms
  END`;
const eventCutoff = `CASE
  WHEN p.disabled_at_ms IS NOT NULL
    THEN MIN(p.disabled_at_ms,COALESCE((${stopAt}),p.disabled_at_ms))
  ELSE (${stopAt})
  END`;
const lease =
  "JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id";
const selection = `p.lease_id AS leaseId,p.ticket_id AS ticketId,`.concat(
  `p.allocation_id AS allocationId,p.generation AS generation,p.container_id AS containerId,
  p.connection_revision_id AS connectionRevisionId,p.runtime_identity_id AS runtimeIdentityId,
  p.node_id AS nodeId,p.session_id AS sessionId,p.opened_at_ms AS openedAtMs,p.enabled AS enabled,
  p.interval_seconds AS intervalSeconds,p.retention_days AS retentionDays,p.state AS state,
  p.cursor_stream AS cursorStream,p.cursor_sequence AS cursorSequence,p.cursor_clock_offset_ms AS cursorClockOffset,
  CASE WHEN p.last_sample_at_ms>=${sqliteCurrentTimeMs} - p.retention_days * 86400000
    THEN p.last_sample_at_ms END AS lastSampleAtMs,p.events_read_through_ms AS eventsReadThroughMs,
  p.restart_pending AS restartPending, ${stopAt} AS stopAtMs`,
);
const matchedLease = `JOIN leases l ON l.id=p.lease_id
  JOIN allocations a ON a.id=p.allocation_id JOIN tickets t ON t.id=p.ticket_id`;
const retainedAfter = `MAX(?,${sqliteCurrentTimeMs}) - p.retention_days * 86400000`;
const sameSessionTarget = `lease_profiles.generation=excluded.generation
  AND lease_profiles.allocation_id=excluded.allocation_id
  AND lease_profiles.container_id=excluded.container_id
  AND lease_profiles.runtime_identity_id=excluded.runtime_identity_id`;
const reopenAfterDrain = `lease_profiles.enabled=0 AND lease_profiles.state='stopping' AND ${sameSessionTarget}`;
const preserveSession = `(${reopenAfterDrain}) OR (lease_profiles.enabled=1 AND ${sameSessionTarget})`;

/** Stores the lease preference and workload samples beside the serving ledger. */
export class SQLiteLeaseMonitoring implements LeaseMonitoringStore {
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
        SELECT CASE WHEN json_extract(m.details_json,'$.memberName')='workload'
          THEN json_extract(m.details_json,'$.resources.cpuMillis')
          ELSE json_extract(a.resource_contract_json,'$.limit.cpuMillis') END
        FROM leases l JOIN allocations a ON a.id=l.allocation_id
        LEFT JOIN managed_resources m ON m.allocation_id=a.id AND m.generation=a.generation AND m.kind='container'
          AND m.ownership='owned' AND COALESCE(json_extract(m.details_json,'$.memberName'),'workload')='workload'
        WHERE l.ticket_id=t.id AND a.generation=l.generation ORDER BY l.generation DESC,m.id LIMIT 1
      ) AS cpuLimit, EXISTS(SELECT 1 FROM leases l JOIN allocations a ON a.id=l.allocation_id
        JOIN nodes n ON n.id=a.node_id AND n.backend_kind='docker'
        WHERE l.ticket_id=t.id AND ${live}
        AND EXISTS(SELECT 1 FROM operations op WHERE op.allocation_id=a.id AND op.generation=a.generation
          AND op.kind='allocation.provision' AND op.state='succeeded'
          AND json_extract(op.intent_json,'$.executionMode')='docker')) AS available
        FROM tickets t WHERE t.id=? AND (? IS NULL OR t.consumer_id=?)`,
      [ticketId, owner ?? null, owner ?? null],
    );
    if (!ticket) throw notFound();
    const row = await this.storage.get<DueProfileRow>(
      `SELECT ${selection},(${live} AND p.generation=a.generation) AS live
        FROM lease_profiles p ${matchedLease} WHERE p.ticket_id=? ORDER BY p.opened_at_ms DESC LIMIT 1`,
      [ticketId],
    );
    return {
      available: Number(ticket.available) === 1,
      enabled:
        (Number(row?.enabled ?? 0) === 1 ||
          Number(row?.restartPending ?? 0) === 1) &&
        Number(row?.live ?? 0) === 1,
      state:
        row && Number(row.enabled) === 1 && Number(row.live) === 0
          ? "stopping"
          : (row?.state ?? "off"),
      intervalSeconds: Number(row?.intervalSeconds ?? 5),
      retentionDays: Number(row?.retentionDays ?? 7),
      cpuLimitMillis: ticket.cpuLimit === null ? null : Number(ticket.cpuLimit),
      latestAtMs:
        row?.lastSampleAtMs == null ? null : Number(row.lastSampleAtMs),
    };
  }

  /** Reads the owned workload of a live lease. */
  public async profileTarget(
    ticketId: string,
    owner: string | undefined,
  ): Promise<LeaseMonitoringSelection | undefined> {
    const target = await this.storage.get<SelectionRow>(
      `SELECT a.id AS allocationId,a.generation,a.runtime_identity_id AS runtimeIdentityId,
          a.node_id AS nodeId,l.id AS leaseId,m.provider_id AS containerId,o.connection_revision_id AS connectionRevisionId
        FROM tickets t ${lease}
        JOIN managed_resources m ON m.allocation_id=a.id AND m.generation=a.generation
          AND m.kind='container' AND m.ownership='owned' AND m.observed_state='present'
          AND COALESCE(json_extract(m.details_json,'$.memberName'),'workload')='workload'
        JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
          AND o.kind='allocation.provision' AND o.state='succeeded'
          AND json_extract(o.intent_json,'$.executionMode')='docker'
        WHERE t.id=? AND (? IS NULL OR t.consumer_id=?) AND ${live}
        ORDER BY o.created_at_ms DESC,m.id LIMIT 1`,
      [ticketId, owner ?? null, owner ?? null],
    );
    if (
      !target?.connectionRevisionId ||
      !/^[a-f0-9]{64}$/u.test(target.containerId)
    )
      return undefined;
    return {
      allocationId: target.allocationId,
      generation: Number(target.generation),
      containerId: target.containerId,
      connectionRevisionId: target.connectionRevisionId,
      runtimeIdentityId: target.runtimeIdentityId,
      nodeId: target.nodeId,
      leaseId: target.leaseId,
    };
  }

  public async configure(
    ticketId: string,
    owner: string,
    leaseId: string,
    target: LeaseMonitoringTarget | undefined,
    settings: LeaseMonitoringSettings,
    now: number,
  ): Promise<LeaseMonitoring> {
    if (!settings.enabled) {
      await this.storage.run(
        `UPDATE lease_profiles SET enabled=0,restart_pending=0,
          disabled_at_ms=COALESCE(disabled_at_ms,MAX(?,${sqliteCurrentTimeMs})),
          state=CASE WHEN state='off' THEN 'off' ELSE 'stopping' END
          WHERE ticket_id=? AND lease_id=? AND EXISTS(
            SELECT 1 FROM tickets WHERE id=? AND consumer_id=?)`,
        [now, ticketId, leaseId, ticketId, owner],
      );
      return this.view(ticketId, owner);
    }
    if (!target) throw conflict("lease_not_accessible");
    const result = await this.storage.run(
      `INSERT INTO lease_profiles (lease_id,ticket_id,allocation_id,generation,container_id,
        connection_revision_id,runtime_identity_id,node_id,session_id,opened_at_ms,enabled,interval_seconds,retention_days,state)
       SELECT l.id,t.id,a.id,a.generation,?,?,?,?,?,?,1,?,?,'starting'
       FROM tickets t ${lease} WHERE t.id=? AND t.consumer_id=? AND l.id=? AND a.id=?
         AND a.generation=? AND a.runtime_identity_id=? AND a.node_id=? AND ${live}
       ON CONFLICT(lease_id) DO UPDATE SET
         session_id=CASE WHEN ${preserveSession} THEN lease_profiles.session_id ELSE excluded.session_id END,
         opened_at_ms=CASE WHEN ${preserveSession} THEN lease_profiles.opened_at_ms ELSE excluded.opened_at_ms END,
         disabled_at_ms=CASE WHEN ${preserveSession} THEN lease_profiles.disabled_at_ms END,
         cursor_stream=CASE WHEN ${preserveSession} THEN lease_profiles.cursor_stream END,
         cursor_sequence=CASE WHEN ${preserveSession} THEN lease_profiles.cursor_sequence END,
         cursor_clock_offset_ms=CASE WHEN ${preserveSession} THEN lease_profiles.cursor_clock_offset_ms END,
         events_read_through_ms=CASE WHEN ${preserveSession} THEN lease_profiles.events_read_through_ms END,
         state=CASE WHEN ${preserveSession} THEN lease_profiles.state ELSE 'starting' END,
         allocation_id=excluded.allocation_id,generation=excluded.generation,container_id=excluded.container_id,
         connection_revision_id=excluded.connection_revision_id,runtime_identity_id=excluded.runtime_identity_id,node_id=excluded.node_id,
         enabled=CASE WHEN ${reopenAfterDrain} THEN 0 ELSE 1 END,
         restart_pending=CASE WHEN ${reopenAfterDrain} THEN 1 ELSE 0 END,interval_seconds=excluded.interval_seconds,retention_days=excluded.retention_days`,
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

  public async dueProfiles(
    leaseId?: string,
  ): Promise<LeaseMonitoringProfile[]> {
    const rows = await this.storage.all<DueProfileRow>(
      `SELECT ${selection},
      (${live} AND p.generation=a.generation) AS live FROM lease_profiles p ${matchedLease}
      WHERE (p.enabled=1 OR p.state='stopping') ${leaseId === undefined ? "" : "AND p.lease_id=?"} ORDER BY p.lease_id`,
      leaseId === undefined ? [] : [leaseId],
    );
    return rows.map(
      (row): LeaseMonitoringProfile => ({
        leaseId: row.leaseId,
        ticketId: row.ticketId,
        allocationId: row.allocationId,
        generation: Number(row.generation),
        containerId: row.containerId,
        connectionRevisionId: row.connectionRevisionId,
        runtimeIdentityId: row.runtimeIdentityId,
        nodeId: row.nodeId,
        sessionId: row.sessionId,
        openedAtMs: Number(row.openedAtMs),
        enabled: Number(row.enabled) === 1,
        intervalSeconds: Number(row.intervalSeconds),
        retentionDays: Number(row.retentionDays),
        state: row.state,
        cursorStream: row.cursorStream,
        cursorSequence:
          row.cursorSequence === null ? null : Number(row.cursorSequence),
        cursorClockOffset:
          row.cursorClockOffset === null ? null : Number(row.cursorClockOffset),
        restartPending: Number(row.restartPending ?? 0) === 1,
        lastSampleAtMs:
          row.lastSampleAtMs === null ? null : Number(row.lastSampleAtMs),
        eventsReadThroughMs:
          row.eventsReadThroughMs === null
            ? null
            : Number(row.eventsReadThroughMs),
        live: Number(row.live) === 1,
        stopAtMs: row.stopAtMs === null ? null : Number(row.stopAtMs),
      }),
    );
  }

  public async recordResult(
    row: LeaseMonitoringProfile,
    receipt: RuntimeLeaseProfileReceipt,
    now: number,
    exchangeFailed = false,
  ): Promise<void> {
    const current = `p.lease_id=? AND p.session_id=? AND p.generation=?`;
    const canRecord = `p.enabled=1 AND ${live} AND p.generation=a.generation`;
    const identity = [row.leaseId, row.sessionId, row.generation] as const;
    const last = receipt.samples.at(-1);
    const first = receipt.samples[0];
    if (
      last &&
      receipt.samples.some(
        (sample, index) =>
          sample.streamId !== last.streamId ||
          (index > 0 &&
            sample.sequence !== receipt.samples[index - 1]!.sequence + 1),
      )
    )
      throw new Error("Profile receipt contains unordered samples");

    const sameStream =
      first !== undefined && row.cursorStream === first.streamId;
    const previousOffset = row.cursorClockOffset;
    const runtimeOffset =
      receipt.runtimeNowMs === undefined
        ? (previousOffset ?? 0)
        : now - receipt.runtimeNowMs;
    const sampleClockOffset =
      receipt.sampleClockMs === undefined
        ? runtimeOffset
        : now - receipt.sampleClockMs;
    const calibratedOffset =
      sameStream &&
      previousOffset !== null &&
      Math.abs(sampleClockOffset - previousOffset) <= 2_000
        ? previousOffset
        : sampleClockOffset;
    const times = receipt.samples.map(({ sample }) => sample.observedAtMs);
    // Shift the entire batch. Clamping individual timestamps flattens rate intervals.
    // A v3 receipt carries a measured upper bound for the durable cutoff.
    const upperOffset = receipt.sampleClockUpperOffsetMs;
    const sampleOffset =
      (upperOffset !== undefined && sameStream ? previousOffset : null) ??
      receipt.sampleCenterOffsetMs ??
      (times.length
        ? Math.min(
            now - Math.max(...times),
            Math.max(calibratedOffset, row.openedAtMs - Math.min(...times)),
          )
        : calibratedOffset);
    const liveWrite = `EXISTS(SELECT 1 FROM tickets t ${lease}
      WHERE t.id=p.ticket_id AND l.id=p.lease_id AND ${canRecord})`;
    const normalizedTimes = times.map((time) =>
      Math.max(0, time + sampleOffset),
    );
    const writes = receipt.samples.map((frame, index) => {
      const observedAtMs = normalizedTimes[index]!;
      return {
        kind: "run" as const,
        sql: `INSERT INTO lease_profile_samples(lease_id,stream_id,sequence,observed_at_ms,sample_json)
          SELECT p.lease_id,?,?,?,? FROM lease_profiles p ${matchedLease}
          WHERE ${current} AND p.enabled=1 AND p.generation=a.generation
            AND ((${live}) OR ?<= (${stopAt}))
            AND ?>=(${retainedAfter})
            AND (p.cursor_stream IS NOT ? OR p.cursor_sequence IS NULL OR ?>p.cursor_sequence)
          ON CONFLICT(lease_id,stream_id,sequence) DO NOTHING`,
        params: [
          frame.streamId,
          frame.sequence,
          observedAtMs,
          JSON.stringify({ ...frame.sample, observedAtMs }),
          ...identity,
          upperOffset === undefined
            ? observedAtMs
            : frame.sample.observedAtMs + upperOffset,
          observedAtMs,
          now,
          frame.streamId,
          frame.sequence,
        ],
      };
    });
    const eventTimes: {
      runtimeAtMs: number;
      nanoRemainder: number;
      observedAtMs: number;
    }[] = [];
    const events = (receipt.ooms ?? []).flatMap((event) => {
      const nanos = event.nanoRemainder ?? -1;
      const projectedAt =
        event.sampleClockMs !== undefined &&
        receipt.sampleCenterOffsetMs !== undefined
          ? event.sampleClockMs + receipt.sampleCenterOffsetMs
          : Math.min(
              now,
              event.observedAtMs +
                (receipt.eventClockOffsetMs ?? runtimeOffset),
            );
      const latestAt =
        upperOffset === undefined || event.sampleClockMs === undefined
          ? projectedAt
          : event.sampleClockMs + upperOffset;
      // Stronger clock evidence can rule out the same native event on a replay.
      // Record that decision for this session before a wider exchange can revive it.
      if (
        upperOffset !== undefined &&
        event.sampleClockMs !== undefined &&
        latestAt < row.openedAtMs
      ) {
        return [
          {
            kind: "run" as const,
            sql: `DELETE FROM lease_profile_events AS e
              WHERE e.lease_id=? AND e.session_id=? AND e.runtime_at_ms=? AND e.nano_remainder=?
              AND EXISTS(SELECT 1 FROM lease_profiles p
                WHERE p.lease_id=e.lease_id AND p.session_id=e.session_id
                  AND p.generation=? AND p.state<>'off' AND ?<p.opened_at_ms)`,
            params: [
              row.leaseId,
              row.sessionId,
              event.observedAtMs,
              nanos,
              row.generation,
              latestAt,
            ],
          },
          {
            kind: "run" as const,
            sql: `INSERT INTO lease_profile_retired_events(lease_id,session_id,runtime_at_ms,nano_remainder)
              SELECT p.lease_id,p.session_id,?,? FROM lease_profiles p
              WHERE ${current} AND p.state<>'off' AND ?<p.opened_at_ms
              ON CONFLICT DO NOTHING`,
            params: [event.observedAtMs, nanos, ...identity, latestAt],
          },
        ];
      }
      const at =
        upperOffset === undefined
          ? projectedAt
          : Math.max(row.openedAtMs, projectedAt);
      eventTimes.push({
        runtimeAtMs: event.observedAtMs,
        nanoRemainder: nanos,
        observedAtMs: at,
      });
      return [
        {
          kind: "run" as const,
          sql: `INSERT INTO lease_profile_events(lease_id,session_id,runtime_at_ms,observed_at_ms,exit_code,nano_remainder)
        SELECT p.lease_id,p.session_id,?,?,?,? FROM lease_profiles p WHERE ${current}
        AND ?>=p.opened_at_ms AND ?>=(${retainedAfter})
        AND p.state<>'off' AND EXISTS (
          SELECT 1 FROM tickets t ${lease} WHERE t.id=p.ticket_id
            AND l.id=p.lease_id AND a.generation=p.generation
            AND CASE WHEN (${eventCutoff}) IS NOT NULL THEN ?<= (${eventCutoff})
              ELSE (${canRecord} OR (p.enabled=1 AND ?='off' AND t.phase='ready' AND l.state='active'))
            END)
        AND NOT EXISTS(SELECT 1 FROM lease_profile_retired_events r
          WHERE r.lease_id=p.lease_id AND r.runtime_at_ms=?
            AND (r.nano_remainder=-1 OR ?=-1 OR r.nano_remainder=?))
        AND (?<>-1 OR NOT EXISTS(SELECT 1 FROM lease_profile_events e
          WHERE e.lease_id=p.lease_id AND e.runtime_at_ms=? AND e.nano_remainder>=0))
        ON CONFLICT(lease_id,runtime_at_ms,nano_remainder) DO UPDATE SET exit_code=excluded.exit_code
        WHERE lease_profile_events.exit_code IS NULL AND excluded.exit_code IS NOT NULL`,
          params: [
            event.observedAtMs,
            at,
            event.exitCode ?? null,
            nanos,
            ...identity,
            latestAt,
            at,
            now,
            latestAt,
            receipt.state,
            event.observedAtMs,
            nanos,
            nanos,
            nanos,
            event.observedAtMs,
          ],
        },
        // Replace the older millisecond-only placeholder only after a precise
        // observation in that millisecond has actually passed the write fence.
        ...(nanos === -1
          ? []
          : [
              {
                kind: "run" as const,
                sql: `DELETE FROM lease_profile_events AS coarse
            WHERE coarse.lease_id=? AND coarse.runtime_at_ms=? AND coarse.nano_remainder=-1
            AND EXISTS(SELECT 1 FROM lease_profile_events exact
              WHERE exact.lease_id=coarse.lease_id AND exact.runtime_at_ms=coarse.runtime_at_ms
                AND exact.nano_remainder=?)`,
                params: [row.leaseId, event.observedAtMs, nanos],
              },
            ]),
      ];
    });
    await this.storage.batchTransaction([
      ...writes,
      // Record the disposition of an expired OOM even when it never had a
      // history row to prune. A later retention increase must not restore it.
      ...(eventTimes.length
        ? [
            {
              kind: "run" as const,
              sql: `INSERT INTO lease_profile_retired_events(lease_id,session_id,runtime_at_ms,nano_remainder)
                SELECT p.lease_id,p.session_id,json_extract(event.value,'$.runtimeAtMs'),
                  json_extract(event.value,'$.nanoRemainder')
                FROM lease_profiles p CROSS JOIN json_each(?) event
                WHERE ${current} AND p.state<>'off'
                  AND json_extract(event.value,'$.observedAtMs') < (${retainedAfter})
                ON CONFLICT DO NOTHING`,
              params: [JSON.stringify(eventTimes), ...identity, now],
            },
          ]
        : []),
      ...events,
      ...(receipt.eventsReadThroughMs === undefined
        ? []
        : [
            {
              kind: "run" as const,
              sql: `UPDATE lease_profiles AS p SET events_read_through_ms=?
                WHERE ${current} AND p.state<>'off'
                AND (p.events_read_through_ms IS NULL OR p.events_read_through_ms<?)`,
              params: [
                receipt.eventsReadThroughMs,
                ...identity,
                receipt.eventsReadThroughMs,
              ],
            },
          ]),
      ...(first && last
        ? [
            {
              kind: "run" as const,
              sql: `WITH processed(sequence) AS (
                SELECT CASE WHEN ?=1 THEN ? ELSE MAX(
                  COALESCE((SELECT MAX(s.sequence) FROM lease_profile_samples s
                    WHERE s.lease_id=? AND s.stream_id=? AND s.sequence BETWEEN ? AND ?), -1),
                  COALESCE((SELECT MAX(? + supplied.key)
                    FROM lease_profiles p CROSS JOIN json_each(?) supplied
                    WHERE ${current} AND supplied.value < (${retainedAfter})), -1)
                ) END
              )
              UPDATE lease_profiles AS p SET cursor_stream=?,cursor_sequence=(SELECT sequence FROM processed),cursor_clock_offset_ms=?
              WHERE ${current} AND p.enabled=1 AND (SELECT sequence FROM processed)>=0
                AND (p.cursor_stream IS NOT ? OR p.cursor_sequence < (SELECT sequence FROM processed))
                AND EXISTS (
                  SELECT 1 FROM tickets t ${lease}
                  WHERE t.id=p.ticket_id AND l.id=p.lease_id AND p.generation=a.generation
                    AND ((${live}) OR (${stopAt}) IS NOT NULL)
                )`,
              params: [
                upperOffset === undefined ? 0 : 1,
                last.sequence,
                row.leaseId,
                last.streamId,
                first.sequence,
                last.sequence,
                first.sequence,
                JSON.stringify(normalizedTimes),
                ...identity,
                now,
                last.streamId,
                sampleOffset,
                ...identity,
                last.streamId,
              ],
            },
          ]
        : []),
      {
        kind: "run",
        sql: `UPDATE lease_profiles AS p SET
          last_sample_at_ms=(SELECT max(observed_at_ms) FROM lease_profile_samples s WHERE s.lease_id=p.lease_id),
          state=?,enabled=CASE WHEN ?='off' THEN 0 ELSE enabled END
          WHERE ${current} AND
            (?='off' OR (p.state<>'off' AND
              ((?='stopping' AND NOT ${liveWrite}) OR
                (${row.enabled ? liveWrite : "p.enabled=0"}))))`,
        params: [
          receipt.state,
          receipt.state,
          ...identity,
          receipt.state,
          receipt.state,
        ],
      },
      ...(exchangeFailed && receipt.state !== "off"
        ? [
            {
              kind: "run" as const,
              sql: `UPDATE lease_profiles AS p SET state='off',enabled=0
          WHERE ${current} AND EXISTS (
            SELECT 1 FROM tickets t ${lease}
            JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
              AND o.control_version=a.control_version AND o.kind='allocation.cleanup'
              AND o.state='succeeded' AND json_type(o.result_json,'$.verifiedAbsentAtMs')='integer'
            WHERE t.id=p.ticket_id AND l.id=p.lease_id AND p.generation=a.generation
              AND t.phase='released' AND l.state='revoked'
              AND a.observed_state='absent' AND a.cleanup_status='complete'
              AND json_extract(o.result_json,'$.verifiedAbsentAtMs')+?<=MAX(?,${sqliteCurrentTimeMs}))`,
              params: [...identity, leaseProfileReplayWindowMs, now],
            },
          ]
        : []),
      ...(receipt.state === "off"
        ? [
            {
              kind: "run" as const,
              sql: `UPDATE lease_profiles AS p SET session_id=?,
          opened_at_ms=MAX(?,${sqliteCurrentTimeMs}),disabled_at_ms=NULL,enabled=1,state='starting',
          cursor_stream=NULL,cursor_sequence=NULL,cursor_clock_offset_ms=NULL,
          events_read_through_ms=NULL,restart_pending=0
          WHERE ${current} AND p.state='off' AND p.restart_pending=1
            AND EXISTS(SELECT 1 FROM tickets t ${lease} WHERE t.id=p.ticket_id
              AND l.id=p.lease_id AND ${live} AND p.generation=a.generation)`,
              params: [randomUUID(), now, ...identity],
            },
          ]
        : []),
      {
        kind: "run" as const,
        sql: `UPDATE lease_profiles AS p SET restart_pending=0
          WHERE ${current} AND p.state='off' AND p.restart_pending=1`,
        params: [...identity],
      },
    ]);
  }

  public async prune(now: number): Promise<void> {
    // A tenant can reopen monitoring on the same lease and encounter the same
    // native events while the new collector looks back over its boot window.
    const canReplay =
      "(p.state<>'off' OR (l.state='active' AND t.phase='ready'))";
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: `DELETE FROM lease_profile_samples WHERE rowid IN (
          SELECT s.rowid FROM lease_profiles p
          CROSS JOIN lease_profile_samples s INDEXED BY lease_profile_samples_window
          WHERE s.lease_id=p.lease_id AND s.observed_at_ms < ? - p.retention_days * 86400000)`,
        params: [now],
      },
      {
        kind: "run",
        sql: `INSERT INTO lease_profile_retired_events(lease_id,session_id,runtime_at_ms,nano_remainder)
          SELECT e.lease_id,e.session_id,e.runtime_at_ms,e.nano_remainder FROM lease_profiles p ${matchedLease}
          CROSS JOIN lease_profile_events e INDEXED BY lease_profile_events_window
          WHERE e.lease_id=p.lease_id AND ${canReplay}
            AND e.observed_at_ms < ? - p.retention_days * 86400000
          ON CONFLICT DO NOTHING`,
        params: [now],
      },
      {
        kind: "run",
        sql: `DELETE FROM lease_profile_events WHERE rowid IN (
          SELECT e.rowid FROM lease_profiles p
          CROSS JOIN lease_profile_events e INDEXED BY lease_profile_events_window
          WHERE e.lease_id=p.lease_id AND e.observed_at_ms < ? - p.retention_days * 86400000)`,
        params: [now],
      },
      {
        kind: "run",
        sql: `DELETE FROM lease_profile_retired_events AS r WHERE NOT EXISTS(
          SELECT 1 FROM lease_profiles p ${matchedLease}
          WHERE p.lease_id=r.lease_id AND ${canReplay})`,
      },
      {
        kind: "run",
        sql: `UPDATE lease_profiles SET last_sample_at_ms=NULL
          WHERE last_sample_at_ms<?-retention_days*86400000`,
        params: [now],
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
      `SELECT e.observed_at_ms AS at,e.exit_code AS code
         FROM lease_profiles p JOIN lease_profile_events e ON p.lease_id=e.lease_id
         WHERE p.ticket_id=? AND e.observed_at_ms BETWEEN ? AND ?
           AND e.observed_at_ms>=${sqliteCurrentTimeMs} - p.retention_days * 86400000
         ORDER BY e.observed_at_ms,e.runtime_at_ms,e.nano_remainder`,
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

export { SQLiteSystemProfiles } from "./system-profiles.js";
export type {
  SystemProfileRevision,
  SystemProfileSchedule,
  SystemProfileStore,
  SystemProfileTarget,
} from "@hitchlet/maintenance";
