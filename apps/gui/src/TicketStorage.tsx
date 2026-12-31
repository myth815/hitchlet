import React from "react";
import type {
  ConsumerTicketEndOptions,
  ConsumerTicketView,
  ExecutionRestorePlan,
} from "@hitchlet/sdk";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

export type TicketReturnIntent = Pick<
  ConsumerTicketEndOptions,
  "retention" | "retainExecution"
>;
type Retention = NonNullable<TicketReturnIntent["retention"]>;
type Disks = NonNullable<ConsumerTicketView["checkoutDisks"]>;
type Restore =
  | ExecutionRestorePlan
  | NonNullable<ConsumerTicketView["executionRestore"]>;
type ReturnMode = "default" | "discard" | "system" | "workspaces" | "checkout";

const retentionLabels: Record<ReturnMode, string> = {
  default: "沿用默认策略",
  discard: "丢弃本次环境",
  system: "仅保留系统和用户目录",
  workspaces: "保留指定工作盘",
  checkout: "保留完整环境",
};
const restoreReasons: Record<string, string> = {
  checkpoint_missing: "没有可用的运行现场",
  checkpoint_incompatible: "运行现场与本次申请条件不匹配",
  checkpoint_in_use: "运行现场仍在使用",
  checkpoint_unverified: "运行现场有待核实",
  lease_fence_unverified: "上一租约的访问和写入仍有待核实",
};

export function executionRestoreLabel(execution: Restore, estimated: boolean) {
  if (execution.mode === "native")
    return estimated ? "预计可恢复运行现场" : "已恢复运行现场";
  if (execution.mode === "unavailable")
    return (
      "无法恢复运行现场 · " +
      (restoreReasons[execution.reason] ?? "运行现场当前不可用")
    );
  if (execution.fallbackReason)
    return (
      (estimated ? "预计仅恢复磁盘" : "已从磁盘恢复") +
      " · " +
      (restoreReasons[execution.fallbackReason] ?? "运行现场当前不可用")
    );
  return estimated ? "预计从磁盘启动" : "已从磁盘启动";
}

function retentionLabel(retention: Retention) {
  if (retention.mode !== "versions") return retentionLabels[retention.mode];
  if (!retention.system) return retentionLabels.workspaces;
  return retention.workspaceSlotIds.length
    ? "保留系统和指定工作盘"
    : retentionLabels.system;
}

export function TicketStorageSummary({
  ticket,
  navigate,
}: {
  ticket: ConsumerTicketView;
  navigate: Navigate;
}) {
  const { checkoutDisks, executionRestore, saveOperationId } = ticket;
  if (!checkoutDisks && !executionRestore && !saveOperationId) return null;
  return (
    <section className="workbench-section" aria-label="环境磁盘">
      <h3>环境磁盘</h3>
      {checkoutDisks ? (
        <ul>
          <li>系统盘 · 含用户目录</li>
          {checkoutDisks.workspaces.map((slot) => (
            <li key={slot.slotId}>工作盘 · {slot.name}</li>
          ))}
        </ul>
      ) : null}
      {executionRestore ? (
        <p>{executionRestoreLabel(executionRestore, false)}</p>
      ) : null}
      {saveOperationId ? (
        <a
          className="workbench-link"
          href={workspaceHref("storage", null, {
            operationId: saveOperationId,
          })}
          onClick={(event) => followWorkspaceLink(event, navigate)}
        >
          查看保存回执
        </a>
      ) : null}
    </section>
  );
}

export function TicketReturnStorage({
  disks,
  defaultRetention = { mode: "discard" },
  disabled,
  onEnd,
}: {
  disks: Disks;
  defaultRetention?: Retention | undefined;
  disabled: boolean;
  onEnd: (intent: TicketReturnIntent) => void;
}) {
  const [mode, setMode] = React.useState<ReturnMode>("default");
  const [selected, setSelected] = React.useState<readonly string[]>([]);
  const [retainExecution, setRetainExecution] = React.useState(false);
  const selectedSlots = disks.workspaces
    .filter(({ slotId }) => selected.includes(slotId))
    .map(({ slotId }) => slotId);
  const selectionRequired = mode === "workspaces" && !selectedSlots.length;

  return (
    <details>
      <summary>归还环境</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || selectionRequired) return;
          const retention: Retention | undefined =
            mode === "default"
              ? undefined
              : mode === "system"
                ? { mode: "versions", system: true, workspaceSlotIds: [] }
                : mode === "workspaces"
                  ? {
                      mode: "versions",
                      system: false,
                      workspaceSlotIds: selectedSlots,
                    }
                  : { mode };
          onEnd({ ...(retention ? { retention } : {}), retainExecution });
        }}
      >
        <fieldset disabled={disabled}>
          <legend>本次归还</legend>
          <p className="muted">默认策略 · {retentionLabel(defaultRetention)}</p>
          <label>
            本次保留范围
            <select
              value={mode}
              onChange={(event) => setMode(event.target.value as ReturnMode)}
            >
              {Object.entries(retentionLabels).map(([value, label]) => (
                <option
                  key={value}
                  value={value}
                  disabled={value === "workspaces" && !disks.workspaces.length}
                >
                  {label}
                </option>
              ))}
            </select>
          </label>
          {mode === "workspaces" ? (
            <fieldset>
              <legend>要保存的工作盘</legend>
              {disks.workspaces.map(({ slotId, name }) => (
                <label key={slotId} className="check-row">
                  <input
                    type="checkbox"
                    checked={selectedSlots.includes(slotId)}
                    onChange={(event) =>
                      setSelected(
                        event.target.checked
                          ? [...selectedSlots, slotId]
                          : selectedSlots.filter((id) => id !== slotId),
                      )
                    }
                  />
                  {name}
                </label>
              ))}
            </fieldset>
          ) : null}
          <label className="check-row">
            <input
              type="checkbox"
              checked={retainExecution}
              onChange={(event) => setRetainExecution(event.target.checked)}
            />
            额外保留运行现场
          </label>
          <button
            type="submit"
            className={mode === "discard" ? "danger-button" : "primary-button"}
            disabled={selectionRequired}
          >
            确认归还
          </button>
        </fieldset>
      </form>
    </details>
  );
}
