import React from "react";
import {
  ManagedNetworkReferenceSchema,
  ProjectServicesSchema,
  type AuthorizedCatalog,
  type ProjectService,
  type HitchletClient,
  type ManagedNetworkSelection,
} from "@hitchlet/sdk";
import { useManagementRead } from "./ManagementUI.js";

function networkIdFromInput(text: string): string {
  const value = text.trim();
  if (!URL.canParse(value)) return value;
  const link = new URL(value);
  const ids = link.searchParams.getAll("networkId");
  return link.origin === window.location.origin && ids.length === 1
    ? ids[0]!
    : "";
}

/** Match each published VM variant to a node authorized for the same OS. */
export function vmProjectTargets(
  catalog: AuthorizedCatalog | null,
  platforms: AuthorizedCatalog["versions"][number]["platforms"] | undefined,
  target: {
    nodeId?: string;
    machineId?: string;
    architecture?: string;
    guestOs?: string;
  },
) {
  if (!catalog || !platforms?.length) return;
  const matches = (os: "linux" | "macos", ids?: string[]) => {
    if (!ids?.length || (target.guestOs && target.guestOs !== os)) return false;
    const enabled = new Set(ids);
    return catalog.nodes.some(
      (node) =>
        enabled.has(node.id) &&
        node.admission === "enabled" &&
        (target.nodeId === undefined || node.id === target.nodeId) &&
        (!target.machineId || node.machineId === target.machineId) &&
        (!target.architecture || node.architecture === target.architecture) &&
        platforms.some(
          (platform) =>
            platform.kind === "vm" &&
            platform.guestOs === os &&
            platform.architecture === node.architecture,
        ),
    );
  };
  return {
    linux: matches("linux", catalog.linuxVmNetworkNodes),
    macos: matches("macos", catalog.macosVmNetworkNodes),
  };
}

/** Keep the project choice separate from the profile in both acquisition forms. */
export function useProjectNetwork(
  catalog: AuthorizedCatalog | null,
  vmOnly: boolean,
  linkedId: string | null | undefined,
  profileId: string,
  guestTarget: ReturnType<typeof vmProjectTargets>,
) {
  const networks = catalog?.managedNetworks;
  const selected = profileId || catalog?.defaultNetworkProfileId;
  const profile = catalog?.networks.find(({ id }) => id === selected)?.project;
  const macos = guestTarget?.macos ? profile?.macosVm : undefined;
  const guestEnabled =
    !!macos || (guestTarget?.linux && profile?.linuxVm !== false);
  const servicesEnabled =
    macos?.services ||
    (!vmOnly && (profile?.services ?? catalog?.projectServices));
  const guidance = profile?.designatedExit ? (
    <p>所选网络使用指定出口，目前仅支持无需登录的 Linux 容器。</p>
  ) : vmOnly &&
    !guestEnabled &&
    profile?.linuxVm === false &&
    !profile.macosVm ? (
    <p>所选网络暂不支持虚拟机加入项目。</p>
  ) : null;
  const [choice, setChoice] = React.useState(linkedId == null ? "" : "link");
  const [link, setLink] = React.useState(linkedId ?? "");
  const [name, setName] = React.useState("");
  const [keep, setKeep] = React.useState(false);
  const [rows, setRows] = React.useState<
    { protocol: ProjectService["protocol"]; port: string; alias: string }[]
  >([]);
  const active = servicesEnabled && !(choice === "new" && keep);
  const parsed = rows.length
    ? ProjectServicesSchema.safeParse(
        rows.map((row) => ({
          protocol: row.protocol,
          port: Number(row.port),
          ...(row.alias.trim() ? { alias: row.alias.trim() } : {}),
        })),
      )
    : undefined;
  const invalidServices = !!parsed && (!active || !parsed.success);
  const services = active && parsed?.success ? parsed.data : undefined;
  const serviceFields = (active || rows.length > 0) && (
    <details>
      <summary>
        项目服务{rows.length ? " · " + rows.length : "（可选）"}
      </summary>
      <p>
        登记工作区内已监听的服务，仅供本项目访问。别名重复时仍可用工作区域名。
      </p>
      {rows.map((row, index) => {
        const update = (next: Partial<typeof row>) =>
          setRows((prev) =>
            prev.map((old, i) => (i === index ? { ...old, ...next } : old)),
          );
        return (
          <div key={index} className="workbench-actions">
            <label>
              协议
              <select
                aria-label={"服务协议 " + (index + 1)}
                value={row.protocol}
                onChange={(e) =>
                  update({
                    protocol: e.target.value as ProjectService["protocol"],
                  })
                }
              >
                {["http", "https", "tcp", "udp"].map((protocol) => (
                  <option key={protocol} value={protocol}>
                    {protocol.toUpperCase()}
                  </option>
                ))}
              </select>
            </label>
            <label>
              端口
              <input
                type="number"
                aria-label={"服务端口 " + (index + 1)}
                min={1}
                max={65535}
                required
                value={row.port}
                onChange={(e) => update({ port: e.target.value })}
              />
            </label>
            <label>
              别名（可选）
              <input
                aria-label={"服务别名 " + (index + 1)}
                maxLength={63}
                value={row.alias}
                onChange={(e) => update({ alias: e.target.value })}
              />
            </label>
            <button
              type="button"
              className="quiet-button"
              onClick={() =>
                setRows((prev) => prev.filter((_, i) => i !== index))
              }
            >
              移除服务
            </button>
          </div>
        );
      })}
      {active && rows.length < 32 && (
        <button
          type="button"
          className="quiet-button"
          onClick={() =>
            setRows((prev) => [
              ...prev,
              { protocol: "http", port: "80", alias: "" },
            ])
          }
        >
          添加项目服务
        </button>
      )}
      {invalidServices && (
        <p role="alert">
          {active
            ? "请使用有效且不重复的协议与端口组合。别名以小写字母开头，仅含小写字母、数字和中间短横线，不能以 w- 开头。"
            : "此处不支持项目服务，请选择支持发布服务的临时项目网络或移除服务。"}
        </p>
      )}
    </details>
  );
  if (vmOnly && !guestEnabled) {
    return {
      selection: undefined,
      services: undefined,
      blocked: choice !== "" || invalidServices,
      fields: (
        <>
          {guidance}
          {choice ? (
            <div role="alert">
              当前虚拟机暂不支持项目网络。请选择支持项目网络的环境，或清除项目网络选择。
              <button type="button" onClick={() => setChoice("")}>
                清除项目网络选择
              </button>
            </div>
          ) : null}
          {serviceFields}
        </>
      ),
    };
  }
  const eligible = vmOnly
    ? networks?.filter(
        (item) =>
          item.shareable &&
          !item.containerOnly &&
          item.lifetime === "while_in_use",
      )
    : networks;
  const joining = choice !== "" && choice !== "new";
  const networkId = choice === "link" ? networkIdFromInput(link) : choice;
  const invalid =
    joining && !ManagedNetworkReferenceSchema.safeParse({ networkId }).success;
  const selection: ManagedNetworkSelection | undefined = joining
    ? { mode: "join", networkId }
    : choice === "new"
      ? {
          mode: "new",
          name: name.trim(),
          lifetime: keep ? "persistent" : "while_in_use",
        }
      : undefined;
  const missingChoice =
    joining &&
    choice !== "link" &&
    !eligible?.some((item) => item.id === choice && item.state === "open");
  const unavailable = (!!selection && !networks) || missingChoice;
  const containerOnly =
    vmOnly &&
    joining &&
    networks?.some((item) => item.id === networkId && item.containerOnly);
  const incompatible = vmOnly && choice === "new" && keep;
  const blocked =
    invalid ||
    unavailable ||
    !!containerOnly ||
    incompatible ||
    (choice === "new" && !name.trim());
  const fields =
    networks || selection ? (
      <>
        {guidance}
        <label>
          项目网络
          <select
            aria-label="项目网络"
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
          >
            <option value="">
              {networks && !vmOnly
                ? "自动（支持时新建容器项目网）"
                : "使用环境默认设置"}
            </option>
            <option value="new">新建并命名</option>
            <option value="link">通过分享链接或 ID 加入</option>
            {missingChoice && (
              <option value={choice}>
                原网络已不可选 · {choice.slice(0, 8)}
              </option>
            )}
            {eligible
              ?.filter((item) => item.state === "open")
              .map((item) => (
                <option key={item.id} value={item.id}>
                  加入 {item.name} · {item.id.slice(0, 8)}
                </option>
              ))}
          </select>
        </label>
        {choice === "link" && (
          <label>
            分享链接或网络 ID
            <input
              required
              aria-label="分享链接或网络 ID"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
          </label>
        )}
        {choice === "new" && (
          <>
            <label>
              网络名称
              <input
                required
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label>
              网络保留
              <select
                value={keep ? "persistent" : "while_in_use"}
                onChange={(e) => setKeep(e.target.value === "persistent")}
              >
                <option value="while_in_use">最后一个成员归还后关闭</option>
                {(!vmOnly || keep) && (
                  <option disabled={vmOnly} value="persistent">
                    保留给本人后续环境
                  </option>
                )}
              </select>
            </label>
          </>
        )}
        {vmOnly && macos?.services && !choice && rows.length > 0 && (
          <p>发布项目服务时将自动创建临时项目网络，最后一个成员归还后关闭。</p>
        )}
        {serviceFields}
        {containerOnly ? (
          <p role="alert">
            这个项目网络仅支持容器。请为虚拟机选择其他项目网络。
          </p>
        ) : incompatible ? (
          <p role="alert">
            此虚拟机仅支持临时项目网络。请选择最后一个成员归还后关闭。
          </p>
        ) : invalid ? (
          <p role="alert">请填写本站的分享链接或完整网络 ID。</p>
        ) : unavailable ? (
          <p role="status">当前未能读取项目网络，请核对网络权限或稍后重试。</p>
        ) : null}
      </>
    ) : (
      guidance
    );
  return { selection, services, blocked: blocked || invalidServices, fields };
}

function ProjectAddress({ value }: { value: string }) {
  const [result, setResult] = React.useState<"idle" | "copied" | "manual">(
    "idle",
  );
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setResult("copied");
    } catch {
      setResult("manual");
    }
  };
  return (
    <span>
      <code style={{ overflowWrap: "anywhere" }}>{value}</code>{" "}
      <button
        className="quiet-button"
        type="button"
        aria-label={"复制 " + value}
        onClick={() => void copy()}
      >
        复制地址
      </button>
      {result === "copied" && <span role="status">已复制地址</span>}
      {result === "manual" && (
        <input
          aria-label="手动复制地址"
          readOnly
          value={value}
          onFocus={(event) => event.target.select()}
        />
      )}
    </span>
  );
}

/** Only advertise an active network that the user's catalog identifies as shareable. */
export function TicketNetwork({
  client,
  networkId,
}: {
  client: HitchletClient;
  networkId: string;
}) {
  const load = React.useCallback(() => client.catalog(), [client]);
  const catalog = useManagementRead(load);
  const network = catalog.data?.managedNetworks?.find(
    (n) => n.id === networkId && n.state === "open",
  );
  const synchronizing =
    network?.directory?.developer === "pending" ||
    network?.directory?.members.some((m) => m.deviceAccess === "pending");
  const refresh = catalog.refresh;
  React.useEffect(() => {
    if (!synchronizing || catalog.error) return;
    // Give an initial handshake a few quick retries. The normal catalog poll covers offline devices.
    const timers = [750, 2250, 5250].map((delay) =>
      window.setTimeout(() => void refresh(), delay),
    );
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [synchronizing, catalog.error, refresh]);
  const [copyState, setCopyState] = React.useState<
    "idle" | "copied" | "manual"
  >("idle");
  const href = new URL("/", window.location.origin);
  href.searchParams.set("networkId", networkId);

  async function copy() {
    try {
      await navigator.clipboard.writeText(href.href);
      setCopyState("copied");
    } catch {
      setCopyState("manual");
    }
  }
  return (
    <div className="workbench-actions">
      <span>项目网络 · {network?.name ?? networkId}</span>
      {network?.shareable &&
        network.lifetime === "while_in_use" &&
        !catalog.error && (
          <>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void copy()}
            >
              复制项目网络链接
            </button>
            {copyState !== "idle" && (
              <span role="status">
                {copyState === "manual"
                  ? "请手动复制项目网络链接"
                  : "已复制项目网络链接"}
              </span>
            )}
            {copyState === "manual" && (
              <input
                aria-label="项目网络链接"
                value={href.href}
                readOnly
                onFocus={(event) => event.target.select()}
              />
            )}
          </>
        )}
      {network?.directory && !catalog.error && (
        <section aria-label="项目服务目录">
          <h4>项目服务目录</h4>
          <p>以下为已交付工作区声明的服务，实际可用时间取决于应用启动进度。</p>
          {network.directory.developer === "assigned" && (
            <p>本人已登记的开发机已获项目访问权限。</p>
          )}
          {network.directory.developer === "pending" && (
            <p>等待已登记的开发机接入。</p>
          )}
          {network.directory.members.map((member) => (
            <div key={member.hostname}>
              <span>{member.own ? "我的工作区" : "项目成员"}</span>{" "}
              <ProjectAddress value={member.hostname} />
              {member.deviceAccess && (
                <span role="status">
                  {member.deviceAccess === "confirmed"
                    ? "开发机已接通"
                    : "开发机正在同步项目地址"}
                </span>
              )}
              {member.services.map((s) => {
                const host =
                  s.alias && !s.aliasConflict
                    ? s.alias +
                      member.hostname.slice(member.hostname.indexOf("."))
                    : member.hostname;
                return (
                  <div key={s.protocol + ":" + s.port}>
                    <ProjectAddress
                      key={host}
                      value={s.protocol + "://" + host + ":" + s.port}
                    />
                    {s.aliasConflict && (
                      <span> · 别名 {s.alias} 已使用，改用工作区域名</span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          <button
            type="button"
            className="quiet-button"
            onClick={() => void catalog.refresh()}
          >
            刷新项目服务
          </button>
        </section>
      )}
    </div>
  );
}
