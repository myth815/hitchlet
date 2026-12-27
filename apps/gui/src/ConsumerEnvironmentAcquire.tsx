import React from "react";
import {
  EnvironmentAcquireRequestSchema,
  type CapabilityQuery,
  type EnvironmentAcquireRequest,
  type HitchletClient,
  type StorageRequest,
} from "@hitchlet/sdk";
import { reasonLabel } from "./format.js";
import { managementError, useManagementRead } from "./ManagementUI.js";

const resourceFields = [
  ["cpuMillis", "CPU (mCPU)"],
  ["memoryMiB", "内存 (MiB)"],
  ["scratchMiB", "临时盘 (MiB)"],
] as const;

type Resources = NonNullable<EnvironmentAcquireRequest["resources"]>;
type ResourceKey = keyof Resources;
type Tags = Record<"all" | "any" | "none", string>;

function makeQuery(fields: Tags): CapabilityQuery | undefined {
  const groups = (["all", "any", "none"] as const).flatMap((op) => {
    const queries = fields[op]
      .split(/[\s,，]+/u)
      .filter(Boolean)
      .map((tag): CapabilityQuery => ({ op: "tag", tag }));
    return queries.length ? [{ op, queries }] : [];
  });
  return groups.length ? { op: "all", queries: groups } : undefined;
}

export function ConsumerEnvironmentAcquire({
  client,
  hasTicketWrite,
  canOperate,
  busy,
  blocked,
  onAcquire,
}: {
  client: HitchletClient;
  hasTicketWrite: boolean;
  canOperate: boolean;
  busy: boolean;
  blocked: boolean;
  onAcquire: (request: EnvironmentAcquireRequest) => void;
}) {
  const load = React.useCallback(() => client.catalog(), [client]);
  const catalog = useManagementRead(load);
  const [mode, setMode] = React.useState<"requirements" | "image">(
    "requirements",
  );
  const [os, setOs] = React.useState<"linux" | "windows" | "macos">("linux");
  const [versionId, setVersion] = React.useState("");
  const [manual, setManual] = React.useState(false);
  const [engine, setEngine] = React.useState("");
  const [tags, setTags] = React.useState<Tags>({ all: "", any: "", none: "" });
  const [resources, setResources] = React.useState<Resources>({});
  const [workspace, setWorkspace] = React.useState("");
  const [network, setNetwork] = React.useState("");
  const [networkName, setNetworkName] = React.useState("");
  const [networkLifetime, setNetworkLifetime] = React.useState<
    "while_in_use" | "persistent"
  >("while_in_use");
  const [access, setAccess] = React.useState<
    "" | "ssh" | "vnc" | "rdp" | "none"
  >("");
  const [ttl, setTtl] = React.useState("");
  const [toolDisk, setToolDisk] = React.useState("");
  const [data, setData] = React.useState<StorageRequest[]>([]);
  const [error, setError] = React.useState("");
  const [preview, setPreview] = React.useState<Awaited<
    ReturnType<HitchletClient["preview"]>
  > | null>(null);
  const [previewing, setPreviewing] = React.useState(false);

  const selected = catalog.data?.versions.find(
    (version) => version.id === versionId,
  );
  const windows =
    mode === "requirements"
      ? os === "windows"
      : selected?.platforms.some(
          ({ kind, guestOs }) => kind === "vm" && guestOs === "windows",
        );
  const capable = makeQuery(tags);
  const managed = catalog.data?.managedNetworks;
  const networkSelection: EnvironmentAcquireRequest["network"] =
    network === "new" && managed
      ? { mode: "new", name: networkName.trim(), lifetime: networkLifetime }
      : network.startsWith("join:") && managed
        ? { mode: "join", networkId: network.slice("join:".length) }
        : network
          ? { profileId: network }
          : undefined;
  const workspacePlatforms =
    mode === "requirements"
      ? [os]
      : (selected?.platforms
          .filter(({ kind, guestOs }) =>
            guestOs === "linux" ? kind === "container" : kind === "vm",
          )
          .map(({ guestOs }) => guestOs) ?? []);
  const options = catalog.data?.workspaces;
  const workspaces = options
    ? {
        templates: options.templates.filter(({ platforms }) =>
          (platforms ?? ["linux"]).some((platform) =>
            workspacePlatforms.includes(platform),
          ),
        ),
        saved: options.saved.filter(({ platform }) =>
          workspacePlatforms.includes(platform ?? "linux"),
        ),
      }
    : undefined;
  const workSelection: EnvironmentAcquireRequest["workspace"] =
    workspaces?.templates.some(
      ({ versionId }) => workspace === "new:" + versionId,
    )
      ? { mode: "new", versionId: workspace.slice(4) }
      : workspaces?.saved.some(({ id }) => workspace === "restore:" + id)
        ? { mode: "restore", workspaceId: workspace.slice(8) }
        : undefined;
  const request: EnvironmentAcquireRequest = {
    environment: mode === "image" ? { mode, versionId } : { mode, os },
    ...(manual ? { placement: { engineId: engine } } : {}),
    ...(capable ? { capabilityQuery: capable } : {}),
    ...(Object.values(resources).some(Boolean) ? { resources } : {}),
    ...(networkSelection ? { network: networkSelection } : {}),
    ...(workSelection ? { workspace: workSelection } : {}),
    ...(access ? { access: { protocol: access } } : {}),
    ...(ttl ? { lease: { requestedSeconds: Number(ttl) } } : {}),
    ...(windows && toolDisk.trim()
      ? { toolDisk: { mode: "read_only", digest: toolDisk.trim() } }
      : {}),
    ...(data.length ? { storage: data } : {}),
  };
  const fingerprint = JSON.stringify(request);
  const current = React.useRef(fingerprint);
  current.current = fingerprint;
  React.useEffect(() => {
    setPreview(null);
    setError("");
  }, [fingerprint]);
  const submitDisabled = !hasTicketWrite || !canOperate || busy || blocked;

  function validated() {
    const parsed = EnvironmentAcquireRequestSchema.safeParse(request);
    if (parsed.success) return parsed.data;
    setError(
      "请检查已填写的申请选项。最小值、精确值和硬上限须一致，标签使用点分层级名称。",
    );
    return undefined;
  }

  async function check() {
    const input = validated();
    if (!input) return;
    setPreviewing(true);
    setError("");
    try {
      const result = await client.preview(input);
      if (current.current === fingerprint) setPreview(result);
    } catch (failure) {
      if (current.current === fingerprint)
        setError(managementError(failure, true));
    } finally {
      setPreviewing(false);
    }
  }

  function setAmount(
    key: ResourceKey,
    field: "minimum" | "exact" | "maximum",
    raw: string,
  ) {
    setResources((previous) => {
      const next: NonNullable<Resources[ResourceKey]> = { ...previous[key] };
      if (raw) next[field] = Number(raw);
      else delete next[field];
      return {
        ...previous,
        [key]: Object.keys(next).length ? next : undefined,
      };
    });
  }

  function updateData(index: number, mount: StorageRequest) {
    setData((current) =>
      current.map((item, position) => (position === index ? mount : item)),
    );
  }

  return (
    <section className="acquire-section">
      <h2>申请计算环境</h2>
      {!hasTicketWrite ? (
        <p role="status">当前身份没有 Ticket 写权限。</p>
      ) : !canOperate ? (
        <p role="status">控制器暂不可提交申请。</p>
      ) : null}
      <form
        className="acquire-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (submitDisabled) return;
          const input = validated();
          if (input) onAcquire(input);
        }}
      >
        <fieldset disabled={!hasTicketWrite}>
          <div className="admin-grid">
            <label>
              环境需求
              <select
                aria-label="环境需求"
                value={mode}
                onChange={(event) =>
                  setMode(
                    event.target.value === "image" ? "image" : "requirements",
                  )
                }
              >
                <option value="requirements">按系统匹配</option>
                <option value="image">指定镜像版本</option>
              </select>
            </label>
            {mode === "requirements" ? (
              <label>
                操作系统
                <select
                  aria-label="操作系统"
                  value={os}
                  onChange={(event) => setOs(event.target.value as typeof os)}
                >
                  <option value="linux">Linux</option>
                  <option value="windows">Windows</option>
                  <option value="macos">macOS</option>
                </select>
              </label>
            ) : (
              <label>
                系统镜像
                <select
                  aria-label="系统镜像"
                  required
                  value={versionId}
                  onChange={(event) => setVersion(event.target.value)}
                >
                  <option value="">选择版本</option>
                  {catalog.data?.versions.map((version) => (
                    <option key={version.id} value={version.id}>
                      {version.imageName} / {version.version}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              分配方式
              <select
                value={manual ? "manual" : "auto"}
                onChange={(event) => setManual(event.target.value === "manual")}
              >
                <option value="auto">自动分配</option>
                <option value="manual">指定 Engine</option>
              </select>
            </label>
            {manual ? (
              <label>
                Engine
                <select
                  aria-label="Engine"
                  required
                  value={engine}
                  onChange={(event) => setEngine(event.target.value)}
                >
                  <option value="">选择 Engine</option>
                  {catalog.data?.nodes.map((node) => (
                    <option value={node.id} key={node.id}>
                      {node.machineName} / {node.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {workspaces &&
            (workspaces.templates.length > 0 || workspaces.saved.length > 0) ? (
              <label>
                工作盘
                <select
                  aria-label="工作盘"
                  value={workspace}
                  onChange={(event) => setWorkspace(event.target.value)}
                >
                  <option value="">使用环境默认目录</option>
                  {workspaces.templates.map(({ versionId: digest, name }) => (
                    <option key={digest} value={"new:" + digest}>
                      从母盘新建 · {name}
                    </option>
                  ))}
                  {workspaces.saved.map(({ id, versionId: digest }) => (
                    <option key={id} value={"restore:" + id}>
                      恢复 ·{" "}
                      {workspaces.templates.find(
                        (entry) => entry.versionId === digest,
                      )?.name ?? "已保存工作盘"}{" "}
                      · {id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
          {(mode === "image" || manual) && catalog.error ? (
            <button type="button" onClick={() => void catalog.refresh()}>
              重新读取可选环境
            </button>
          ) : null}
          <details>
            <summary>高级选项</summary>
            <div className="admin-grid">
              {(["all", "any", "none"] as const).map((op) => (
                <label key={op}>
                  {
                    {
                      all: "必须包含的能力标签",
                      any: "匹配任一能力标签",
                      none: "排除的能力标签",
                    }[op]
                  }
                  <input
                    value={tags[op]}
                    onChange={(event) =>
                      setTags({ ...tags, [op]: event.target.value })
                    }
                    placeholder="用空格分隔标签"
                  />
                </label>
              ))}
              {resourceFields.map(([key, label]) => (
                <fieldset className="resource-preference" key={key}>
                  <legend>{label}</legend>
                  {(["minimum", "exact", "maximum"] as const).map((field) => (
                    <label key={field}>
                      {
                        {
                          minimum: "最小值",
                          exact: "精确值",
                          maximum: "硬上限",
                        }[field]
                      }
                      <input
                        type="number"
                        min={key === "scratchMiB" ? 0 : 1}
                        value={resources[key]?.[field] ?? ""}
                        onChange={(event) =>
                          setAmount(key, field, event.target.value)
                        }
                      />
                    </label>
                  ))}
                </fieldset>
              ))}
              <label>
                网络
                <select
                  aria-label="网络"
                  value={network}
                  onChange={(event) => setNetwork(event.target.value)}
                >
                  <option value="">默认网络</option>
                  {managed ? <option value="new">新建网络</option> : null}
                  {managed?.map((item) => (
                    <option value={"join:" + item.id} key={item.id}>
                      加入 {item.name}
                    </option>
                  ))}
                  {catalog.data?.networks.map((profile) => (
                    <option value={profile.id} key={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </label>
              {network === "new" && managed ? (
                <>
                  <label>
                    网络名称
                    <input
                      required
                      value={networkName}
                      onChange={(event) => setNetworkName(event.target.value)}
                    />
                  </label>
                  <label>
                    网络保留
                    <select
                      value={networkLifetime}
                      onChange={(event) =>
                        setNetworkLifetime(
                          event.target.value === "persistent"
                            ? "persistent"
                            : "while_in_use",
                        )
                      }
                    >
                      <option value="while_in_use">
                        最后一个成员归还后关闭
                      </option>
                      <option value="persistent">保留给后续环境</option>
                    </select>
                  </label>
                </>
              ) : null}
              <label>
                访问方式
                <select
                  value={access}
                  onChange={(event) =>
                    setAccess(event.target.value as typeof access)
                  }
                >
                  <option value="">按环境选择</option>
                  <option value="ssh">SSH</option>
                  <option value="rdp">RDP</option>
                  <option value="vnc">VNC</option>
                  <option value="none">无需登录</option>
                </select>
              </label>
              <label>
                租期（秒）
                <input
                  type="number"
                  min="1"
                  value={ttl}
                  onChange={(event) => setTtl(event.target.value)}
                  placeholder="按环境策略"
                />
              </label>
              {windows ? (
                <label>
                  只读工具盘摘要
                  <input
                    value={toolDisk}
                    onChange={(event) => setToolDisk(event.target.value)}
                    placeholder="sha256:…"
                  />
                </label>
              ) : null}
            </div>
            {data.map((mount, index) => (
              <label key={index}>
                容器内数据目录
                <input
                  required
                  value={mount.mountPath}
                  onChange={(event) =>
                    updateData(index, {
                      ...mount,
                      mountPath: event.target.value,
                    })
                  }
                />
                <button
                  type="button"
                  onClick={() =>
                    setData((items) => items.filter((_, pos) => pos !== index))
                  }
                >
                  移除
                </button>
              </label>
            ))}
            {catalog.data?.storage.length ? (
              <label>
                添加授权数据
                <select
                  value=""
                  onChange={(event) => {
                    const profile = catalog.data?.storage.find(
                      (item) => item.id === event.target.value,
                    );
                    const subpath = profile?.allowedSubpaths[0];
                    const bindMode = profile?.allowedModes.includes("read_only")
                      ? "read_only"
                      : profile?.allowedModes[0];
                    if (profile && subpath && bindMode) {
                      setData((items) => [
                        ...items,
                        {
                          storageProfileId: profile.id,
                          authorizedSubpath: subpath,
                          mode: bindMode,
                          mountPath: `/workspace/data${items.length + 1}`,
                        },
                      ]);
                    }
                  }}
                >
                  <option value="">选择数据目录</option>
                  {catalog.data.storage.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <button
              type="button"
              disabled={previewing}
              onClick={() => void check()}
            >
              {previewing ? "正在检查…" : "查看当前可用性"}
            </button>
          </details>
          {error ? <p role="alert">{error}</p> : null}
          {preview ? (
            <p role="status">
              {preview.availability === "available"
                ? "当前有可用 Engine。"
                : "当前没有可立即交付的 Engine。"}
              {preview.reasons.map(reasonLabel).join("、")}
            </p>
          ) : null}
          <button
            type="submit"
            className="primary-button"
            disabled={submitDisabled}
          >
            提交申请
          </button>
        </fieldset>
      </form>
    </section>
  );
}
