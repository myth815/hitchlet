import React from "react";
import { parsePlugScanSubnets, type HitchletClient } from "@hitchlet/sdk";
import { managementError, useManagementRead } from "./ManagementUI.js";
import "./smart-plugs.css";

type Inventory = HitchletClient["admin"]["inventory"];
type List = Awaited<ReturnType<Inventory["smartPlugs"]>>;
type Plug = List["plugs"][number];
type Discovery = Awaited<ReturnType<Inventory["discoverPlugs"]>>;
type Editor = {
  id?: string;
  provider: string;
  name: string;
  deviceId: string;
  address: string;
};
const manual = { name: "", deviceId: "", address: "" };
function status(p: Plug, providers: List["providers"] | undefined) {
  switch (p.status) {
    case "pending":
      return p.credential ||
        providers?.find((a) => a.id === p.provider)?.credential === null
        ? "待核验"
        : "待补充令牌";
    case "offline":
      return "未能连接";
    case "mismatch":
      return "设备身份或型号不匹配";
    case "relayOnly":
      return "仅能读取，缺少独立供电控制路径";
    case "verified":
      return p.on ? "已通电" : "已断电";
  }
}
export function SmartPlugs({
  inventory,
  disabled,
}: {
  inventory: Inventory;
  disabled: boolean;
}) {
  const load = React.useCallback(() => inventory.smartPlugs(), [inventory]);
  const list = useManagementRead(load);
  const [siteId, site] = React.useState("local");
  const settings = useManagementRead(
    React.useCallback(
      () => inventory.plugScanSettings(siteId),
      [inventory, siteId],
    ),
  );
  const [draft, setDraft] = React.useState<string>();
  const parsed = draft === undefined ? undefined : parsePlugScanSubnets(draft);
  const invalid = draft !== undefined && !parsed;
  const [scan, results] = React.useState<Discovery>();
  const [form, edit] = React.useState<Editor>();
  const [busy, setBusy] = React.useState("");
  const [error, setError] = React.useState("");
  const [ip, setIp] = React.useState("");
  async function run(label: string, fn: () => Promise<List | void>) {
    if (busy || disabled) return;
    setBusy(label);
    setError("");
    try {
      const updated = await fn();
      if (updated) {
        list.acceptSnapshot(updated);
        edit(undefined);
      } else await list.refresh();
    } catch (e) {
      setError(managementError(e));
      await list.refresh();
    } finally {
      setBusy("");
    }
  }
  const registered = list.data?.plugs ?? [];
  const providers = list.data?.providers ?? [];
  const provider = (id: string) => providers.find((p) => p.id === id);
  const activeProvider = form && provider(form.provider);
  const candidates = scan?.candidates.filter(
    (c) =>
      !registered.some(
        (p) => p.provider === c.provider && p.deviceId === c.deviceId,
      ),
  );
  async function saveScope(subnets: string[] | null) {
    const updated = await inventory.updatePlugScanSettings({ siteId, subnets });
    settings.acceptSnapshot(updated);
    setDraft(undefined);
    results(undefined);
  }
  const search = (address?: string) =>
    run("正在扫描", async () => {
      if (!address && draft !== undefined) {
        if (!parsed) return;
        await saveScope(parsed);
      }
      results(undefined);
      const response = await inventory.discoverPlugs({
        siteId,
        ...(address ? { address } : {}),
      });
      results(response);
      if (address && response.candidates.length === 1) {
        const hit = response.candidates[0]!;
        if (
          !registered.some(
            (p) => p.provider === hit.provider && p.deviceId === hit.deviceId,
          )
        )
          edit({
            ...manual,
            provider: hit.provider,
            address: hit.address,
            deviceId: hit.deviceId,
          });
      }
    });
  return (
    <section className="plug-panel" aria-label="智能插座">
      <fieldset disabled={disabled || !!busy}>
        <div className="profile-heading">
          <h3>已登记插座</h3>
          <button
            className="secondary-button"
            type="button"
            disabled={!providers.length}
            onClick={() => edit({ ...manual, provider: providers[0]!.id })}
          >
            手动登记
          </button>
        </div>
        {list.data && list.data.sites.length > 1 && (
          <label>
            站点
            <select
              value={siteId}
              onChange={(e) => {
                site(e.target.value);
                setDraft(undefined);
                setError("");
                results(undefined);
                edit(undefined);
              }}
            >
              {list.data.sites.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        )}
        {list.data && !registered.length && (
          <p className="muted">还没有登记插座。</p>
        )}
        {registered.map((p) => (
          <article key={p.peripheralId} className="plug-record">
            <div className="profile-heading">
              <strong>{p.name}</strong>
              <span>{status(p, providers)}</span>
            </div>
            <small>
              {provider(p.provider)?.name ?? p.provider} ·{" "}
              {p.model ?? "型号待核验"} · ID {p.deviceId} ·{" "}
              {p.address ?? "地址待发现"}
            </small>
            <p>
              {p.machineId ? "绑定到 " + p.machineName : "未绑定"} ·{" "}
              {p.metered === false
                ? "不支持功耗采集"
                : p.watts === null
                  ? "暂无功耗"
                  : p.watts + " W"}
            </p>
            <small>
              {provider(p.provider)?.credential === null
                ? "无需令牌"
                : p.credential
                  ? "已保存令牌"
                  : "无令牌"}{" "}
              ·{" "}
              {p.lastSeen
                ? "最近通信 " + new Date(p.lastSeen).toLocaleString()
                : "尚未通信"}
              {list.data && list.data.sites.length > 1 ? " · " + p.siteId : ""}
            </small>
            <div className="workbench-toolbar">
              <button
                type="button"
                className="secondary-button"
                onClick={() =>
                  void run("正在读取", () =>
                    inventory.refreshPlug(p.peripheralId),
                  )
                }
              >
                刷新
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() =>
                  edit({
                    id: p.peripheralId,
                    provider: p.provider,
                    name: p.name,
                    address: p.address ?? "",
                    deviceId: p.deviceId,
                  })
                }
              >
                编辑
              </button>
              {p.pendingOperationId && p.bindingId ? (
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => {
                    if (
                      window.confirm(
                        "仅用于插座永久损坏。结束本次未决操作并解除与「" +
                          p.machineName +
                          "」的绑定？系统将停止尝试恢复供电，主机电源状态仍需查实。",
                      )
                    )
                      void run("正在结束", () =>
                        inventory.abandonPlug(
                          p.peripheralId,
                          p.bindingId!,
                          p.pendingOperationId!,
                        ),
                      );
                  }}
                >
                  结束未决操作并解绑
                </button>
              ) : (
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => {
                    if (
                      window.confirm(
                        "移除「" +
                          p.name +
                          "」和保存的令牌" +
                          (p.machineId
                            ? "，同时解除与「" + p.machineName + "」的绑定"
                            : "") +
                          "？不会切换电源。",
                      )
                    )
                      void run("正在移除", () =>
                        inventory.removePlug(p.peripheralId, p.bindingId),
                      );
                  }}
                >
                  反注册
                </button>
              )}
            </div>
          </article>
        ))}
        <div className="profile-heading">
          <h3>发现设备</h3>
          <button
            type="button"
            className="secondary-button"
            disabled={!settings.data || invalid}
            onClick={() => void search()}
          >
            {draft === undefined ? "扫描发现" : "保存并扫描"}
          </button>
        </div>
        {settings.data && (
          <>
            <div className="profile-heading">
              <span>
                扫描网段 ·{" "}
                {draft !== undefined || settings.data.subnets
                  ? "自定义"
                  : "自动"}
              </span>
              {draft !== undefined ? (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setDraft(undefined)}
                >
                  取消
                </button>
              ) : (
                settings.data.subnets && (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() =>
                      void run("正在恢复自动网段", () => saveScope(null))
                    }
                  >
                    恢复自动
                  </button>
                )
              )}
            </div>
            <div className="host-configuration-field">
              <input
                aria-label="扫描网段"
                value={draft ?? settings.data.effectiveSubnets.join(", ")}
                placeholder="例如 192.168.1.0/24"
                aria-invalid={invalid}
                onChange={(e) => {
                  setDraft(e.target.value);
                  results(undefined);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") setDraft(undefined);
                  if (e.key === "Enter" && parsed)
                    void run("正在保存网段", () => saveScope(parsed));
                }}
              />
              {draft !== undefined && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!parsed}
                  onClick={() =>
                    parsed && void run("正在保存网段", () => saveScope(parsed))
                  }
                >
                  保存
                </button>
              )}
            </div>
            {invalid ? (
              <p role="alert" className="error-inline">
                请输入 IPv4 网段，例如 192.168.1.0/24，前缀长度为 1 至 30。
              </p>
            ) : (
              <small>
                {siteId === "local" ? "Controller" : "站点设备"} 检测到的网段为{" "}
                {settings.data.detectedSubnets.join("、") || "无"}
                。多个网段用逗号分隔。
              </small>
            )}
            {draft === undefined && settings.data.routedSubnets.length > 0 && (
              <small>
                {settings.data.routedSubnets.join("、")} 未匹配直连网卡。
                {siteId === "local"
                  ? "需要可用路由或同网段设备代发。"
                  : "需要同网段设备代发。"}
              </small>
            )}
          </>
        )}
        {settings.error && <p role="alert">{settings.error}</p>}
        <div className="host-configuration-field">
          <input
            aria-label="指定插座 IP"
            placeholder="可选，输入 IP 定向查找"
            value={ip}
            onChange={(e) => setIp(e.target.value.trim())}
          />
          <button
            type="button"
            className="secondary-button"
            disabled={!ip}
            onClick={() => void search(ip)}
          >
            查找
          </button>
        </div>
        {scan && !candidates?.length && (
          <p className="muted">
            {!scan.paths
              ? "没有收到可用的局域网响应"
              : scan.candidates.length
                ? "发现的设备已登记"
                : "未发现设备，可手动登记"}
          </p>
        )}
        {candidates?.map((c) => (
          <article className="plug-record" key={c.provider + ":" + c.deviceId}>
            <div className="profile-heading">
              <strong>
                {provider(c.provider)?.name ?? c.provider} · {c.deviceId}
              </strong>
              <button
                type="button"
                className="secondary-button"
                onClick={() =>
                  edit({
                    ...manual,
                    provider: c.provider,
                    deviceId: c.deviceId,
                    address: c.address,
                  })
                }
              >
                登记
              </button>
            </div>
            <small>
              {c.address} · {c.sources.join("、")}
            </small>
          </article>
        ))}
        {form && (
          <form
            key={form.id ?? form.provider + ":" + form.deviceId + "-new"}
            onSubmit={(e) => {
              e.preventDefault();
              const values = new FormData(e.currentTarget);
              const value = (key: string) =>
                String(values.get(key) ?? "").trim();
              const name = value("name"),
                address = value("address"),
                token = value("token");
              const update = {
                ...(name && (!form.id || name !== form.name) ? { name } : {}),
                ...(address && (!form.id || address !== form.address)
                  ? { address }
                  : {}),
                ...(token ? { token } : {}),
              };
              void run("正在核验", () =>
                form.id
                  ? inventory.editPlug(form.id, update)
                  : inventory.registerPlug({
                      ...update,
                      siteId,
                      provider: form.provider,
                      deviceId: value("deviceId"),
                    }),
              );
            }}
          >
            <h3>{form.id ? "编辑插座" : "登记插座"}</h3>
            {!form.id && providers.length > 1 && (
              <label>
                品牌
                <select
                  value={form.provider}
                  onChange={(e) =>
                    edit({ ...manual, provider: e.target.value })
                  }
                >
                  {providers.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              设备 ID
              <input
                name="deviceId"
                required
                maxLength={128}
                readOnly={!!form.id}
                defaultValue={form.deviceId}
              />
            </label>
            <label>
              名称
              <input
                name="name"
                placeholder="默认使用品牌和设备 ID 尾号"
                maxLength={128}
                defaultValue={form.name}
              />
            </label>
            <label>
              插座 IP
              <input
                name="address"
                placeholder="可自动发现"
                defaultValue={form.address}
              />
            </label>
            {activeProvider?.credential && (
              <label>
                访问令牌
                <input
                  name="token"
                  autoComplete="off"
                  type="password"
                  placeholder={
                    form.id
                      ? "留空保留原令牌"
                      : "可稍后补充，" + activeProvider.credential.hint
                  }
                />
              </label>
            )}
            <div className="workbench-toolbar">
              <button type="submit" className="secondary-button">
                保存
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => edit(undefined)}
              >
                取消
              </button>
            </div>
          </form>
        )}
        {provider("xiaomi") && (
          <details>
            <summary>从米家或 Mac 钥匙串导入</summary>
            <p>
              在本机的 Hitchlet 仓库运行{" "}
              <code>python3 scripts/import-smart-plugs.py</code>
              ，选择来源并确认插座。导入完成后列表会自动刷新。
            </p>
          </details>
        )}
      </fieldset>
      {busy && <p role="status">{busy}…</p>}
      {(error || list.error) && <p role="alert">{error || list.error}</p>}
    </section>
  );
}
export function PlugSelector({
  inventory,
  machineId,
  disabled,
  onChange,
}: {
  inventory: Inventory;
  machineId: string;
  disabled: boolean;
  onChange: () => Promise<void>;
}) {
  const load = React.useCallback(
    () => inventory.smartPlugs(machineId),
    [inventory, machineId],
  );
  const list = useManagementRead(load);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [manage, open] = React.useState(false);
  const dialog = React.useRef<HTMLDialogElement>(null);
  React.useEffect(() => {
    if (manage) dialog.current?.showModal();
  }, [manage]);
  const bound = list.data?.plugs.find((p) => p.machineId === machineId);
  async function select(peripheralId: string) {
    if (!list.data || busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      list.acceptSnapshot(
        await inventory.bindPlug(machineId, {
          peripheralId: peripheralId || null,
          expectedBindingId: list.data.bindingId,
        }),
      );
      await onChange();
    } catch (e) {
      setError(managementError(e));
      await list.refresh();
    } finally {
      setBusy(false);
    }
  }
  if (
    (!list.data && !list.error) ||
    (list.data && !list.data.canChange && !bound)
  )
    return null;
  return (
    <div className="plug-selector">
      <div className="host-configuration-field">
        <label>
          智能插座
          <select
            title={bound?.name}
            value={bound?.peripheralId ?? ""}
            disabled={disabled || busy || !list.data?.canChange}
            onChange={(e) => void select(e.target.value)}
          >
            <option value="">无</option>
            {list.data?.plugs
              .filter((p) => p.selectable)
              .map((p) => (
                <option key={p.peripheralId} value={p.peripheralId}>
                  {p.name} · {p.deviceId.slice(-4)} ·{" "}
                  {status(p, list.data?.providers)}
                </option>
              ))}
          </select>
        </label>
      </div>
      {bound?.pendingOperationId && <p>供电操作尚未结束，暂时保留当前绑定。</p>}
      {bound && (
        <p className="muted">
          {status(bound, list.data?.providers)}
          {bound.watts !== null ? " · " + bound.watts + " W" : ""}
        </p>
      )}
      {!bound && !list.data?.plugs.some((p) => p.selectable) && (
        <button
          type="button"
          className="secondary-button"
          onClick={() => open(true)}
        >
          去私有云登记
        </button>
      )}
      {manage && (
        <dialog
          ref={dialog}
          className="plug-manager"
          aria-label="私有云 · 外围设备"
          onClose={() => {
            open(false);
            void list.refresh();
          }}
        >
          <div className="profile-heading">
            <h3>私有云 · 外围设备</h3>
            <button
              type="button"
              className="secondary-button"
              onClick={() => dialog.current?.close()}
            >
              返回主机配置
            </button>
          </div>
          <SmartPlugs inventory={inventory} disabled={disabled} />
        </dialog>
      )}
      {(error || list.error) && <p role="alert">{error || list.error}</p>}
    </div>
  );
}
