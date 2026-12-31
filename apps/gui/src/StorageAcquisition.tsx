import React from "react";
import {
  ComputeClientError,
  type AuthorizedCatalog,
  type CheckoutSelection,
  type CheckoutView,
  type HitchletClient,
  type RestoreExecutionMode,
  type StorageVersionView,
} from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import { useManagementRead } from "./ManagementUI.js";

type Selection = CheckoutSelection;
type RestoreExecution = RestoreExecutionMode;
type WorkspaceVersion = Extract<StorageVersionView, { kind: "workspace" }>;
type DraftSlot = { key: string; name: string; templateVersionId: string };
type WorkloadOS = "linux" | "macos" | "windows";

export function checkoutLabel(checkout: CheckoutView) {
  return `保存于 ${dateLabel(checkout.savedAt)} · ${checkout.workspaces.length} 个工作盘`;
}

export function useStorageAcquisition({
  client,
  initialCheckoutId,
  composeStorage,
  platforms,
  templates,
  onUnauthorized,
}: {
  client: HitchletClient;
  initialCheckoutId: string | null;
  composeStorage: boolean;
  platforms: readonly WorkloadOS[];
  templates: AuthorizedCatalog["workspaceTemplates"];
  onUnauthorized?: (error: ComputeClientError) => void;
}) {
  const [mode, setMode] = React.useState<Selection["mode"]>(
    initialCheckoutId !== null
      ? "checkout"
      : composeStorage
        ? "compose"
        : "new",
  );
  const [checkoutId, setCheckoutId] = React.useState(initialCheckoutId ?? "");
  const [systemVersionId, setSystemVersionId] = React.useState("");
  const [versionIds, setVersionIds] = React.useState<readonly string[]>([]);
  const [slots, setSlots] = React.useState<readonly DraftSlot[]>([]);
  const [restoreExecution, setRestoreExecution] =
    React.useState<RestoreExecution>("off");
  const resume = mode === "checkout";
  const compose = mode === "compose";
  const checkoutList = useManagementRead(
    React.useCallback(
      async () => (resume ? client.storage.checkouts.list() : null),
      [client, resume],
    ),
  );
  const chosenCheckout = resume ? checkoutId : "";
  const selected = useManagementRead(
    React.useCallback(
      async () =>
        chosenCheckout ? client.storage.checkouts.get(chosenCheckout) : null,
      [client, chosenCheckout],
    ),
  );
  const systems = useManagementRead(
    React.useCallback(
      async () =>
        compose ? client.storage.versions.list({ kind: "system" }) : null,
      [client, compose],
    ),
  );
  const workspaces = useManagementRead(
    React.useCallback(
      async () =>
        compose ? client.storage.versions.list({ kind: "workspace" }) : null,
      [client, compose],
    ),
  );
  React.useEffect(() => {
    for (const error of [
      selected.failure,
      checkoutList.failure,
      systems.failure,
      workspaces.failure,
    ]) {
      if (error instanceof ComputeClientError && error.statusCode === 401) {
        onUnauthorized?.(error);
        break;
      }
    }
  }, [
    selected.failure,
    checkoutList.failure,
    systems.failure,
    workspaces.failure,
    onUnauthorized,
  ]);
  const eligibleTemplates =
    templates?.filter(
      (template) =>
        !template.platforms ||
        template.platforms.some((platform) => platforms.includes(platform)),
    ) ?? [];
  const systemOptions = (systems.data?.items ?? []).filter(
    (entry) => entry.kind === "system",
  );
  const workspaceOptions = (workspaces.data?.items ?? []).filter(
    (entry): entry is WorkspaceVersion => entry.kind === "workspace",
  );
  const selectedWorkspaces = versionIds.flatMap((versionId) => {
    const version = workspaceOptions.find(
      (entry) => entry.versionId === versionId,
    );
    return version ? [version] : [];
  });
  const saved = checkoutList.data?.items ?? [];
  const checkout = selected.data;
  const cleanNames = slots.map(({ name }) => name.trim().toLowerCase());

  let selection: Selection | undefined;
  let problem = "";
  if (resume) {
    selection = { mode, checkoutId };
    if (!checkout) problem = "请选择仍可读取的已保存环境。";
  } else if (compose) {
    selection = {
      mode,
      systemVersionId,
      workspaces: selectedWorkspaces.map(({ slotId, versionId }) => ({
        slotId,
        versionId,
      })),
    };
    if (!systemOptions.some(({ versionId }) => versionId === systemVersionId))
      problem = "请选择要恢复的系统版本。";
    else if (selectedWorkspaces.length !== versionIds.length)
      problem = "所选工作盘版本已不可用，请重新选择。";
  } else if (slots.length) {
    selection = {
      mode,
      workspaces: slots.map(({ name, templateVersionId }) => ({
        name: name.trim(),
        ...(templateVersionId ? { templateVersionId } : {}),
      })),
    };
    if (cleanNames.some((name) => !name)) problem = "请为每个工作盘命名。";
    else if (new Set(cleanNames).size !== cleanNames.length)
      problem = "每个工作盘须有不同的名称。";
    else if (
      slots.some(
        ({ templateVersionId }) =>
          templateVersionId &&
          !eligibleTemplates.some(
            (entry) => entry.templateVersionId === templateVersionId,
          ),
      )
    )
      problem = "所选工作盘模板不可用，请重新选择。";
  }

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
            onChange={(event) =>
              setMode(event.target.value as Selection["mode"])
            }
          >
            <option value="new">新建</option>
            <option value="checkout">续开已保存环境</option>
            <option value="compose">自定义磁盘组合</option>
          </select>
        </label>
        {resume ? (
          <>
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
                  <option value={entry.checkoutId} key={entry.checkoutId}>
                    {checkoutLabel(entry)}
                  </option>
                ))}
              </select>
            </label>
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
          </>
        ) : null}
        {compose ? (
          <label>
            系统版本
            <select
              required
              value={systemVersionId}
              onChange={(event) => setSystemVersionId(event.target.value)}
            >
              <option value="">选择保存的系统</option>
              {systemOptions.map(({ versionId, createdAt }) => (
                <option key={versionId} value={versionId}>
                  保存于 {dateLabel(createdAt)} · {versionId.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <p className="muted">用户目录随系统盘保存与恢复。</p>
      {checkout?.workspaces.length ? (
        <ul aria-label="从保存点恢复的工作盘">
          {checkout.workspaces.map((slot) => (
            <li key={slot.slotId}>{slot.name}</li>
          ))}
        </ul>
      ) : null}
      {checkoutList.error ||
      selected.error ||
      systems.error ||
      workspaces.error ? (
        <p className="error-inline" role="alert">
          无法读取可用的保存点。{" "}
          <button
            type="button"
            onClick={() => {
              if (resume) {
                void selected.refresh();
                void checkoutList.refresh();
              } else if (compose) {
                void systems.refresh();
                void workspaces.refresh();
              }
            }}
          >
            重试读取
          </button>
        </p>
      ) : null}
      {compose ? (
        <>
          <label>
            添加工作盘版本
            <select
              value=""
              onChange={(event) => {
                const versionId = event.target.value;
                if (versionId)
                  setVersionIds((current) => [...current, versionId]);
              }}
            >
              <option value="">选择已保存的工作盘</option>
              {workspaceOptions
                .filter(
                  ({ slotId }) =>
                    !selectedWorkspaces.some(
                      (entry) => entry.slotId === slotId,
                    ),
                )
                .map(({ versionId, name, createdAt }) => (
                  <option key={versionId} value={versionId}>
                    {name} · {dateLabel(createdAt)}
                  </option>
                ))}
            </select>
          </label>
          <ul aria-label="已选工作盘版本">
            {versionIds.map((versionId) => (
              <li key={versionId}>
                {selectedWorkspaces.find(
                  (entry) => entry.versionId === versionId,
                )?.name ?? "版本已不可用"}{" "}
                <button
                  type="button"
                  onClick={() =>
                    setVersionIds((current) =>
                      current.filter((id) => id !== versionId),
                    )
                  }
                >
                  移除此工作盘
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {mode === "new" ? (
        <>
          {slots.map((slot, index) => (
            <fieldset key={slot.key} className="admin-card">
              <legend>工作盘 {index + 1}</legend>
              <div className="admin-grid">
                <label>
                  工作盘名称
                  <input
                    aria-label={`工作盘 ${index + 1} 名称`}
                    value={slot.name}
                    required
                    maxLength={80}
                    onChange={(event) =>
                      updateSlot(slot.key, { name: event.target.value })
                    }
                  />
                </label>
                {eligibleTemplates.length || slot.templateVersionId ? (
                  <label>
                    工作盘模板
                    <select
                      aria-label={`工作盘 ${index + 1} 模板`}
                      value={slot.templateVersionId}
                      onChange={(event) =>
                        updateSlot(slot.key, {
                          templateVersionId: event.target.value,
                        })
                      }
                    >
                      <option value="">空白工作盘</option>
                      {slot.templateVersionId &&
                      !eligibleTemplates.some(
                        (entry) =>
                          entry.templateVersionId === slot.templateVersionId,
                      ) ? (
                        <option value={slot.templateVersionId} disabled>
                          所选模板已不可用
                        </option>
                      ) : null}
                      {eligibleTemplates.map(({ templateVersionId, name }) => (
                        <option
                          value={templateVersionId}
                          key={templateVersionId}
                        >
                          {name}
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
                { key: crypto.randomUUID(), name: "", templateVersionId: "" },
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
    selection,
    problem,
    resume,
    usesSavedSystem: resume || compose,
    restoreExecution: resume ? restoreExecution : undefined,
  };
}
