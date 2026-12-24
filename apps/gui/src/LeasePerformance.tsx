import { ProfileHeading } from "./ProfileHeading.js";
import * as React from "react";
import {
  ComputeClientError,
  type HitchletClient,
  type LeaseMonitoring,
  type LeaseMonitoringHistory,
  type LeaseMonitoringSettings,
  type ProfileFrame,
} from "@hitchlet/sdk";
import {
  ProfileTimeRangeTabs,
  type ProfileTimeRange,
} from "./ProfileTimeRange.js";
import "./lease-monitoring.css";

const emptyHistory: LeaseMonitoringHistory = { samples: [], events: [] };

function monitoringReadDenied(error: unknown): boolean {
  if (!(error instanceof ComputeClientError)) return false;
  const status = error.statusCode;
  return status === 401 || status === 403 || status === 404;
}

const states: Record<LeaseMonitoring["state"], string> = {
  off: "已关闭",
  starting: "正在启动",
  running: "采样中",
  disconnected: "暂时没有收到样本",
  stopping: "等待节点确认关闭",
};

type Sample = ProfileFrame["sample"];
type Value = (
  current: ProfileFrame,
  previous: ProfileFrame | undefined,
) => number | undefined;
type Series = { name: string; color: string; value: Value; unit?: string };
type Graph = { name: string; unit: string; series: Series[] };
const maximumSamplingIntervalSeconds = 60;

/** Distinguishes omitted overview points from a gap in the original stream. */
function continuous(
  previous: ProfileFrame | undefined,
  current: ProfileFrame,
  limitMs: number,
): boolean {
  if (!previous || previous.streamId !== current.streamId) return false;
  const sequenceSteps = current.sequence - previous.sequence;
  const elapsedMs = current.sample.observedAtMs - previous.sample.observedAtMs;
  return (
    sequenceSteps > 0 &&
    elapsedMs > 0 &&
    elapsedMs <= limitMs &&
    elapsedMs <= (sequenceSteps + 2) * maximumSamplingIntervalSeconds * 1_000
  );
}

function rate(field: keyof Sample, divisor: number): Value {
  return (current, previous) => {
    if (!previous || current.streamId !== previous.streamId) return undefined;
    const value = current.sample[field],
      prior = previous.sample[field];
    const seconds =
      ((current.monotonicAtMs ?? current.sample.observedAtMs) -
        (previous.monotonicAtMs ?? previous.sample.observedAtMs)) /
      1_000;
    if (
      value === undefined ||
      prior === undefined ||
      seconds <= 0 ||
      value < prior
    )
      return undefined;
    return (value - prior) / seconds / divisor;
  };
}

function megabytes(field: keyof Sample): Value {
  return ({ sample }) =>
    sample[field] === undefined ? undefined : sample[field] / 1_048_576;
}

const graphs: Graph[] = [
  {
    name: "CPU",
    unit: "核",
    series: [
      {
        name: "用量",
        color: "#3b82f6",
        value: rate("cpuUsageMicros", 1_000_000),
      },
    ],
  },
  {
    name: "内存",
    unit: "MiB",
    series: [
      { name: "用量", color: "#3b82f6", value: megabytes("memoryBytes") },
      { name: "上限", color: "#e17051", value: megabytes("memoryLimitBytes") },
    ],
  },
  {
    name: "磁盘读写",
    unit: "MiB/s",
    series: [
      { name: "读", color: "#3b82f6", value: rate("diskReadBytes", 1_048_576) },
      {
        name: "写",
        color: "#2a9d75",
        value: rate("diskWriteBytes", 1_048_576),
      },
    ],
  },
  {
    name: "网络收发",
    unit: "MiB/s",
    series: [
      {
        name: "接收",
        color: "#3b82f6",
        value: rate("networkRxBytes", 1_048_576),
      },
      {
        name: "发送",
        color: "#2a9d75",
        value: rate("networkTxBytes", 1_048_576),
      },
    ],
  },
  {
    name: "GPU 利用率",
    unit: "%",
    series: [
      {
        name: "利用率",
        color: "#3b82f6",
        value: ({ sample }) => sample.gpuUtilizationPercent,
      },
    ],
  },
  {
    name: "GPU 显存",
    unit: "MiB",
    series: [
      { name: "显存", color: "#3b82f6", value: megabytes("gpuMemoryBytes") },
    ],
  },
];

/** Combines rates with the same units, leaving absent data out of the chart. */
function combinedRate(...rates: Value[]): Value {
  return (current, previous) => {
    const values = rates.flatMap((value) => {
      const reading = value(current, previous);
      return reading === undefined ? [] : [reading];
    });
    return values.length
      ? values.reduce((sum, value) => sum + value, 0)
      : undefined;
  };
}

const overviewSeries = {
  cpu: {
    name: "CPU",
    unit: "核",
    color: "#3b82f6",
    value: rate("cpuUsageMicros", 1_000_000),
  },
  memory: {
    name: "内存",
    unit: "MiB",
    color: "#a855f7",
    value: megabytes("memoryBytes"),
  },
  disk: {
    name: "磁盘",
    unit: "MiB/s",
    color: "#e58b32",
    value: combinedRate(
      rate("diskReadBytes", 1_048_576),
      rate("diskWriteBytes", 1_048_576),
    ),
  },
  network: {
    name: "网络",
    unit: "MiB/s",
    color: "#2aa785",
    value: combinedRate(
      rate("networkRxBytes", 1_048_576),
      rate("networkTxBytes", 1_048_576),
    ),
  },
  gpu: {
    name: "GPU",
    unit: "%",
    color: "#ca557d",
    value: ({ sample }) => sample.gpuUtilizationPercent,
  },
} satisfies Record<string, Series>;

const containerOverview: Graph = {
  name: "容器负载趋势",
  unit: "窗口峰值比例",
  series: Object.values(overviewSeries),
};

const nativeOverview: Record<"host" | "engine", Graph> = {
  host: {
    name: "整机负载趋势",
    unit: "窗口峰值比例",
    series: [
      overviewSeries.cpu,
      overviewSeries.memory,
      overviewSeries.disk,
      overviewSeries.network,
    ],
  },
  engine: {
    name: "dockerd 进程负载趋势",
    unit: "窗口峰值比例",
    series: [
      overviewSeries.cpu,
      { ...overviewSeries.memory, name: "内存 RSS" },
      overviewSeries.disk,
    ],
  },
};

function ProfileChart({
  graph,
  history,
  now,
  windowMs,
  interval,
  cpuLimitMillis,
  normalized = false,
}: {
  graph: Graph;
  history: LeaseMonitoringHistory;
  now: number;
  windowMs: number;
  interval: number;
  cpuLimitMillis: number | null;
  normalized?: boolean;
}) {
  const canvas = React.useRef<HTMLCanvasElement>(null);
  const gapLimit = Math.max(interval * 3_000, windowMs / 450);
  const rows = React.useMemo(
    () =>
      graph.series.map(({ value }) =>
        history.samples.map((frame, index) => {
          const previous = history.samples[index - 1];
          return value(
            frame,
            continuous(previous, frame, gapLimit) ? previous : undefined,
          );
        }),
      ),
    [graph, history.samples, gapLimit],
  );
  const cpuLimit =
    graph.name === "CPU" && cpuLimitMillis !== null
      ? cpuLimitMillis / 1000
      : null;
  const available = rows.some((row) =>
    row.some((value) => value !== undefined),
  );
  React.useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const draw = () => {
      const context = element.getContext("2d");
      if (!context) return;
      const width = element.clientWidth || 280;
      const height = element.clientHeight || 232;
      const scale = window.devicePixelRatio || 1;
      element.width = width * scale;
      element.height = height * scale;
      context.scale(scale, scale);
      const maximum = Math.max(
        graph.unit === "%" ? 100 : 0.01,
        cpuLimit ?? 0,
        ...rows.flat().filter((value): value is number => value !== undefined),
      );
      const x = (at: number) =>
        2 + ((width - 4) * (at - (now - windowMs))) / windowMs;
      const bottom = height - 6;
      const y = (value: number, peak: number): number =>
        bottom - (bottom - 12) * Math.min(1, value / peak);
      context.strokeStyle = "#a0aab650";
      for (let line = 0; line < 4; line++) {
        const lineY = 8 + ((bottom - 8) * line) / 3;
        context.beginPath();
        context.moveTo(0, lineY);
        context.lineTo(width, lineY);
        context.stroke();
      }
      if (cpuLimit !== null) {
        const limitY = y(cpuLimit, maximum);
        context.beginPath();
        context.strokeStyle = "#e17051";
        context.setLineDash([4, 3]);
        context.moveTo(2, limitY);
        context.lineTo(width - 2, limitY);
        context.stroke();
        context.setLineDash([]);
      }
      rows.forEach((row, index) => {
        const seriesMaximum = normalized
          ? Math.max(
              0.000001,
              ...row.filter((value): value is number => value !== undefined),
            )
          : maximum;
        const series = graph.series[index];
        if (!series) return;
        let previous: ProfileFrame | undefined;
        context.beginPath();
        context.strokeStyle = series.color;
        context.fillStyle = series.color;
        context.lineWidth = 1.8;
        row.forEach((value, i) => {
          const frame = history.samples[i];
          if (!frame || value === undefined) {
            previous = undefined;
            return;
          }
          const at = x(frame.sample.observedAtMs);
          const pointY = y(value, seriesMaximum);
          if (!continuous(previous, frame, gapLimit)) {
            context.moveTo(at, pointY);
            context.fillRect(at - 1, pointY - 1, 2, 2);
          } else context.lineTo(at, pointY);
          previous = frame;
        });
        context.stroke();
      });
      context.strokeStyle = "#e17051";
      context.setLineDash([4, 3]);
      for (const event of history.events) {
        const at = x(event.observedAtMs);
        context.beginPath();
        context.moveTo(at, 2);
        context.lineTo(at, height - 4);
        context.stroke();
      }
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    return () => observer.disconnect();
  }, [
    available,
    graph,
    history,
    now,
    windowMs,
    gapLimit,
    rows,
    cpuLimit,
    normalized,
  ]);
  return (
    <figure className="lease-profile-chart">
      <figcaption>
        <strong>{graph.name}</strong>
        <span>
          {graph.unit}
          {cpuLimit === null ? "" : " · 上限 " + cpuLimit.toLocaleString()}
        </span>
      </figcaption>
      {available ? (
        normalized ? (
          <div className="profile-overview-plot">
            <div className="profile-overview-axis" aria-hidden="true">
              <span>100%</span>
              <span>0%</span>
            </div>
            <canvas
              ref={canvas}
              aria-label={graph.name + "历史曲线"}
              role="img"
            />
          </div>
        ) : (
          <canvas
            ref={canvas}
            aria-label={graph.name + "历史曲线"}
            role="img"
          />
        )
      ) : (
        <p className="muted">
          {graph.name.startsWith("GPU")
            ? "当前环境没有可归属的 GPU 数据"
            : "该时间窗暂无样本"}
        </p>
      )}
      {available && (
        <div className="lease-profile-legend">
          {graph.series.map(({ name, color, unit }, index) => {
            const latest = rows[index]?.findLast(
              (value) => value !== undefined,
            );
            if (normalized && latest === undefined) return null;
            return (
              <span key={name}>
                <i style={{ backgroundColor: color }} />
                {name}{" "}
                {latest === undefined
                  ? "—"
                  : latest.toLocaleString(undefined, {
                      maximumFractionDigits: normalized ? 3 : 2,
                    })}
                {unit ? " " + unit : ""}
              </span>
            );
          })}
        </div>
      )}
    </figure>
  );
}

/** Renders scoped native counters as an overview or as individual metrics. */
export function NativePerformanceCharts({
  history,
  until,
  windowMs,
  interval,
  scope,
  overview,
}: {
  readonly history: LeaseMonitoringHistory;
  readonly until: number;
  readonly windowMs: number;
  readonly interval: number;
  readonly scope: "host" | "engine";
  readonly overview: boolean;
}) {
  if (overview) {
    return (
      <ProfileChart
        graph={nativeOverview[scope]}
        history={history}
        now={until}
        windowMs={windowMs}
        interval={interval}
        cpuLimitMillis={null}
        normalized
      />
    );
  }
  return (
    <div className="lease-profile-grid">
      {graphs.slice(0, scope === "host" ? 4 : 3).map((graph) => (
        <ProfileChart
          key={graph.name}
          graph={graph}
          history={history}
          now={until}
          windowMs={windowMs}
          interval={interval}
          cpuLimitMillis={null}
        />
      ))}
    </div>
  );
}

/** Shows the original allocation's readings and its owner's profile settings. */
export function LeasePerformance({
  client,
  ticketId,
  readOnly = false,
  display = "details",
  timeRange,
  inResourceInspector = false,
}: {
  client: HitchletClient;
  ticketId: string;
  readOnly?: boolean;
  display?: "overview" | "details";
  timeRange?: ProfileTimeRange;
  inResourceInspector?: boolean;
}) {
  const [monitoring, setMonitoring] = React.useState<{
    client: HitchletClient;
    ticketId: string;
    value: LeaseMonitoring;
  }>();
  const state =
    monitoring?.client === client && monitoring.ticketId === ticketId
      ? monitoring.value
      : undefined;
  const showCharts = state?.enabled === true;
  const [historySnapshot, setHistory] = React.useState<{
    client: HitchletClient;
    ticketId: string;
    windowMs: number;
    until: number;
    data: LeaseMonitoringHistory;
  }>();
  const [interval, setIntervalSeconds] = React.useState(5);
  const [retention, setRetentionDays] = React.useState(7);
  const [ownWindowMs, setOwnWindowMs] = React.useState(300_000);
  const windowMs = timeRange?.value ?? ownWindowMs;
  const setWindowMs = timeRange?.onChange ?? setOwnWindowMs;
  const selectedHistory =
    historySnapshot?.client === client &&
    historySnapshot.ticketId === ticketId &&
    historySnapshot.windowMs === windowMs
      ? historySnapshot
      : undefined;
  const history = selectedHistory?.data ?? emptyHistory;
  const now = selectedHistory?.until ?? Date.now();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const loaded = React.useRef(false);
  const preferenceWrite = React.useRef({ revision: 0, saving: false });

  const [statusError, setStatusError] = React.useState("");
  const [historyError, setHistoryError] = React.useState("");

  React.useEffect(() => {
    setMonitoring((previous) =>
      previous && (previous.client !== client || previous.ticketId !== ticketId)
        ? undefined
        : previous,
    );
    setHistory(undefined);
    setStatusError("");
    setHistoryError("");
    setError("");
    setBusy(false);
    loaded.current = false;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const { revision, saving } = preferenceWrite.current;
      try {
        const next = await client.leaseMonitoring.read(ticketId);
        if (!active || saving || preferenceWrite.current.revision !== revision)
          return;
        setMonitoring({ client, ticketId, value: next });
        setStatusError("");
        if (!loaded.current) {
          setIntervalSeconds(next.intervalSeconds);
          setRetentionDays(next.retentionDays);
          loaded.current = true;
        }
      } catch (reason) {
        if (
          active &&
          !saving &&
          preferenceWrite.current.revision === revision
        ) {
          if (monitoringReadDenied(reason)) {
            setMonitoring(undefined);
            setHistory(undefined);
            loaded.current = false;
          }
          setStatusError(
            reason instanceof ComputeClientError && reason.statusCode === 404
              ? ""
              : "暂时无法读取监控状态",
          );
        }
      } finally {
        if (active) timer = setTimeout(refresh, 3_000);
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
      preferenceWrite.current = {
        revision: preferenceWrite.current.revision + 1,
        saving: false,
      };
    };
  }, [client, ticketId]);

  React.useEffect(() => {
    if (!showCharts) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const until = Date.now();
      try {
        const series = await client.leaseMonitoring.history(
          ticketId,
          until - windowMs,
          until,
        );
        if (!active) return;
        setHistory({ client, ticketId, windowMs, until, data: series });
        setHistoryError("");
      } catch (reason) {
        if (active) {
          if (monitoringReadDenied(reason)) setHistory(undefined);
          setHistoryError(
            reason instanceof ComputeClientError && reason.statusCode === 404
              ? ""
              : "暂时无法读取性能曲线",
          );
        }
      } finally {
        if (active) timer = setTimeout(refresh, 3_000);
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, ticketId, windowMs, showCharts]);

  async function configure(enabled: boolean) {
    if (!state) return;
    const revision = preferenceWrite.current.revision + 1;
    preferenceWrite.current = { revision, saving: true };
    setBusy(true);
    setError("");
    const settings: LeaseMonitoringSettings = {
      enabled,
      intervalSeconds: enabled ? interval : state.intervalSeconds,
      retentionDays: enabled ? retention : state.retentionDays,
    };
    try {
      const next = await client.leaseMonitoring.configure(ticketId, settings);
      if (preferenceWrite.current.revision === revision)
        setMonitoring({ client, ticketId, value: next });
    } catch {
      if (preferenceWrite.current.revision === revision)
        setError("无法保存监控设置");
    } finally {
      if (preferenceWrite.current.revision === revision) {
        preferenceWrite.current.saving = false;
        setBusy(false);
      }
    }
  }

  if (!state)
    return statusError ? (
      <p className="error-inline" role="alert">
        {statusError}
      </p>
    ) : null;
  const preferenceError = error || statusError;
  return (
    <section className="workbench-section" aria-label="租约性能">
      <ProfileHeading
        title={display === "overview" ? "Profile 总览" : "工作负载性能"}
        status={states[state.state]}
        toggle={
          inResourceInspector && !readOnly && (state.available || state.enabled)
            ? {
                enabled: state.enabled,
                busy,
                onChange: () => void configure(!state.enabled),
              }
            : undefined
        }
      />
      {!inResourceInspector && !state.available && !readOnly && showCharts && (
        <p className="muted">当前租约无法开启性能采样。</p>
      )}
      {!inResourceInspector &&
        display === "details" &&
        !readOnly &&
        (state.available || state.enabled) && (
          <form
            className="lease-profile-controls"
            onSubmit={(event) => {
              event.preventDefault();
              void configure(true);
            }}
          >
            <label>
              采样间隔（秒）
              <input
                type="number"
                min={1}
                max={maximumSamplingIntervalSeconds}
                required
                value={Number.isNaN(interval) ? "" : interval}
                disabled={!state.available}
                onChange={(event) =>
                  setIntervalSeconds(event.currentTarget.valueAsNumber)
                }
              />
            </label>
            <label>
              保留天数
              <input
                type="number"
                min={1}
                max={30}
                required
                value={Number.isNaN(retention) ? "" : retention}
                disabled={!state.available}
                onChange={(event) =>
                  setRetentionDays(event.currentTarget.valueAsNumber)
                }
              />
            </label>
            <button type="submit" disabled={busy || !state.available}>
              {state.enabled ? "保存监控设置" : "开启监控"}
            </button>
            {state.enabled && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void configure(false)}
              >
                关闭监控
              </button>
            )}
            {!state.enabled && (
              <span className="muted">
                开启后，你和有管理权限的管理员可以查看该租约的性能数据。
              </span>
            )}
          </form>
        )}
      {preferenceError && (
        <p className="error-inline" role="alert">
          {preferenceError}
        </p>
      )}
      {showCharts && (
        <>
          {historyError && (
            <p className="error-inline" role="alert">
              {historyError}
            </p>
          )}
          <div className="lease-profile-controls">
            <ProfileTimeRangeTabs
              value={windowMs}
              onChange={setWindowMs}
              allowThirtyDays
            />
            {state.latestAtMs !== null && (
              <span className="muted">
                最近采样 {new Date(state.latestAtMs).toLocaleTimeString()}
              </span>
            )}
          </div>
          {history.events.map((event, index) => (
            <p key={`${event.observedAtMs}/${index}`} className="error-inline">
              {new Date(event.observedAtMs).toLocaleString()} ·
              内存达到容器上限（OOM）
              {event.exitCode === undefined
                ? ""
                : " · 退出码 " + event.exitCode}
            </p>
          ))}
          {display === "overview" ? (
            <ProfileChart
              graph={containerOverview}
              history={history}
              now={now}
              windowMs={windowMs}
              interval={state.intervalSeconds}
              cpuLimitMillis={null}
              normalized
            />
          ) : (
            <div className="lease-profile-grid">
              {graphs.map((graph) => (
                <ProfileChart
                  key={graph.name}
                  graph={graph}
                  history={history}
                  now={now}
                  windowMs={windowMs}
                  interval={state.intervalSeconds}
                  cpuLimitMillis={state.cpuLimitMillis}
                />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
