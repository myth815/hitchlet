import { ProfileHeading } from "./ProfileHeading.js";
import { PowerHistory } from "./PowerSettings.js";
import React from "react";
import { supportsSystemProfile } from "@hitchlet/sdk";
import type {
  ComputeClientError,
  HitchletClient,
  ListedSourceArtifact,
  SystemProfileScope,
  SystemProfileSettings,
} from "@hitchlet/sdk";
import { NativePerformanceCharts } from "./LeasePerformance.js";
import {
  ProfileTimeRangeTabs,
  type ProfileTimeRange,
} from "./ProfileTimeRange.js";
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

/** Presents the separately recorded native counters for a registered system or Docker daemon. */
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
  const target = React.useRef({ client, scope, id });
  target.current = { client, scope, id };
  const writeVersion = React.useRef(0);
  React.useEffect(() => {
    setShowSources(false);
    setSelected("");
    setIntervalSeconds(5);
    setBusy(false);
    setError("");
    return () => {
      writeVersion.current += 1;
    };
  }, [client, scope, id]);

  const loadStatus = React.useCallback(async () => {
    try {
      return await client.systemProfiles.status(scope, id);
    } catch (error) {
      return rethrowUnauthorized(error, onUnauthorized);
    }
  }, [client, scope, id, onUnauthorized]);
  const {
    data: status,
    acceptSnapshot,
    at,
    error: readError,
  } = useManagementRead(loadStatus);
  const showCharts = status?.enabled === true;
  const agentManaged = status?.agentManaged === true;
  const canChooseSource =
    !agentManaged &&
    status?.available &&
    !showSources &&
    (status.failure === "source_changed" ||
      (!status.enabled && (!overview || !!error)));
  const loadHistory = React.useCallback(async () => {
    if (!showCharts) return null;
    try {
      const until = Date.now();
      const history = await client.systemProfiles.history(
        scope,
        id,
        until - windowMs,
        until,
      );
      return { history, until };
    } catch (error) {
      return rethrowUnauthorized(error, onUnauthorized);
    }
  }, [client, scope, id, windowMs, showCharts, onUnauthorized]);
  const history = useManagementRead(loadHistory);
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

  async function save(settings: SystemProfileSettings): Promise<void> {
    if (busy || !canWrite) return;
    const version = writeVersion.current;
    const current = () =>
      writeVersion.current === version &&
      target.current.client === client &&
      target.current.scope === scope &&
      target.current.id === id;
    setBusy(true);
    setError("");
    try {
      const next = await client.systemProfiles.configure(scope, id, settings);
      if (current()) {
        acceptSnapshot(next);
        setShowSources(false);
      }
    } catch {
      if (current()) setError("无法保存 Profile 设置。");
    } finally {
      if (current()) setBusy(false);
    }
  }

  function selectSource(): void {
    setSelected("");
    setIntervalSeconds(status?.intervalSeconds ?? 5);
    setShowSources(true);
  }

  function toggle(): void {
    if (!status) return;
    if (status.enabled) {
      void save({ enabled: false });
    } else if (agentManaged) {
      void save({ enabled: true, intervalSeconds: status.intervalSeconds });
    } else if (status.release) {
      void save({
        enabled: true,
        intervalSeconds: status.intervalSeconds,
        source: {
          repository: status.release.repository,
          manifestDigest: status.release.manifestDigest,
        },
      });
    } else {
      selectSource();
    }
  }

  return (
    <section
      className="workbench-section"
      aria-label={
        scope === "host"
          ? overview
            ? "整机 Profile 总览"
            : "整机 Profile"
          : overview
            ? "dockerd 进程 Profile 总览"
            : "dockerd 进程 Profile"
      }
    >
      <ProfileHeading
        title={
          overview
            ? "Profile 总览"
            : scope === "host"
              ? "整机性能"
              : "dockerd 进程性能"
        }
        status={
          status
            ? showCharts
              ? status.latestAtMs === null
                ? "等待采样"
                : "已启用"
              : "已关闭"
            : undefined
        }
        toggle={
          status && canWrite && (status.available || status.enabled)
            ? { enabled: status.enabled, busy, onChange: toggle }
            : undefined
        }
      />
      {showCharts && scope === "engine" ? (
        <p className="muted">
          监听此 Engine 套接字的 dockerd 进程。内存为 RSS，读写为进程 I/O。
        </p>
      ) : null}
      {showCharts &&
      scope === "engine" &&
      status?.processId !== null &&
      status?.processId !== undefined ? (
        <p className="muted">最近采样 PID {status.processId}</p>
      ) : null}
      {!overview && showCharts && status?.release ? (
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
      {showCharts && status?.failure ? (
        <p className="error-inline" role="alert">
          {status.failure === "source_changed"
            ? "制品源已切换，请重新选择采集工具。"
            : status.failure === "unsupported_runtime"
              ? "当前 Runtime 无法在本地证实该 Docker 进程。请使用运行 dockerd 的 Linux 环境中的 Runtime。"
              : "Runtime 暂时无法回传采样。"}
        </p>
      ) : null}
      {showCharts ? (
        <ProfileTimeRangeTabs value={windowMs} onChange={setWindowMs} />
      ) : null}
      {canWrite && canChooseSource ? (
        <div className="lease-profile-controls">
          <button type="button" disabled={busy} onClick={selectSource}>
            选择采集工具
          </button>
        </div>
      ) : null}
      {canWrite && showSources ? (
        <form
          className="lease-profile-controls"
          onSubmit={(e) => {
            e.preventDefault();
            if (!choice) return;
            void save({
              enabled: true,
              intervalSeconds: interval,
              source: {
                repository: choice.repository,
                manifestDigest: choice.digest,
              },
            });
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
      {showCharts && status && history.data ? (
        <NativePerformanceCharts
          history={history.data.history}
          until={history.data.until}
          windowMs={windowMs}
          interval={status.intervalSeconds}
          scope={scope}
          overview={overview}
        />
      ) : null}
      {(showCharts || !overview) && scope === "host" ? (
        <PowerHistory
          client={client}
          id={id}
          windowMs={windowMs}
          {...(!showCharts ? { timeRange } : {})}
        />
      ) : null}
      {showCharts && history.error ? (
        <Observation at={history.at} error={history.error} />
      ) : null}
      {(!status && !readError) ||
      (showCharts && !history.data && !history.error) ? (
        <p role="status">正在读取性能记录…</p>
      ) : null}
    </section>
  );
}
