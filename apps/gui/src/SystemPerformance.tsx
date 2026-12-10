import React from "react";
import { supportsSystemProfile } from "@hitchlet/sdk";
import type {
  ComputeClientError,
  HitchletClient,
  ListedSourceArtifact,
  SystemProfileScope,
} from "@hitchlet/sdk";
import {
  NativePerformanceCharts,
  type ProfileTimeRange,
} from "./LeasePerformance.js";
import {
  Observation,
  rethrowUnauthorized,
  useManagementRead,
} from "./ManagementUI.js";

function profilePack(
  artifact: ListedSourceArtifact,
  architecture: "arm64" | "amd64" | undefined,
): boolean {
  return (
    artifact.kind === "tool-pack" &&
    supportsSystemProfile(artifact.metadata) &&
    (architecture === undefined ||
      artifact.metadata?.platforms?.some(
        (platform) =>
          platform.os === "linux" && platform.architecture === architecture,
      ) === true)
  );
}

/** Presents the separately recorded native counters for a registered Linux system or Docker daemon. */
export function SystemPerformance({
  client,
  scope,
  id,
  architecture,
  canWrite,
  overview = false,
  timeRange,
  onUnauthorized,
}: {
  readonly client: HitchletClient;
  readonly scope: SystemProfileScope;
  readonly id: string;
  readonly architecture: "arm64" | "amd64" | undefined;
  readonly canWrite: boolean;
  readonly overview?: boolean;
  readonly timeRange: ProfileTimeRange;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}) {
  const { value: windowMs, onChange: setWindowMs } = timeRange;
  const [showSources, setShowSources] = React.useState(false);
  const [selected, setSelected] = React.useState("");
  const [interval, setIntervalSeconds] = React.useState(5);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");

  const load = React.useCallback(async () => {
    try {
      const until = Date.now();
      const [status, history] = await Promise.all([
        client.systemProfiles.status(scope, id),
        client.systemProfiles.history(scope, id, until - windowMs, until),
      ]);
      return { status, history, until };
    } catch (error) {
      return rethrowUnauthorized(error, onUnauthorized);
    }
  }, [client, scope, id, windowMs, onUnauthorized]);
  const { data, refresh, at, error: readError } = useManagementRead(load);
  const loadSources = React.useCallback(async () => {
    if (!showSources) return [];
    try {
      const catalogue = await client.artifactSources.listForDisplay();
      return catalogue.artifacts
        .filter((entry) => profilePack(entry, architecture))
        .sort((a, b) =>
          b.reference.localeCompare(a.reference, undefined, { numeric: true }),
        );
    } catch (error) {
      return rethrowUnauthorized(error, onUnauthorized);
    }
  }, [client, architecture, showSources, onUnauthorized]);
  const sources = useManagementRead(loadSources);
  const choice = sources.data?.find((artifact) => artifact.digest === selected);
  const status = data?.status;

  async function save(enabled: boolean): Promise<void> {
    if (enabled && !choice) return;
    setBusy(true);
    setError("");
    try {
      await client.systemProfiles.configure(
        scope,
        id,
        enabled && choice
          ? {
              enabled: true,
              intervalSeconds: interval,
              source: {
                repository: choice.repository,
                manifestDigest: choice.digest,
              },
            }
          : { enabled: false },
      );
      setShowSources(false);
      await refresh();
    } catch {
      setError("无法保存 Profile 设置。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="workbench-section"
      aria-label={
        scope === "host"
          ? overview
            ? "Linux 整机 Profile 总览"
            : "Linux 整机 Profile"
          : overview
            ? "dockerd 进程 Profile 总览"
            : "dockerd 进程 Profile"
      }
    >
      <div className="workbench-toolbar">
        <h3>
          {overview
            ? "Profile 总览"
            : scope === "host"
              ? "整机性能"
              : "dockerd 进程性能"}
        </h3>
        {status ? (
          <span>
            {status.enabled
              ? status.latestAtMs === null
                ? "等待采样"
                : "已启用"
              : "已关闭"}
          </span>
        ) : null}
      </div>
      <p className={overview ? "muted profile-overview-note" : "muted"}>
        {scope === "host"
          ? "Linux 整机的 CPU、内存、块设备和网卡。"
          : "监听此 Engine 套接字的 dockerd 进程。内存为 RSS，读写为进程 I/O。"}
        {overview ? "各指标按所选时间窗峰值归一化。" : null}
      </p>
      {scope === "engine" &&
      status?.processId !== null &&
      status?.processId !== undefined ? (
        <p className="muted">最近采样 PID {status.processId}</p>
      ) : null}
      {!overview && status?.release ? (
        <dl className="workbench-facts">
          <div>
            <dt>采集工具</dt>
            <dd>{status.release.repository}</dd>
          </div>
          <div>
            <dt>Registry</dt>
            <dd>{status.release.origin}</dd>
          </div>
          <div>
            <dt>采样间隔</dt>
            <dd>{status.intervalSeconds} 秒</dd>
          </div>
        </dl>
      ) : null}
      {readError ? <Observation at={at} error={readError} /> : null}
      {error ? (
        <p className="error-inline" role="alert">
          {error}
        </p>
      ) : null}
      {status?.failure ? (
        <p className="error-inline" role="alert">
          {status.failure === "source_changed"
            ? "制品源已切换，请重新选择采集工具。"
            : status.failure === "unsupported_runtime"
              ? "当前 Runtime 无法在本地证实该 Docker 进程。请使用运行 dockerd 的 Linux 环境中的 Runtime。"
              : "Runtime 暂时无法回传采样。"}
        </p>
      ) : null}
      {status && !status.available ? (
        <p className="muted">当前资源暂无可用于采样的 Runtime。</p>
      ) : null}
      <div className="lease-profile-controls">
        <label>
          时间范围
          <select
            value={windowMs}
            onChange={(e) => setWindowMs(Number(e.currentTarget.value))}
          >
            <option value={300_000}>近 5 分钟</option>
            <option value={3_600_000}>近 1 小时</option>
            <option value={86_400_000}>近 24 小时</option>
            <option value={604_800_000}>近 7 天</option>
          </select>
        </label>
        {!overview &&
        canWrite &&
        status?.available &&
        !showSources &&
        (!status.enabled || status.failure === "source_changed") ? (
          <button type="button" onClick={() => setShowSources(true)}>
            选择采集工具
          </button>
        ) : null}
        {!overview && canWrite && status?.enabled ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void save(false)}
          >
            关闭监控
          </button>
        ) : null}
      </div>
      {showSources ? (
        <form
          className="lease-profile-controls"
          onSubmit={(e) => {
            e.preventDefault();
            void save(true);
          }}
        >
          <label>
            Registry 发布项
            <select
              value={selected}
              onChange={(e) => setSelected(e.currentTarget.value)}
            >
              <option value="">选择 Profile 版本</option>
              {sources.data?.map((entry) => (
                <option
                  key={entry.repository + "@" + entry.reference}
                  value={entry.digest}
                >
                  {entry.repository}:{entry.reference}
                </option>
              ))}
            </select>
          </label>
          <label>
            采样间隔（秒）
            <input
              type="number"
              min={1}
              max={60}
              required
              value={Number.isNaN(interval) ? "" : interval}
              onChange={(e) =>
                setIntervalSeconds(e.currentTarget.valueAsNumber)
              }
            />
          </label>
          <button type="submit" disabled={busy || !choice}>
            开启监控
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setShowSources(false)}
          >
            取消
          </button>
          {sources.error ? (
            <p className="error-inline" role="alert">
              {sources.error}
            </p>
          ) : null}
        </form>
      ) : null}
      {data ? (
        <NativePerformanceCharts
          history={data.history}
          until={data.until}
          windowMs={windowMs}
          interval={data.status.intervalSeconds}
          scope={scope}
          overview={overview}
        />
      ) : !readError ? (
        <p role="status">正在读取性能记录…</p>
      ) : null}
    </section>
  );
}
