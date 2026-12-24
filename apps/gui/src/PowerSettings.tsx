import { PlugSelector } from "./SmartPlugs.js";
import {
  ProfileTimeRangeTabs,
  type ProfileTimeRange,
} from "./ProfileTimeRange.js";
import React from "react";
import { WolSettings } from "./WolSettings.js";
import { HostSettingTabs } from "./HostSettingTabs.js";
import type { HitchletClient } from "@hitchlet/sdk";
import { managementError, useManagementRead } from "./ManagementUI.js";

type Inventory = HitchletClient["admin"]["inventory"];
type Settings = Parameters<Inventory["updatePowerSettings"]>[1];
type Power = Awaited<ReturnType<Inventory["devicePower"]>>;

const states: Record<Power["policyStatus"], string | null> = {
  disabled: null,
  unavailable: "等待设备服务上线",
  no_wake: "尚未配置可用的唤醒方式，不会自动关机",
  login: "等待所有用户注销",
  busy: "仍有工作或回收任务",
  hold: "维护或依赖保护中",
  grace: "开机登录宽限中",
  idle: "正在计时",
  due: "空闲时间已到",
  transition: "正在确认电源操作结果",
  review: "先前的电源动作尚未查实",
  partial: "部分容器已停止",
  stopped: "已提交停机，等待唤醒",
};

function policyHint(power: Power, settings: Settings) {
  const message = states[power.policyStatus];
  if (message === null) return null;
  const deadline =
    power.policyStatus === "grace"
      ? power.graceUntilMs
      : power.policyStatus === "idle" && power.idleSinceMs !== null
        ? power.idleSinceMs + settings.idleMinutes * 60000
        : null;
  return (
    message +
    (deadline
      ? `，剩余 ${Math.max(0, Math.ceil((deadline - Date.now()) / 60000))} 分钟`
      : "")
  );
}

type Recovery = Settings["acRecoveryFallback"];
const recoveryLabels: Record<NonNullable<Recovery>, string> = {
  always: "始终开机",
  lastState: "恢复断电前状态",
  off: "保持关机",
};

function SettingTip({ label, children }: { label: string; children: string }) {
  const id = React.useId();
  const [open, setOpen] = React.useState(false);
  return (
    <span
      className="setting-tip"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        className="setting-tip-trigger"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        onFocus={() => setOpen(true)}
        onClick={(event) => {
          event.currentTarget.focus();
          setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (open && event.key === "Escape") {
            event.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <circle cx="10" cy="10" r="8" />
          <path d="M10 9v5M10 6v.2" strokeLinecap="round" />
        </svg>
      </button>
      {open ? (
        <span id={id} role="tooltip">
          {children}
        </span>
      ) : null}
    </span>
  );
}

function AcRecoverySetting({
  reported,
  fallback,
  disabled,
  onChange,
}: {
  reported: Recovery;
  fallback: Recovery;
  disabled: boolean;
  onChange: (mode: Recovery) => void;
}) {
  if (reported) {
    return (
      <div className="profile-heading">
        <span>来电自启</span>
        <span>设备上报 · {recoveryLabels[reported]}</span>
      </div>
    );
  }
  return (
    <div className="ac-recovery-setting">
      <HostSettingTabs
        label="来电自启"
        value={fallback ?? "unknown"}
        options={
          [
            ["unknown", "未知"],
            ["always", recoveryLabels.always],
            ["lastState", recoveryLabels.lastState],
            ["off", recoveryLabels.off],
          ] as const
        }
        disabled={disabled}
        onChange={(mode) => onChange(mode === "unknown" ? null : mode)}
      />
      <SettingTip label="来电自启说明">
        设备未上报，可按实际设置手动指定。此处不会修改 BIOS。
      </SettingTip>
    </div>
  );
}

export function PowerSettingsPanel({
  client,
  machineId,
  disabled,
  onRefresh,
}: {
  client: HitchletClient;
  machineId: string;
  disabled: boolean;
  onRefresh: () => Promise<void>;
}) {
  const inventory = client.admin.inventory;
  const load = React.useCallback(
    async () => inventory.powerSettings(machineId),
    [inventory, machineId],
  );
  const status = React.useCallback(
    async () => inventory.devicePower(machineId),
    [inventory, machineId],
  );
  const saved = useManagementRead(load);
  const power = useManagementRead(status);
  const [draft, setDraft] = React.useState<Settings>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const current = draft ?? saved.data;
  const hint = power.data && current ? policyHint(power.data, current) : null;
  function change(value: Partial<Settings>) {
    if (current) setDraft({ ...current, ...value });
    setError("");
  }
  async function save(
    immediate?: Partial<
      Pick<Settings, "preference" | "wol" | "acRecoveryFallback">
    >,
  ) {
    if (busy || disabled || !saved.data || (!immediate && !draft)) return;
    const {
      wolOptions: _options,
      reportedAcRecovery: _ac,
      ...persisted
    } = saved.data;
    setBusy(true);
    setError("");
    try {
      // The API replaces the entire policy. Keep immediate controls independent
      // of the unfinished energy form and never submit device observations.
      const { energySaving, idleMinutes, graceMinutes } = draft ?? persisted;
      const updated = await inventory.updatePowerSettings(machineId, {
        ...persisted,
        ...(immediate ?? { energySaving, idleMinutes, graceMinutes }),
      });
      saved.acceptSnapshot(updated);
      if (!immediate) setDraft(undefined);
      await Promise.all([onRefresh(), power.refresh()]);
    } catch (err) {
      setError(managementError(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="workbench-section host-power-configuration"
      aria-label="电源与策略"
    >
      <h3>电源与策略</h3>
      {current ? (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <fieldset disabled={disabled || busy}>
              <HostSettingTabs
                label="调度偏好"
                options={[
                  ["regular", "常规参与"],
                  ["standby", "仅在需要时使用"],
                ]}
                value={saved.data?.preference ?? current.preference}
                disabled={disabled || busy || !saved.data}
                onChange={(preference) => void save({ preference })}
              />
              <div className="profile-heading">
                <span>节能托管</span>
                <button
                  type="button"
                  role="switch"
                  className="switch-button"
                  aria-label="节能托管"
                  aria-checked={current.energySaving}
                  onClick={() =>
                    change({ energySaving: !current.energySaving })
                  }
                >
                  <span className="switch-track" aria-hidden="true" />
                </button>
              </div>
              {current.energySaving ? (
                <>
                  <div className="host-configuration-field">
                    <label>
                      空闲关机（分钟）
                      <input
                        type="number"
                        min={1}
                        max={10080}
                        required
                        value={current.idleMinutes || ""}
                        onChange={(e) =>
                          change({ idleMinutes: Number(e.target.value) })
                        }
                      />
                    </label>
                  </div>
                  <div className="host-configuration-field">
                    <label>
                      开机登录宽限（分钟）
                      <input
                        type="number"
                        required
                        min={0}
                        max={10080}
                        value={
                          Number.isNaN(current.graceMinutes)
                            ? ""
                            : current.graceMinutes
                        }
                        onChange={(e) =>
                          change({ graceMinutes: e.target.valueAsNumber })
                        }
                      />
                    </label>
                  </div>
                </>
              ) : null}
              <WolSettings
                key={JSON.stringify(saved.data?.wol)}
                value={saved.data?.wol ?? null}
                options={saved.data?.wolOptions ?? []}
                onSave={(wol) => void save({ wol })}
              />
              {draft ? (
                <div className="workbench-toolbar">
                  <button className="secondary-button" type="submit">
                    保存电源与策略
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => {
                      setDraft(undefined);
                      setError("");
                    }}
                  >
                    取消
                  </button>
                </div>
              ) : hint ? (
                <p className="muted">{hint}</p>
              ) : null}
            </fieldset>
          </form>
          <PlugSelector
            inventory={inventory}
            machineId={machineId}
            disabled={busy || disabled}
            onChange={async () => {
              await Promise.all([power.refresh(), onRefresh()]);
            }}
          />
          {saved.data ? (
            <AcRecoverySetting
              reported={saved.data.reportedAcRecovery}
              fallback={saved.data.acRecoveryFallback}
              disabled={disabled || busy}
              onChange={(acRecoveryFallback) =>
                void save({ acRecoveryFallback })
              }
            />
          ) : null}
        </>
      ) : null}
      {error || saved.error || power.error ? (
        <p role="alert">{error || saved.error || power.error}</p>
      ) : null}
    </section>
  );
}

export function PowerHistory({
  client,
  id,
  windowMs,
  timeRange,
}: {
  client: HitchletClient;
  id: string;
  windowMs: number;
  timeRange?: ProfileTimeRange;
}) {
  const load = React.useCallback(
    async () => client.admin.inventory.powerSamples(id, windowMs / 60000),
    [client, id, windowMs],
  );
  const { data } = useManagementRead(load);
  if (!data?.length) return null;
  const now = Date.now();
  const peak = data.reduce((peak, p) => Math.max(peak, p.watts ?? 0), 1);
  let previous: number | null = null;
  const path = data
    .map((p) => {
      if (p.watts === null) {
        previous = null;
        return "";
      }
      const move = previous === null || p.atMs - previous > 30000;
      previous = p.atMs;
      return `${move ? "M" : "L"}${(500 * (1 - (now - p.atMs) / windowMs)).toFixed(2)} ${(96 - (90 * p.watts) / peak).toFixed(2)}`;
    })
    .join(" ");
  const latest = data.at(-1);
  return (
    <section aria-label="整机功耗">
      <div className="profile-heading">
        <h4>整机功耗 · 插座</h4>
        <span>
          {latest && latest.watts !== null && now - latest.atMs < 45000
            ? latest.watts + " W"
            : "暂无读数"}
        </span>
      </div>
      {timeRange ? <ProfileTimeRangeTabs {...timeRange} /> : null}
      <svg
        viewBox="0 0 500 100"
        role="img"
        aria-label={`整机功耗，纵轴 0 至 ${peak} 瓦`}
      >
        <path d={path} fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
    </section>
  );
}
