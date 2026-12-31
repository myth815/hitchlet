import React from "react";
import type {
  ConsumerTicketEndOptions,
  ConsumerTicketView,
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
type TicketStorage = NonNullable<ConsumerTicketView["storage"]>;

const retentionLabels: Record<Retention["mode"], string> = {
  discard: "丢弃本次环境",
  system: "仅保留系统和用户目录",
  workspaces: "保留指定工作盘",
  checkout: "保留完整环境",
};

export function TicketStorageSummary({
  storage,
  navigate,
}: {
  storage: TicketStorage;
  navigate: Navigate;
}) {
  return (
    <section className="workbench-section" aria-label="环境磁盘">
      <h3>环境磁盘</h3>
      <ul>
        <li>系统盘 · {storage.system.name} · 含用户目录</li>
        {storage.workspaces.map((slot) => (
          <li key={slot.slotId}>工作盘 · {slot.name}</li>
        ))}
      </ul>
      {storage.receiptId ? (
        <a
          className="workbench-link"
          href={workspaceHref("storage", null, {
            receiptId: storage.receiptId,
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
  storage,
  disabled,
  onEnd,
}: {
  storage: TicketStorage;
  disabled: boolean;
  onEnd: (intent: TicketReturnIntent) => void;
}) {
  const { defaultRetention, canRetainExecution } = storage;
  const [mode, setMode] = React.useState<Retention["mode"]>(
    defaultRetention.mode,
  );
  const [selected, setSelected] = React.useState<readonly string[]>(
    defaultRetention.mode === "workspaces" ? defaultRetention.slotIds : [],
  );
  const [retainExecution, setRetainExecution] = React.useState(false);
  const selectedSlots = storage.workspaces
    .filter(({ slotId }) => selected.includes(slotId))
    .map(({ slotId }) => slotId);

  return (
    <details>
      <summary>归还环境</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || (mode === "workspaces" && !selectedSlots.length))
            return;
          onEnd({
            retention:
              mode === "workspaces"
                ? { mode, slotIds: selectedSlots }
                : { mode },
            retainExecution: canRetainExecution && retainExecution,
          });
        }}
      >
        <fieldset disabled={disabled}>
          <legend>本次归还</legend>
          <p className="muted">
            默认策略 · {retentionLabels[defaultRetention.mode]}
          </p>
          <label>
            本次保留范围
            <select
              value={mode}
              onChange={(event) =>
                setMode(event.target.value as Retention["mode"])
              }
            >
              {Object.entries(retentionLabels).map(([value, label]) => (
                <option
                  key={value}
                  value={value}
                  disabled={
                    value === "workspaces" && !storage.workspaces.length
                  }
                >
                  {label}
                </option>
              ))}
            </select>
          </label>
          {mode === "workspaces" ? (
            <fieldset>
              <legend>要保存的工作盘</legend>
              {storage.workspaces.map(({ slotId, name }) => (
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
          {canRetainExecution ? (
            <label className="check-row">
              <input
                type="checkbox"
                checked={retainExecution}
                onChange={(event) => setRetainExecution(event.target.checked)}
              />
              额外保留运行现场
            </label>
          ) : null}
          <button
            type="submit"
            className={mode === "discard" ? "danger-button" : "primary-button"}
            disabled={mode === "workspaces" && !selectedSlots.length}
          >
            确认归还
          </button>
        </fieldset>
      </form>
    </details>
  );
}
