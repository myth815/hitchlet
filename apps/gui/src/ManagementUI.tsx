import React from "react";
import {
  ComputeClientError,
  type HitchletClient,
  type AuthenticatedPrincipal,
  type PreparedManagementRevoke,
} from "@hitchlet/sdk";

export type ManagementUI = {
  client: HitchletClient;
  principal: AuthenticatedPrincipal;
  disabled: boolean;
  action: (
    label: string,
    work: (key: string) => Promise<unknown>,
    recovery?: PreparedManagementRevoke,
  ) => Promise<boolean>;
};
export const managementError = (e: unknown, readOnly = false) => {
  const inputError =
    e instanceof ComputeClientError && e.code === "INVALID_REQUEST"
      ? e.cause
      : e;
  if (
    inputError &&
    typeof inputError === "object" &&
    "issues" in inputError &&
    Array.isArray(inputError.issues)
  ) {
    const names = new Set<string>();
    const fields: Record<string, string> = {
      cpuMillis: "CPU",
      memoryMiB: "内存",
      scratchMiB: "临时盘",
      requestedSeconds: "租期",
      authorizedSubpath: "存储相对路径",
      mountPath: "挂载目标",
      image: "镜像",
      networkProfileId: "网络配置",
      storage: "存储",
      resources: "资源",
      lease: "租期",
    };
    for (const issue of inputError.issues) {
      if (issue && typeof issue === "object" && Array.isArray(issue.path)) {
        const path = issue.path.filter(
          (part: unknown) => typeof part === "string",
        ) as string[];
        const field =
          path.length > 1
            ? (fields[path[path.length - 1]!] ?? fields[path[0]!])
            : fields[path[0]!];
        if (field) names.add(field);
      }
    }
    return `输入校验失败：请检查${[...names].join("、") || "输入字段"}。`;
  }
  if (!(e instanceof ComputeClientError))
    return "读取或输入校验失败，请检查字段并刷新。";
  if (e.code === "NETWORK_RESULT_UNKNOWN")
    return !readOnly && e.recovery.idempotencyKey
      ? "连接中断，原命令结果未确认。请检查原回执，不要重复提交。"
      : "暂时无法读取控制器，请检查连接后刷新。";
  const action = [401, 403].includes(e.statusCode ?? 0)
    ? "；检查当前登录与授权后重试。"
    : [409, 412].includes(e.statusCode ?? 0)
      ? "；重新读取最新版本后再确认修改。"
      : e.statusCode === 503
        ? "；查看控制器维护与恢复状态，恢复后重试。"
        : "";
  const cause =
    e.code === "PREPARED_MANAGEMENT_SAVE_FAILED" && e.cause instanceof Error
      ? `；${e.cause.message}`
      : "";
  return `${e.code} · ${e.message}${cause}${action}${e.requestId ? `；请求编号 ${e.requestId}` : ""}`;
};

/** Classifies write failures whose server-side outcome cannot be proven from the response. */
export function managementOutcomeUnknown(error: unknown): boolean {
  return (
    error instanceof ComputeClientError &&
    (error.code === "NETWORK_RESULT_UNKNOWN" ||
      error.code === "INVALID_RESPONSE" ||
      error.code === "WAIT_CANCELLED" ||
      error.code === "management_result_unknown" ||
      (error.statusCode ?? 0) >= 500)
  );
}

/** Recognizes a replay response that proves the original key is rejected or already known. */
export function managementReplayResolved(error: unknown): boolean {
  return (
    error instanceof ComputeClientError &&
    !managementOutcomeUnknown(error) &&
    error.code !== "PREPARED_MANAGEMENT_SAVE_FAILED" &&
    error.code !== "MANAGEMENT_INTENT_PENDING" &&
    ![401, 403].includes(error.statusCode ?? 0)
  );
}

/** Reports an expired management session before forwarding a read failure. */
export function rethrowUnauthorized(
  error: unknown,
  onUnauthorized: ((error: ComputeClientError) => void) | undefined,
): never {
  if (error instanceof ComputeClientError && error.statusCode === 401)
    onUnauthorized?.(error);
  throw error;
}

/**
 * Reads one management scope and retains its last observation on transient failures.
 * @param load - Stable loader for the current principal, selection and filters.
 * @param active - Pause hidden forms without losing their draft or last snapshot.
 * @returns The current observation, last failure and manual refresh.
 */
export function useManagementRead<T>(load: () => Promise<T>, active = true) {
  const [snapshot, setSnapshot] = React.useState<{
    load: () => Promise<T>;
    data: T | null;
    at: number | null;
    failure: unknown;
  } | null>(null);
  const activeLoad = React.useRef(load);
  activeLoad.current = load;
  const mounted = React.useRef(false);
  const generation = React.useRef(0);
  const running = React.useRef<number | null>(null);
  const refresh = React.useCallback(async () => {
    if (
      !mounted.current ||
      activeLoad.current !== load ||
      running.current !== null
    )
      return;
    const request = ++generation.current;
    running.current = request;
    try {
      const data = await load();
      if (activeLoad.current === load && request === generation.current) {
        setSnapshot({ load, data, at: Date.now(), failure: null });
      }
    } catch (failure) {
      if (activeLoad.current === load && request === generation.current) {
        const denied =
          failure instanceof ComputeClientError &&
          [401, 403, 404].includes(failure.statusCode ?? 0);
        setSnapshot((previous) => ({
          load,
          data: !denied && previous?.load === load ? previous.data : null,
          at: !denied && previous?.load === load ? previous.at : null,
          failure,
        }));
      }
    } finally {
      if (running.current === request) running.current = null;
    }
  }, [load]);
  React.useEffect(() => {
    if (!active) return;
    mounted.current = true;
    running.current = null;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10000);
    return () => {
      mounted.current = false;
      generation.current++;
      window.clearInterval(timer);
    };
  }, [active, refresh]);
  const acceptSnapshot = React.useCallback(
    (data: T) => {
      if (!mounted.current || activeLoad.current !== load) return;
      // A successful write supersedes any observation started before its response.
      generation.current++;
      running.current = null;
      setSnapshot({ load, data, at: Date.now(), failure: null });
    },
    [load],
  );
  const current = snapshot?.load === load ? snapshot : null;
  return {
    data: current?.data ?? null,
    error: current?.failure ? managementError(current.failure, true) : "",
    at: current?.at ?? null,
    failure: current?.failure ?? null,
    refresh,
    acceptSnapshot,
  };
}
export function Observation({
  at,
  error,
}: {
  at: number | null;
  error: string;
}) {
  return (
    <p
      role={error ? "alert" : "status"}
      className={error ? "error-inline" : "muted"}
    >
      {error
        ? at === null
          ? error
          : `实时更新断开；以下为历史观测。${error}`
        : "最近服务端快照"}{" "}
      · {at === null ? "尚未读取" : new Date(at).toLocaleString()}
    </p>
  );
}
export function ResourceFields({
  value,
  onChange,
  label = "资源",
  cpuStep = 1,
}: {
  value: { cpuMillis: number; memoryMiB: number; scratchMiB: number };
  onChange: (v: typeof value) => void;
  label?: string;
  cpuStep?: number;
}) {
  return (
    <div className="admin-grid">
      {(
        [
          ["cpuMillis", "CPU 毫核"],
          ["memoryMiB", "内存 MiB"],
          ["scratchMiB", "临时盘 MiB"],
        ] as const
      ).map(([key, name]) => (
        <label key={key}>
          {label} · {name}
          <input
            type="number"
            min={key === "scratchMiB" ? 0 : key === "cpuMillis" ? cpuStep : 1}
            step={key === "cpuMillis" ? cpuStep : 1}
            required
            value={value[key]}
            onChange={(e) =>
              onChange({ ...value, [key]: Number(e.target.value) })
            }
          />
        </label>
      ))}
    </div>
  );
}
export function ChoiceList({
  label,
  choices,
  value,
  onChange,
}: {
  label: string;
  choices: readonly { id: string; name: string }[];
  value: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset>
      <legend>{label}</legend>
      {choices.length ? (
        choices.map((c) => (
          <label className="check-row" key={c.id}>
            <input
              type="checkbox"
              checked={value.includes(c.id)}
              onChange={(e) =>
                onChange(
                  e.target.checked
                    ? [...value, c.id]
                    : value.filter((id) => id !== c.id),
                )
              }
            />
            {c.name}
            <small>{c.id}</small>
          </label>
        ))
      ) : (
        <p>目录为空；先完成对应登记。</p>
      )}
    </fieldset>
  );
}
