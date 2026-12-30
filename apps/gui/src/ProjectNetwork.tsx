import React from "react";
import {
  ManagedNetworkReferenceSchema,
  type HitchletClient,
  type ManagedNetworkSelection,
  type ManagedNetworkView,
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

/** Keep the project choice separate from the profile in both acquisition forms. */
export function useProjectNetwork(
  networks: readonly ManagedNetworkView[] | undefined,
  vmOnly: boolean,
  linkedId?: string | null,
) {
  const [choice, setChoice] = React.useState(linkedId == null ? "" : "link");
  const [link, setLink] = React.useState(linkedId ?? "");
  const [name, setName] = React.useState("");
  const [keep, setKeep] = React.useState(false);
  if (vmOnly) {
    return {
      selection: undefined,
      blocked: choice !== "",
      fields: choice ? (
        <div role="alert">
          虚拟机暂不支持项目网络。请改用容器，或清除项目网络选择后申请虚拟机。
          <button type="button" onClick={() => setChoice("")}>
            清除项目网络选择
          </button>
        </div>
      ) : null,
    };
  }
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
    !networks?.some((item) => item.id === choice && item.state === "open");
  const unavailable = (!!selection && !networks) || missingChoice;
  const blocked = invalid || unavailable || (choice === "new" && !name.trim());
  const fields =
    networks || selection ? (
      <>
        <label>
          项目网络
          <select
            aria-label="项目网络"
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
          >
            <option value="">
              {networks ? "自动（支持时新建容器项目网）" : "使用环境默认设置"}
            </option>
            <option value="new">新建并命名</option>
            <option value="link">通过分享链接或 ID 加入</option>
            {missingChoice && (
              <option value={choice}>
                原网络已不可选 · {choice.slice(0, 8)}
              </option>
            )}
            {networks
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
                <option value="persistent">保留给本人后续环境</option>
              </select>
            </label>
          </>
        )}
        {invalid ? (
          <p role="alert">请填写本站的分享链接或完整网络 ID。</p>
        ) : unavailable ? (
          <p role="status">当前未能读取项目网络，请核对网络权限或稍后重试。</p>
        ) : null}
      </>
    ) : null;
  return { selection, blocked, fields };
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
    </div>
  );
}
