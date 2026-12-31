import { useProjectNetwork } from "./ProjectNetwork.js";
import React from "react";
import { reasonLabel } from "./format.js";
import { ConsumerEnvironmentAcquire } from "./ConsumerEnvironmentAcquire.js";
import type {
  AcquireRequest,
  ExactAcquireRequest,
  HitchletClient,
  StorageRequest,
  RequiredCapability,
} from "@hitchlet/sdk";
import {
  Observation,
  managementError,
  ResourceFields,
  useManagementRead,
} from "./ManagementUI.js";

type EngineTarget =
  | { readonly nodeId: string; readonly kind: "container" | "vm" }
  | {
      readonly machineId: string;
      readonly kind: "container" | "vm";
      readonly architecture?: "amd64" | "arm64";
    };

type AcquireProps = {
  client: HitchletClient;
  hasTicketWrite: boolean;
  canOperate: boolean;
  busy: boolean;
  blocked: boolean;
  onAcquire: (request: AcquireRequest) => void;
  target?: EngineTarget;
  linkedId?: string | null;
};

export function AuthorizedAcquire(props: AcquireProps) {
  return props.target ? (
    <EngineSetupAcquire {...props} target={props.target} />
  ) : (
    <ConsumerEnvironmentAcquire {...props} />
  );
}

/** The installation workflow explicitly fixes a platform and certified artifact. */
function EngineSetupAcquire({
  client,
  hasTicketWrite,
  canOperate,
  busy,
  blocked,
  onAcquire,
  target,
  linkedId,
}: AcquireProps & { target: EngineTarget }) {
  const machine = target && "machineId" in target ? target : undefined;
  const nodeId = target && "nodeId" in target ? target.nodeId : undefined;
  const load = React.useCallback(() => client.catalog(), [client]),
    catalog = useManagementRead(load);
  const [versionId, setVersion] = React.useState(""),
    [kind, setKind] = React.useState<"container" | "vm">(
      target?.kind ?? "container",
    ),
    [network, setNetwork] = React.useState(""),
    [guestOs, setGuestOs] = React.useState<"" | "linux" | "windows" | "macos">(
      "",
    ),
    [resources, setResources] = React.useState({
      cpuMillis: 1000,
      memoryMiB: 1024,
      scratchMiB: 2048,
    }),
    [toolDiskMode, setToolDiskMode] = React.useState<
      "" | "read_only" | "differencing"
    >(""),
    [toolDiskDigest, setToolDiskDigest] = React.useState(""),
    [junctionPaths, setJunctionPaths] = React.useState(""),
    [ttl, setTtl] = React.useState(""),
    [node, setNode] = React.useState(nodeId ?? ""),
    [architecture, setArchitecture] = React.useState<"" | "amd64" | "arm64">(
      "",
    ),
    [hardScratch, setHardScratch] = React.useState(false),
    [withoutAccess, setWithoutAccess] = React.useState(false),
    [vnc, setVnc] = React.useState(false),
    [clientRef, setClientRef] = React.useState(""),
    [requiredCapabilities, setCapabilities] = React.useState<
      RequiredCapability[]
    >([]),
    [mounts, setMounts] = React.useState<StorageRequest[]>([]),
    [preview, setPreview] = React.useState<Awaited<
      ReturnType<HitchletClient["preview"]>
    > | null>(null),
    [error, setError] = React.useState(""),
    [previewing, setPreviewing] = React.useState(false);
  const versions = catalog.data?.versions
    .map((version) =>
      machine
        ? {
            ...version,
            platforms: version.platforms.filter(
              (platform) =>
                platform.kind === machine.kind &&
                (machine.kind === "vm" || platform.guestOs === "linux") &&
                (!machine.architecture ||
                  platform.architecture === machine.architecture),
            ),
          }
        : version,
    )
    .filter(
      (version) =>
        !target ||
        version.platforms.some((platform) => platform.kind === target.kind),
    );
  const selected = versions?.find((v) => v.id === versionId);
  const project = useProjectNetwork(
    catalog.data?.managedNetworks,
    kind === "vm",
    linkedId,
    catalog.data?.projectServices,
    !withoutAccess &&
      (!guestOs || guestOs === "linux") &&
      (!architecture || architecture === "arm64") &&
      !!selected?.platforms.some(
        (p) =>
          p.kind === "vm" &&
          p.guestOs === "linux" &&
          p.architecture === "arm64",
      ) &&
      !!catalog.data?.linuxVmNetworkNodes?.some((id) => !node || id === node),
  );
  const availableArchitectures =
    selected?.platforms
      .filter(
        (platform) =>
          platform.kind === kind && (!guestOs || platform.guestOs === guestOs),
      )
      .map((platform) => platform.architecture) ?? [];
  const availableGuestOs = [
    ...new Set(
      selected?.platforms
        .filter((p) => p.kind === kind)
        .map((p) => p.guestOs) ?? [],
    ),
  ];
  React.useEffect(() => {
    if (guestOs && !availableGuestOs.includes(guestOs)) setGuestOs("");
  }, [guestOs, availableGuestOs.join("|")]);
  React.useEffect(() => {
    if (architecture && !availableArchitectures.includes(architecture))
      setArchitecture("");
  }, [architecture, availableArchitectures.join("|")]);
  React.useEffect(() => {
    if (catalog.data) {
      const first = versions?.[0];
      if (!versionId && first) {
        const platform = target
          ? first.platforms.find((entry) => entry.kind === target.kind)
          : first.platforms[0];
        if (platform) {
          setVersion(first.id);
          setKind(platform.kind);
          setResources({
            cpuMillis: Math.max(platform.minimumResources.cpuMillis, 1),
            memoryMiB: Math.max(platform.minimumResources.memoryMiB, 1),
            scratchMiB: platform.minimumResources.scratchMiB,
          });
        }
      }
      if (!network && catalog.data.networks[0])
        setNetwork(catalog.data.networks[0].id);
    }
  }, [catalog.data, target, versionId, network]);
  const windowsToolDisk =
    kind === "vm" &&
    (!guestOs || guestOs === "windows") &&
    (!architecture || architecture === "amd64") &&
    selected?.platforms.some(
      (platform) =>
        platform.kind === "vm" &&
        platform.guestOs === "windows" &&
        platform.architecture === "amd64",
    );
  const junctions = junctionPaths
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const request: ExactAcquireRequest = {
    image: { versionId },
    kind,
    ...(guestOs && availableGuestOs.includes(guestOs) ? { guestOs } : {}),
    networkProfileId: network,
    ...(project.selection ? { network: project.selection } : {}),
    ...(project.services ? { projectServices: project.services } : {}),
    resources: {
      ...resources,
      ...(windowsToolDisk && toolDiskMode
        ? {
            toolDisk: {
              mode: toolDiskMode,
              digest: toolDiskDigest.trim(),
              ...(junctions.length ? { workspaceJunctions: junctions } : {}),
            },
          }
        : {}),
      scratchEnforcement: hardScratch ? "required" : "best_effort",
      isolation: kind === "vm" ? "virtual_machine" : "shared_kernel",
    },
    ...(ttl ? { lease: { requestedSeconds: Number(ttl) } } : {}),
    ...(withoutAccess
      ? { access: { protocol: "none" } }
      : vnc && kind === "container"
        ? { access: { protocol: "vnc" } }
        : {}),
    storage: mounts,
    locality: "local_only",
    ...(node ? { allowedNodeIds: [node] } : {}),
    ...(architecture && availableArchitectures.includes(architecture)
      ? { allowedArchitectures: [architecture as "amd64" | "arm64"] }
      : {}),
    requiredCapabilities,
    ...(clientRef.trim() ? { clientRef: clientRef.trim() } : {}),
  };
  const fingerprint = JSON.stringify(request);
  const currentFingerprint = React.useRef(fingerprint);
  currentFingerprint.current = fingerprint;
  React.useEffect(() => setPreview(null), [fingerprint]);
  const targetMissing = Boolean(
    nodeId &&
      catalog.data &&
      !catalog.data.nodes.some((entry) => entry.id === nodeId),
  );
  const editDisabled =
    !hasTicketWrite || !!catalog.error || !catalog.data || targetMissing;
  const submitDisabled =
    project.blocked || editDisabled || !canOperate || busy || blocked;
  const preflight = async () => {
    setPreviewing(true);
    setError("");
    try {
      const result = await client.preview(request);
      if (currentFingerprint.current === fingerprint) setPreview(result);
    } catch (error) {
      if (currentFingerprint.current === fingerprint)
        setError(`预检失败：${managementError(error, true)}`);
    } finally {
      setPreviewing(false);
    }
  };
  return (
    <section className="acquire-section">
      {!machine ? <h2>申请计算环境</h2> : null}
      <Observation at={catalog.at} error={catalog.error} />
      {targetMissing ? (
        <p role="status">
          当前授权目录没有这个运行节点。请核对节点资格和授权。
        </p>
      ) : null}
      <button onClick={() => void catalog.refresh()}>刷新授权目录</button>
      <p className="muted">
        {machine
          ? machine.kind === "vm"
            ? "在这台设备准备虚拟化引擎，随后提交虚拟机申请。"
            : "在这台设备安装或接入 Docker Engine，随后提交容器申请。"
          : "按授权镜像选择资源和租期；预检可选且不占用资源，提交时由服务端裁决并生成票据。"}
      </p>
      <details className="technical-details">
        <summary>资源限制与归还规则</summary>
        <p>
          Docker CPU 为配额，共享宿主内核；临时盘默认
          best_effort。离线后只能承诺恢复对账后的最终清理。浏览器关闭不会释放环境。
        </p>
      </details>
      <form
        className="acquire-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!submitDisabled && versionId && network) onAcquire(request);
        }}
      >
        <fieldset
          disabled={
            machine
              ? editDisabled || !canOperate || busy || blocked
              : editDisabled
          }
        >
          <div className="admin-grid">
            <label>
              授权镜像与不可变版本
              <select
                required
                value={versionId}
                onChange={(e) => {
                  setVersion(e.target.value);
                  const version = versions?.find(
                    (v) => v.id === e.target.value,
                  );
                  const platform = target
                    ? version?.platforms.find(
                        (entry) => entry.kind === target.kind,
                      )
                    : version?.platforms[0];
                  if (platform) {
                    const nextKind = platform.kind;
                    setKind(nextKind);
                    setResources({
                      ...platform.minimumResources,
                      cpuMillis: Math.max(
                        1,
                        platform.minimumResources.cpuMillis,
                      ),
                      memoryMiB: Math.max(
                        1,
                        platform.minimumResources.memoryMiB,
                      ),
                    });
                    if (nextKind === "vm") {
                      setMounts([]);
                      setHardScratch(false);
                    }
                  }
                }}
              >
                <option value="">选择已发布版本</option>
                {versions?.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.imageName} / {v.version} ·{" "}
                    {v.platforms
                      .map((p) => `${p.kind} ${p.guestOs} ${p.architecture}`)
                      .join(", ")}
                  </option>
                ))}
              </select>
            </label>
            <label>
              运行环境
              <select
                value={kind}
                disabled={target !== undefined}
                onChange={(e) => {
                  const next = e.target.value as "container" | "vm";
                  setKind(next);
                  const platform = selected?.platforms.find(
                    (p) => p.kind === next,
                  );
                  if (platform)
                    setResources({
                      ...platform.minimumResources,
                      cpuMillis: Math.max(
                        platform.minimumResources.cpuMillis,
                        1,
                      ),
                      memoryMiB: Math.max(
                        platform.minimumResources.memoryMiB,
                        1,
                      ),
                    });
                  if (next === "vm") {
                    setMounts([]);
                    setHardScratch(false);
                  }
                }}
              >
                {[...new Set(selected?.platforms.map((p) => p.kind) ?? [])].map(
                  (platformKind) => (
                    <option key={platformKind} value={platformKind}>
                      {platformKind}
                    </option>
                  ),
                )}
              </select>
            </label>
            <label>
              客体操作系统
              <select
                aria-label="客体操作系统"
                value={guestOs}
                onChange={(e) => setGuestOs(e.target.value as typeof guestOs)}
              >
                <option value="">镜像支持的任意 OS</option>
                {availableGuestOs.map((os) => (
                  <option key={os} value={os}>
                    {os}
                  </option>
                ))}
              </select>
            </label>
            <label>
              授权网络
              <select
                aria-label="网络"
                required
                value={network}
                onChange={(e) => setNetwork(e.target.value)}
              >
                <option value="">选择网络</option>
                {catalog.data?.networks.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} · revision {n.revision}
                  </option>
                ))}
              </select>
            </label>
            {project.fields}
          </div>
          {selected ? (
            <p>
              {selected.platforms
                .filter((p) => p.kind === kind)
                .map(
                  (p) =>
                    `${p.guestOs} ${p.architecture} 最低 ${p.minimumResources.cpuMillis}m / ${p.minimumResources.memoryMiB} MiB / ${p.minimumResources.scratchMiB} MiB scratch`,
                )
                .join("；")}
              。版本与 profiles 在受理时冻结，不随别名移动改变。
            </p>
          ) : (
            <p>没有匹配版本时请联系管理员发布并授权镜像。</p>
          )}
          <ResourceFields
            value={resources}
            onChange={setResources}
            cpuStep={kind === "vm" ? 1000 : 1}
          />
          {windowsToolDisk ? (
            <details>
              <summary>Windows 工具 VHDX</summary>
              <label>
                工具盘模式
                <select
                  aria-label="工具盘模式"
                  value={toolDiskMode}
                  onChange={(event) =>
                    setToolDiskMode(event.target.value as typeof toolDiskMode)
                  }
                >
                  <option value="">不挂载</option>
                  <option value="read_only">严格只读</option>
                  <option value="differencing">租约独立差分盘</option>
                </select>
              </label>
              {toolDiskMode ? (
                <>
                  <label>
                    工具盘摘要
                    <input
                      aria-label="工具盘摘要"
                      required
                      pattern="sha256:[a-f0-9]{64}"
                      placeholder="sha256:…"
                      value={toolDiskDigest}
                      onChange={(event) =>
                        setToolDiskDigest(event.target.value)
                      }
                    />
                  </label>
                  <label>
                    需要验证的工作区 Junction（可选，每行一个相对 U: 的目录）
                    <textarea
                      aria-label="工作区 Junction"
                      value={junctionPaths}
                      onChange={(event) => setJunctionPaths(event.target.value)}
                    />
                  </label>
                </>
              ) : null}
            </details>
          ) : null}
          {catalog.data ? (
            <p>
              消费者并发累计资源上限 {catalog.data.quota.maxResources.cpuMillis}
              m / {catalog.data.quota.maxResources.memoryMiB} MiB /{" "}
              {catalog.data.quota.maxResources.scratchMiB} MiB；活动{" "}
              {catalog.data.quota.maxActiveTickets === null
                ? "不限"
                : `${catalog.data.quota.maxActiveTickets} 票`}
              ，排队{" "}
              {catalog.data.quota.maxQueuedTickets === null
                ? "不限票数"
                : `${catalog.data.quota.maxQueuedTickets} 票`}
              ；TTL ≤ {catalog.data.quota.maxLeaseTtlSeconds} 秒，总寿命 ≤{" "}
              {catalog.data.quota.maxLifetimeSeconds}{" "}
              秒。预检不保证余量，原子预留时再次裁决。
            </p>
          ) : null}
          {kind === "vm" ? (
            <p>
              本票 Tart 网络模式由所选网络 Profile 固定。默认受信任
              NAT，不提供强网络隔离，可访问网络资源；选择 Softnet
              才实施来源与出口限制。持久挂载暂不支持，可用 SSH/SFTP
              传入和取回文件。
            </p>
          ) : null}
          <label>
            租期秒（可选）
            <input
              type="number"
              min="1"
              max={catalog.data?.quota.maxLeaseTtlSeconds}
              value={ttl}
              onChange={(e) => setTtl(e.target.value)}
            />
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              disabled={kind === "vm"}
              checked={hardScratch}
              onChange={(e) => setHardScratch(e.target.checked)}
            />
            要求临时盘硬限额（Tart VM 暂不支持）
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={withoutAccess}
              onChange={(event) => setWithoutAccess(event.target.checked)}
            />
            无需领取访问材料
          </label>
          {kind === "container" && !withoutAccess ? (
            <label className="check-row">
              <input
                type="checkbox"
                checked={vnc}
                onChange={(event) => setVnc(event.target.checked)}
              />
              VNC 图形桌面
            </label>
          ) : null}

          <details>
            <summary>必要的放置与能力约束</summary>
            <label>
              CPU 架构
              <select
                value={architecture}
                onChange={(e) =>
                  setArchitecture(e.target.value as "" | "amd64" | "arm64")
                }
              >
                <option value="">版本可用架构</option>
                {[
                  ...new Set(
                    selected?.platforms
                      .filter(
                        (p) =>
                          p.kind === kind &&
                          (!guestOs || p.guestOs === guestOs),
                      )
                      .map((p) => p.architecture) ?? [],
                  ),
                ].map((a) => (
                  <option key={a}>{a}</option>
                ))}
              </select>
            </label>
            {machine ? null : (
              <label>
                Node / Machine
                <select
                  value={node}
                  disabled={target !== undefined}
                  onChange={(e) => setNode(e.target.value)}
                >
                  <option value="">所有授权本地节点</option>
                  {catalog.data?.nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.machineName} / {n.name} · {n.architecture} ·{" "}
                      {n.admission}/{n.health}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(
              [
                "cpuHardLimit",
                "memoryHardLimit",
                "networkPolicyEnforcement",
                "scratchHardLimit",
                "offlineLeaseEnforcement",
              ] as const
            ).map((cap) => (
              <label className="check-row" key={cap}>
                <input
                  type="checkbox"
                  checked={requiredCapabilities.includes(cap)}
                  onChange={(e) =>
                    setCapabilities(
                      e.target.checked
                        ? [...requiredCapabilities, cap]
                        : requiredCapabilities.filter((c) => c !== cap),
                    )
                  }
                />
                {cap}
              </label>
            ))}
            <p>
              仅本地 Docker / Tart；required 能力必须由服务端持有 verified
              证据，不由本页选项认证。严格离线与未实测能力没有候选。
            </p>
          </details>
          <h3>可选授权存储</h3>
          <p>
            从允许引用选择相对子路径、模式和容器目标；Tart VM
            当前不支持挂载。不需要知道宿主 source 或 NAS 凭据。不挂载即可试租。
          </p>
          {mounts.map((mount, index) => {
            const profile = catalog.data?.storage.find(
              (s) => s.id === mount.storageProfileId,
            );
            return (
              <div className="admin-card" key={index}>
                <label>
                  授权存储
                  <select
                    value={mount.storageProfileId}
                    onChange={(e) => {
                      const p = catalog.data?.storage.find(
                        (s) => s.id === e.target.value,
                      );
                      if (p)
                        setMounts(
                          mounts.map((m, i) =>
                            i === index
                              ? {
                                  ...m,
                                  storageProfileId: p.id,
                                  authorizedSubpath: p.allowedSubpaths[0] ?? "",
                                  mode: p.allowedModes[0] ?? "read_only",
                                }
                              : m,
                          ),
                        );
                    }}
                  >
                    {catalog.data?.storage.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · revision {s.revision}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  允许前缀
                  <select
                    value={
                      profile?.allowedSubpaths.find(
                        (p) =>
                          mount.authorizedSubpath === p ||
                          mount.authorizedSubpath.startsWith(`${p}/`),
                      ) ?? ""
                    }
                    onChange={(e) =>
                      setMounts(
                        mounts.map((m, i) =>
                          i === index
                            ? { ...m, authorizedSubpath: e.target.value }
                            : m,
                        ),
                      )
                    }
                  >
                    {profile?.allowedSubpaths.map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </label>
                <label>
                  前缀内相对子路径
                  <input
                    required
                    value={mount.authorizedSubpath}
                    onChange={(e) =>
                      setMounts(
                        mounts.map((m, i) =>
                          i === index
                            ? { ...m, authorizedSubpath: e.target.value }
                            : m,
                        ),
                      )
                    }
                    placeholder="projects/team-a/task"
                  />
                </label>
                <label>
                  模式
                  <select
                    value={mount.mode}
                    onChange={(e) =>
                      setMounts(
                        mounts.map((m, i) =>
                          i === index
                            ? {
                                ...m,
                                mode: e.target.value as StorageRequest["mode"],
                              }
                            : m,
                        ),
                      )
                    }
                  >
                    {profile?.allowedModes.map((mode) => (
                      <option key={mode}>{mode}</option>
                    ))}
                  </select>
                </label>
                <label>
                  容器内目标
                  <input
                    required
                    value={mount.mountPath}
                    onChange={(e) =>
                      setMounts(
                        mounts.map((m, i) =>
                          i === index ? { ...m, mountPath: e.target.value } : m,
                        ),
                      )
                    }
                    placeholder="/workspace/data"
                  />
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setMounts(mounts.filter((_, i) => i !== index))
                  }
                >
                  移除此挂载
                </button>
              </div>
            );
          })}
          <button
            type="button"
            disabled={kind === "vm" || !catalog.data?.storage.length}
            onClick={() => {
              const p = catalog.data?.storage[0];
              if (p)
                setMounts([
                  ...mounts,
                  {
                    storageProfileId: p.id,
                    authorizedSubpath: p.allowedSubpaths[0] ?? "",
                    mode: p.allowedModes[0] ?? "read_only",
                    mountPath: `/workspace/data${mounts.length + 1}`,
                  },
                ]);
            }}
          >
            添加授权挂载
          </button>
          <label>
            自己的任务编号 clientRef（可选）
            <input
              value={clientRef}
              maxLength={200}
              onChange={(e) => setClientRef(e.target.value)}
            />
          </label>
          {machine ? null : (
            <button
              type="button"
              disabled={project.blocked || previewing || !versionId || !network}
              onClick={() => void preflight()}
            >
              {previewing ? "正在预检…" : "可行性预检（不预留）"}
            </button>
          )}
          {preview ? (
            <div className="explain-box">
              <b>
                当前满足资格的 Node：{preview.eligibleNodeIds.length}
                ；容量不保证
              </b>
              <p>
                {preview.availability === "unsupported"
                  ? "当前没有对应环境能力"
                  : preview.availability === "temporarily_unavailable"
                    ? "环境已支持，暂待容量或节点恢复"
                    : "当前环境可匹配"}
              </p>
              <p>{preview.reasons.map(reasonLabel).join("；")}</p>
              <p>
                预检服务端时间 {new Date(preview.observedAtMs).toLocaleString()}
                。这只是当前快照；提交时服务端会重新核对授权、能力与容量。
              </p>
            </div>
          ) : null}
          <button
            className="primary-button"
            disabled={submitDisabled || !versionId || !network}
          >
            {machine
              ? machine.kind === "vm"
                ? "提交虚拟机申请"
                : "提交容器申请"
              : "保存请求并申请 →"}
          </button>
        </fieldset>
      </form>
      {error ? <p role="alert">{error}</p> : null}
      {!machine && !hasTicketWrite ? (
        <p role="status">当前身份没有 Ticket 写权限。</p>
      ) : !canOperate ? (
        <p role="status">控制器暂不可提交申请。</p>
      ) : null}
    </section>
  );
}
