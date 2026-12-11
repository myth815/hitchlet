import { useState } from "react";
import type { HitchletClient } from "@hitchlet/sdk";

type Settings = Awaited<
  ReturnType<HitchletClient["admin"]["inventory"]["powerSettings"]>
>;
type Mode = NonNullable<Settings["wol"]>;
type Option = NonNullable<Settings["wolOptions"]>[number];

function matches(option: Option, route: Mode) {
  return (
    !("mode" in route) &&
    option.macAddress === route.macAddress &&
    option.broadcastAddress === route.broadcastAddress
  );
}

function status(value?: boolean) {
  return value === undefined ? "未知" : value ? "已开启" : "已关闭";
}

export function WolSettings({
  value,
  options,
  onSave,
}: {
  value: Settings["wol"];
  options: readonly Option[];
  onSave: (wol: Settings["wol"]) => void;
}) {
  const [draft, setDraft] = useState<Mode>();
  const enabled = !!value && !("disabled" in value && value.disabled);
  function toggle() {
    if (!value || "mode" in value)
      return onSave(value ? null : { mode: "auto" });
    const { disabled, ...manual } = value;
    onSave(disabled ? manual : { ...manual, disabled: true });
  }
  const automatic = options.filter((o) => o.automatic);
  const selected =
    value &&
    ("mode" in value ? automatic[0] : options.find((o) => matches(o, value)));
  const current = draft ?? value;
  const index = current ? options.findIndex((o) => matches(o, current)) : -1;
  return (
    <div className="wol-settings">
      <div className="profile-heading">
        <span>局域网唤醒 · WOL</span>
        <button
          type="button"
          role="switch"
          className="switch-button"
          aria-label="局域网唤醒 · WOL"
          aria-checked={enabled}
          onClick={toggle}
        >
          <span className="switch-track" aria-hidden="true" />
        </button>
      </div>
      {enabled && value && current ? (
        <>
          <div className="wol-facts muted">
            {selected ? (
              <>
                <span>
                  {"mode" in value ? "自动选择" : "指定网卡"} · {selected.name}{" "}
                  · {selected.address}/{selected.prefix}
                </span>
                <span>
                  {selected.macAddress} → {selected.broadcastAddress}
                </span>
                <span>预计发送端 · {selected.relayName ?? "Controller"}</span>
                <span>
                  魔术包唤醒 {status(selected.magic)} · 关机唤醒{" "}
                  {status(selected.shutdown)}
                </span>
                {"mode" in value && automatic.length > 1 ? (
                  <span>
                    同时发送至{" "}
                    {automatic
                      .slice(1)
                      .map(
                        (o) =>
                          o.name +
                          " · " +
                          o.broadcastAddress +
                          "（" +
                          (o.relayName ?? "Controller") +
                          "）",
                      )
                      .join("、")}
                  </span>
                ) : null}
              </>
            ) : "mode" in value ? (
              <span>
                {options.length
                  ? "网卡未启用唤醒，暂无自动唤醒路线。"
                  : "设备尚未上报可用网卡，可在高级配置中手动指定。"}
              </span>
            ) : (
              <span>
                手动指定 · {value.macAddress} → {value.broadcastAddress}
              </span>
            )}
          </div>
          <details>
            <summary>高级配置</summary>
            <div className="host-configuration-field">
              <label>
                唤醒网卡
                <select
                  value={"mode" in current ? "auto" : String(index)}
                  onChange={(e) => {
                    const key = e.currentTarget.value;
                    const nic = options[Number(key)];
                    setDraft(
                      key === "auto"
                        ? { mode: "auto" }
                        : nic
                          ? {
                              macAddress: nic.macAddress,
                              broadcastAddress: nic.broadcastAddress,
                            }
                          : { macAddress: "", broadcastAddress: "" },
                    );
                  }}
                >
                  <option value="auto">自动选择</option>
                  {options.map((o, i) => (
                    <option key={i} value={i}>
                      {o.name} · {o.address}/{o.prefix}
                    </option>
                  ))}
                  <option value="-1">手动指定</option>
                </select>
              </label>
            </div>
            {"mode" in current ? null : (
              <>
                <div className="host-configuration-field">
                  <label>
                    MAC 地址
                    <input
                      value={current.macAddress}
                      onChange={(e) =>
                        setDraft({
                          ...current,
                          macAddress: e.currentTarget.value.trim(),
                        })
                      }
                    />
                  </label>
                </div>
                <div className="host-configuration-field">
                  <label>
                    广播地址
                    <input
                      value={current.broadcastAddress}
                      onChange={(e) =>
                        setDraft({
                          ...current,
                          broadcastAddress: e.currentTarget.value.trim(),
                        })
                      }
                    />
                  </label>
                </div>
                <div className="host-configuration-field">
                  <label>
                    发送网卡 IP
                    <input
                      value={current.interfaceAddress ?? ""}
                      placeholder="留空自动选择发送端"
                      onChange={(e) =>
                        setDraft({
                          ...current,
                          interfaceAddress:
                            e.currentTarget.value.trim() || undefined,
                        })
                      }
                    />
                  </label>
                </div>
              </>
            )}
            {draft && (
              <div className="workbench-toolbar">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => onSave(draft)}
                >
                  应用唤醒配置
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setDraft(undefined)}
                >
                  取消
                </button>
              </div>
            )}
          </details>
        </>
      ) : null}
    </div>
  );
}
