import React from "react";
import {
  ComputeClientError,
  type EnvironmentAcquireRequest,
  type HitchletClient,
} from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import { useManagementRead } from "./ManagementUI.js";

type Plan = NonNullable<EnvironmentAcquireRequest["storagePlan"]>;
type RestoreExecution = NonNullable<
  EnvironmentAcquireRequest["restoreExecution"]
>;
type Checkout = Awaited<ReturnType<HitchletClient["storage"]["get"]>>;
type DraftSlot = { key: string; name: string; versionId: string };
type StorageMode = Plan["mode"];

export function useStorageAcquisition(
  client: HitchletClient,
  initialCheckoutId: string | null,
  composeStorage: boolean,
  onUnauthorized?: (error: ComputeClientError) => void,
) {
  const [mode, setMode] = React.useState<StorageMode>(
    initialCheckoutId ? "resume" : composeStorage ? "compose" : "new",
  );
  const [checkoutId, setCheckoutId] = React.useState(initialCheckoutId ?? "");
  const [systemVersionId, setSystemVersionId] = React.useState("");
  const [slots, setSlots] = React.useState<readonly DraftSlot[]>([]);
  const [restoreExecution, setRestoreExecution] =
    React.useState<RestoreExecution>("off");
  const canUseSaved = mode !== "new";
  const list = useManagementRead(
    React.useCallback(
      async () => (canUseSaved ? client.storage.list() : null),
      [client, canUseSaved],
    ),
  );
  const selectedCheckoutId = mode === "resume" ? checkoutId : "";
  const selected = useManagementRead(
    React.useCallback(
      async () =>
        selectedCheckoutId ? client.storage.get(selectedCheckoutId) : null,
      [client, selectedCheckoutId],
    ),
  );
  React.useEffect(() => {
    const failure = selected.failure ?? list.failure;
    if (failure instanceof ComputeClientError && failure.statusCode === 401)
      onUnauthorized?.(failure);
  }, [selected.failure, list.failure, onUnauthorized]);
  const saved = list.data?.items ?? [];
  const checkout = selected.data;
  const independentVersions = list.data?.versions ?? [];
  const composable = saved.filter(({ actions }) => actions.includes("derive"));
  const systems = new Map([
    ...composable.map(({ system }) => [system.versionId, system] as const),
    ...independentVersions.flatMap((version) =>
      version.kind === "system" && version.availability !== "unavailable"
        ? [[version.versionId, version] as const]
        : [],
    ),
  ]);
  const versions = new Map([
    ...composable.flatMap(({ workspaces }) =>
      workspaces.map((slot) => [slot.versionId, slot] as const),
    ),
    ...independentVersions.flatMap((version) =>
      version.kind === "workspace" && version.availability !== "unavailable"
        ? [[version.versionId, version] as const]
        : [],
    ),
  ]);
  const savedSystem =
    mode === "compose" ? systems.get(systemVersionId) : undefined;
  const system = mode === "resume" ? checkout?.system : savedSystem;
  const workspaces = slots.map(({ key, name, versionId }) => ({
    slotId: (mode === "compose" && versions.get(versionId)?.slotId) || key,
    name: name.trim(),
    source:
      mode === "compose" && versionId
        ? { mode: "version" as const, versionId }
        : { mode: "empty" as const },
  }));
  const duplicateSlots =
    new Set(workspaces.map((slot) => slot.slotId)).size !== workspaces.length;
  const duplicateNames =
    new Set(workspaces.map((slot) => slot.name.toLowerCase())).size !==
    workspaces.length;
  const problem =
    mode === "resume"
      ? !checkoutId
        ? "请选择要续开的已保存环境。"
        : !checkout
          ? "请选择仍可读取的已保存环境。"
          : !checkout.actions.includes("resume")
            ? "所选环境当前无法续开。"
            : ""
      : mode === "compose" && systemVersionId && !savedSystem
        ? "所选系统版本已不可用，请重新选择。"
        : mode === "compose" &&
            slots.some(({ versionId }) => versionId && !versions.has(versionId))
          ? "所选工作盘版本已不可用，请重新选择。"
          : duplicateSlots || duplicateNames
            ? "每个工作盘须有不同的名称，同一工作盘只能挂载一次。"
            : workspaces.some(({ name }) => !name)
              ? "请为每个工作盘命名。"
              : "";
  const plan: Plan | undefined =
    mode === "resume"
      ? { mode, checkoutId }
      : mode === "compose"
        ? {
            mode,
            ...(savedSystem ? { systemVersionId: savedSystem.versionId } : {}),
            workspaces,
          }
        : workspaces.length
          ? { mode, workspaces }
          : undefined;

  function updateSlot(key: string, changes: Partial<Omit<DraftSlot, "key">>) {
    setSlots((current) =>
      current.map((slot) =>
        slot.key === key ? { ...slot, ...changes } : slot,
      ),
    );
  }

  const fields = (
    <fieldset>
      <legend>环境存储</legend>
      <div className="admin-grid">
        <label>
          开始方式
          <select
            value={mode}
            onChange={(event) => setMode(event.target.value as StorageMode)}
          >
            <option value="new">新建</option>
            <option value="resume">续开已保存环境</option>
            <option value="compose">自定义磁盘组合</option>
          </select>
        </label>
        {mode === "resume" ? (
          <label>
            已保存环境
            <select
              required
              value={checkoutId}
              onChange={(event) => setCheckoutId(event.target.value)}
            >
              <option value="">选择保存点</option>
              {checkoutId &&
              !saved.some((entry) => entry.checkoutId === checkoutId) ? (
                <option value={checkoutId}>
                  {checkout ? checkoutLabel(checkout) : "链接中的保存点"}
                </option>
              ) : null}
              {saved.map((entry) => (
                <option
                  value={entry.checkoutId}
                  key={entry.checkoutId}
                  disabled={!entry.actions.includes("resume")}
                >
                  {checkoutLabel(entry)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {mode === "compose" ? (
          <label>
            系统盘来源
            <select
              value={systemVersionId}
              onChange={(event) => setSystemVersionId(event.target.value)}
            >
              <option value="">使用下方所选系统</option>
              {[...systems.values()].map((entry) => (
                <option value={entry.versionId} key={entry.versionId}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {mode === "resume" ? (
          <label>
            恢复运行现场
            <select
              value={restoreExecution}
              onChange={(event) =>
                setRestoreExecution(event.target.value as RestoreExecution)
              }
            >
              <option value="off">仅恢复磁盘</option>
              <option value="prefer">优先恢复运行现场</option>
              <option value="require">必须恢复运行现场</option>
            </select>
          </label>
        ) : null}
      </div>
      {system ? (
        <p>系统盘 · {system.name} · 含用户目录</p>
      ) : (
        <p className="muted">用户目录随系统盘保存与恢复。</p>
      )}
      {checkout?.workspaces.length ? (
        <ul aria-label="从保存点恢复的工作盘">
          {checkout.workspaces.map((slot) => (
            <li key={slot.slotId}>{slot.name}</li>
          ))}
        </ul>
      ) : null}
      {canUseSaved && (selected.error || list.error) ? (
        <p className="error-inline" role="alert">
          无法读取可用的保存点。{" "}
          <button
            type="button"
            onClick={() => {
              void selected.refresh();
              void list.refresh();
            }}
          >
            重试读取
          </button>
        </p>
      ) : null}
      {mode !== "resume" ? (
        <>
          {slots.map((slot, index) => (
            <fieldset key={slot.key} className="admin-card">
              <legend>工作盘 {index + 1}</legend>
              <div className="admin-grid">
                <label>
                  工作盘名称
                  <input
                    aria-label={`工作盘 ${index + 1} 名称`}
                    required
                    maxLength={80}
                    value={slot.name}
                    onChange={(event) =>
                      updateSlot(slot.key, { name: event.target.value })
                    }
                  />
                </label>
                {mode === "compose" ? (
                  <label>
                    工作盘来源
                    <select
                      aria-label={`工作盘 ${index + 1} 来源`}
                      value={slot.versionId}
                      onChange={(event) => {
                        const versionId = event.target.value;
                        const source = versions.get(versionId);
                        updateSlot(slot.key, {
                          versionId,
                          ...(source ? { name: source.name } : {}),
                        });
                      }}
                    >
                      <option value="">新建空白工作盘</option>
                      {[...versions.values()].map((entry) => (
                        <option key={entry.versionId} value={entry.versionId}>
                          {entry.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() =>
                  setSlots((current) =>
                    current.filter(({ key }) => key !== slot.key),
                  )
                }
              >
                移除此工作盘
              </button>
            </fieldset>
          ))}
          <button
            type="button"
            onClick={() =>
              setSlots((current) => [
                ...current,
                { key: crypto.randomUUID(), name: "", versionId: "" },
              ])
            }
          >
            添加工作盘
          </button>
        </>
      ) : null}
    </fieldset>
  );

  return {
    fields,
    plan,
    problem,
    system,
    resume: mode === "resume",
    restoreExecution: mode === "resume" ? restoreExecution : undefined,
  };
}

function checkoutLabel(checkout: Pick<Checkout, "name" | "createdAt">) {
  return `${checkout.name} · ${dateLabel(checkout.createdAt)}`;
}
