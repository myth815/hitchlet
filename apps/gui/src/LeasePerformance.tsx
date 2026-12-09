import * as React from "react";
import {
  ComputeClientError,
  type HitchletClient,
  type LeaseMonitoring,
  type LeaseMonitoringHistory,
  type LeaseMonitoringSettings,
  type ProfileFrame,
} from "@hitchlet/sdk";
import "./lease-monitoring.css";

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
type Series = { name: string; color: string; value: Value };
type Graph = { name: string; unit: string; series: Series[] };

function rate(field: keyof Sample, divisor: number): Value {
  return (current, previous) => {
    if (!previous || current.streamId !== previous.streamId) return undefined;
    const value = current.sample[field],
      prior = previous.sample[field];
    const seconds =
      (current.sample.observedAtMs - previous.sample.observedAtMs) / 1_000;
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

function ProfileChart({
  graph,
  history,
  now,
  windowMs,
  interval,
  cpuLimitMillis,
}: {
  graph: Graph;
  history: LeaseMonitoringHistory;
  now: number;
  windowMs: number;
  interval: number;
  cpuLimitMillis: number | null;
}) {
  const canvas = React.useRef<HTMLCanvasElement>(null);
  const rows = React.useMemo(
    () =>
      graph.series.map(({ value }) =>
        history.samples.map((frame, index) => {
          const previous = history.samples[index - 1];
          const limit = Math.max(interval * 3_000, windowMs / 450);
          return value(
            frame,
            previous &&
              frame.sample.observedAtMs - previous.sample.observedAtMs <= limit
              ? previous
              : undefined,
          );
        }),
      ),
    [graph, history.samples, interval, windowMs],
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
      const height = 116;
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
      context.strokeStyle = "#a0aab650";
      for (let line = 0; line < 4; line++) {
        context.beginPath();
        context.moveTo(0, 8 + line * 34);
        context.lineTo(width, 8 + line * 34);
        context.stroke();
      }
      if (cpuLimit !== null) {
        const y = 110 - (98 * cpuLimit) / maximum;
        context.beginPath();
        context.strokeStyle = "#e17051";
        context.setLineDash([4, 3]);
        context.moveTo(2, y);
        context.lineTo(width - 2, y);
        context.stroke();
        context.setLineDash([]);
      }
      rows.forEach((row, index) => {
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
          const y = 110 - 98 * Math.min(1, value / maximum);
          if (
            !previous ||
            previous.streamId !== frame.streamId ||
            frame.sample.observedAtMs - previous.sample.observedAtMs >
              Math.max(interval * 3_000, windowMs / 450)
          ) {
            context.moveTo(at, y);
            context.fillRect(at - 1, y - 1, 2, 2);
          } else context.lineTo(at, y);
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
        context.lineTo(at, 112);
        context.stroke();
      }
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    return () => observer.disconnect();
  }, [available, graph, history, now, windowMs, interval, rows, cpuLimit]);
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
        <canvas ref={canvas} aria-label={graph.name + "历史曲线"} role="img" />
      ) : (
        <p className="muted">
          {graph.name.startsWith("GPU")
            ? "当前环境没有可归属的 GPU 数据"
            : "该时间窗暂无样本"}
        </p>
      )}
      {available && (
        <div className="lease-profile-legend">
          {graph.series.map(({ name, color }, index) => {
            const latest = rows[index]?.findLast(
              (value) => value !== undefined,
            );
            return (
              <span key={name}>
                <i style={{ backgroundColor: color }} />
                {name}{" "}
                {latest === undefined
                  ? "—"
                  : latest.toLocaleString(undefined, {
                      maximumFractionDigits: 2,
                    })}
              </span>
            );
          })}
        </div>
      )}
    </figure>
  );
}

/** Shows the original allocation's readings and its owner's profile settings. */
export function LeasePerformance({
  client,
  ticketId,
  readOnly = false,
}: {
  client: HitchletClient;
  ticketId: string;
  readOnly?: boolean;
}) {
  const [state, setState] = React.useState<LeaseMonitoring>();
  const [history, setHistory] = React.useState<LeaseMonitoringHistory>({
    samples: [],
    events: [],
  });
  const [interval, setIntervalSeconds] = React.useState(5);
  const [retention, setRetentionDays] = React.useState(7);
  const [windowMs, setWindowMs] = React.useState(300_000);
  const [now, setNow] = React.useState(Date.now);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const loaded = React.useRef(false);

  React.useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const next = await client.leaseMonitoring.read(ticketId);
        const until = Date.now();
        const series = await client.leaseMonitoring.history(
          ticketId,
          until - windowMs,
          until,
        );
        if (!active) return;
        setState(next);
        setNow(until);
        setHistory(series);
        if (!loaded.current) {
          setIntervalSeconds(next.intervalSeconds);
          setRetentionDays(next.retentionDays);
          loaded.current = true;
        }
      } catch (reason) {
        if (
          active &&
          !(reason instanceof ComputeClientError && reason.statusCode === 404)
        )
          setError("暂时无法读取性能数据");
      } finally {
        if (active) timer = setTimeout(refresh, 3_000);
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, ticketId, windowMs]);

  async function configure(enabled: boolean) {
    setBusy(true);
    setError("");
    const settings: LeaseMonitoringSettings = {
      enabled,
      intervalSeconds: interval,
      retentionDays: retention,
    };
    try {
      setState(await client.leaseMonitoring.configure(ticketId, settings));
    } catch {
      setError("无法保存监控设置");
    } finally {
      setBusy(false);
    }
  }

  if (
    !state ||
    (!state.available &&
      state.latestAtMs === null &&
      history.events.length === 0)
  )
    return null;
  return (
    <section className="workbench-section" aria-label="租约性能">
      <div className="workbench-toolbar">
        <h3>性能</h3>
        <span role="status">{states[state.state]}</span>
      </div>
      {!readOnly && state.available && (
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
              max={60}
              required
              value={interval}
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
              value={retention}
              onChange={(event) =>
                setRetentionDays(event.currentTarget.valueAsNumber)
              }
            />
          </label>
          <button type="submit" disabled={busy}>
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
      {error && (
        <p className="error-inline" role="alert">
          {error}
        </p>
      )}
      <div className="lease-profile-controls">
        <label>
          时间范围{" "}
          <select
            value={windowMs}
            onChange={(event) => setWindowMs(Number(event.currentTarget.value))}
          >
            <option value={300_000}>近 5 分钟</option>
            <option value={3_600_000}>近 1 小时</option>
            <option value={86_400_000}>近 24 小时</option>
            <option value={604_800_000}>近 7 天</option>
            <option value={2_592_000_000}>近 30 天</option>
          </select>
        </label>
        {state.latestAtMs !== null && (
          <span className="muted">
            最近采样 {new Date(state.latestAtMs).toLocaleTimeString()}
          </span>
        )}
      </div>
      {history.events.map((event) => (
        <p key={event.observedAtMs} className="error-inline">
          {new Date(event.observedAtMs).toLocaleString()} ·
          内存达到容器上限（OOM）
          {event.exitCode === undefined ? "" : " · 退出码 " + event.exitCode}
        </p>
      ))}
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
    </section>
  );
}
