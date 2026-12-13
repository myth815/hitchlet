import { useCallback, useEffect, type ReactNode } from "react";
import type {
  DockerContainerInspection,
  EnvironmentView,
  HitchletClient,
} from "@hitchlet/sdk";
import { capacity, dateLabel } from "./format.js";
import { useManagementRead } from "./ManagementUI.js";
import { OsFact, OsInformationSection } from "./OsInformationSection.js";
import {
  osFamilyLabels,
  resourceNodeStatusLabel,
} from "./resource-node-display.js";
import type { TopologyEntry } from "./resource-topology-model.js";

type Selection = Extract<TopologyEntry, { claimed: unknown }>;

const byteLimits = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2,
});
const networkModes = {
  isolated_bridge: "隔离桥接",
  isolated_vm: "隔离虚拟网络",
  trusted_nat: "NAT",
};

function ContainerDetails({
  containers,
  render,
}: {
  containers: readonly DockerContainerInspection[] | undefined;
  render: (container: DockerContainerInspection) => ReactNode;
}) {
  if (!containers || containers.length < 2) return null;
  return containers.map((item, index) => (
    <details
      key={item.member ?? index}
      className="workbench-inline-detail"
      open
    >
      <summary>{item.member ?? `容器 ${index + 1}`}</summary>
      <dl className="workbench-facts">{render(item)}</dl>
    </details>
  ));
}

function DockerHardware({ detail }: { detail: DockerContainerInspection }) {
  return (
    <>
      {detail.cpuMillis !== null ? (
        <OsFact label="CPU 上限">
          {byteLimits.format(detail.cpuMillis / 1000)} 核
        </OsFact>
      ) : null}
      {detail.memoryMiB !== null ? (
        <OsFact label="内存上限">
          {byteLimits.format(detail.memoryMiB)} MiB
        </OsFact>
      ) : null}
      {detail.pidsLimit !== null ? (
        <OsFact label="进程数上限">{detail.pidsLimit}</OsFact>
      ) : null}
      <OsFact label="网络">
        {detail.networks.length ? (
          <ul>
            {detail.networks.map(({ name, ipv4, ipv6 }) => (
              <li key={name}>
                {[ipv4, ipv6].filter(Boolean).join(" · ") || "未分配 IP"}
              </li>
            ))}
          </ul>
        ) : (
          "无网络接入"
        )}
      </OsFact>
      <OsFact label="发布端口">
        {detail.ports.length ? (
          <ul>
            {detail.ports.map(({ containerPort, hostAddress, hostPort }) => (
              <li key={`${hostAddress}:${hostPort}/${containerPort}`}>
                {hostAddress.includes(":")
                  ? `[${hostAddress}]`
                  : hostAddress || "*"}
                :{hostPort} → {containerPort}
              </li>
            ))}
          </ul>
        ) : (
          "无"
        )}
      </OsFact>
      {detail.exposedPorts.length > 0 ? (
        <OsFact label="声明端口">{detail.exposedPorts.join("、")}</OsFact>
      ) : null}
      <OsFact label="存储挂载">
        {detail.mounts.length ? (
          <ul>
            {detail.mounts.map(({ target, type, readOnly }) => (
              <li key={target}>
                <code>{target}</code> ·{" "}
                {type === "volume" ? "卷" : type === "bind" ? "绑定目录" : type}{" "}
                · {readOnly ? "只读" : "读写"}
              </li>
            ))}
          </ul>
        ) : (
          "无"
        )}
      </OsFact>
    </>
  );
}

function DockerSoftware({ detail }: { detail: DockerContainerInspection }) {
  const [reference, digest] = detail.image.split("@", 2);
  return (
    <>
      <OsFact label="镜像">
        <code>{reference}</code>
        {digest || detail.imageId ? (
          <details className="workbench-inline-detail">
            <summary>镜像标识</summary>
            {digest ? <code>{digest}</code> : null}
            {detail.imageId && detail.imageId !== digest ? (
              <p>
                <code>{detail.imageId}</code>
              </p>
            ) : null}
          </details>
        ) : null}
      </OsFact>
      {detail.hostname ? (
        <OsFact label="系统主机名">{detail.hostname}</OsFact>
      ) : null}
      {detail.executable ? (
        <OsFact label="启动程序">
          <code>{detail.executable}</code>
        </OsFact>
      ) : null}
      {detail.workingDirectory ? (
        <OsFact label="工作目录">
          <code>{detail.workingDirectory}</code>
        </OsFact>
      ) : null}
      <OsFact label="环境变量">
        {detail.environmentNames.length ? (
          <code>{detail.environmentNames.join("、")}</code>
        ) : (
          "无"
        )}
      </OsFact>
      {detail.user ? (
        <OsFact label="运行用户">
          <code>{detail.user}</code>
        </OsFact>
      ) : null}
      <OsFact label="权限">
        <span>
          {[
            detail.privileged === null
              ? null
              : detail.privileged
                ? "特权模式"
                : "非特权模式",
            detail.readOnlyRoot === null
              ? null
              : detail.readOnlyRoot
                ? "根文件系统只读"
                : "根文件系统可写",
          ]
            .filter(Boolean)
            .join(" · ") || "未知"}
        </span>
        {detail.addedCapabilities.length ||
        detail.droppedCapabilities.length ||
        detail.noNewPrivileges ? (
          <details className="workbench-inline-detail">
            <summary>权限详情</summary>
            {detail.noNewPrivileges ? <p>禁止进程获取新权限</p> : null}
            {detail.addedCapabilities.length ? (
              <p>
                添加 <code>{detail.addedCapabilities.join("、")}</code>
              </p>
            ) : null}
            {detail.droppedCapabilities.length ? (
              <p>
                移除 <code>{detail.droppedCapabilities.join("、")}</code>
              </p>
            ) : null}
          </details>
        ) : null}
      </OsFact>
    </>
  );
}

const healthLabels: Record<string, string> = {
  starting: "检查中",
  healthy: "正常",
  unhealthy: "异常",
};

function DockerRuntimeFacts({ detail }: { detail: DockerContainerInspection }) {
  return (
    <>
      {detail.startedAt ? (
        <OsFact label="启动时间">{dateLabel(detail.startedAt)}</OsFact>
      ) : null}
      {detail.health ? (
        <OsFact label="健康检查">
          {healthLabels[detail.health] ?? detail.health}
        </OsFact>
      ) : null}
      {detail.exitCode !== null ? (
        <OsFact label="退出码">{detail.exitCode}</OsFact>
      ) : null}
      {detail.oomKilled === true ? (
        <OsFact label="内存不足终止">是</OsFact>
      ) : null}
      {detail.restartCount !== null ? (
        <OsFact label="重启次数">{detail.restartCount}</OsFact>
      ) : null}
      {detail.restartPolicy ? (
        <OsFact label="重启策略">
          {detail.restartPolicy === "no" ? "不自动重启" : detail.restartPolicy}
        </OsFact>
      ) : null}
      {detail.logDriver ? (
        <OsFact label="日志驱动">{detail.logDriver}</OsFact>
      ) : null}
    </>
  );
}

export function AllocationInformation({
  allocation,
  selection,
  client,
  connected,
  refreshRevision,
}: {
  allocation: EnvironmentView;
  selection: Selection;
  client: HitchletClient;
  connected: boolean;
  refreshRevision: number;
}) {
  const docker =
    allocation.provider === "docker" &&
    allocation.environmentType === "container";
  const load = useCallback(
    () =>
      docker
        ? client.environments.inspectDocker(allocation.id)
        : Promise.resolve(null),
    [client, docker, allocation.id],
  );
  const inspection = useManagementRead(load);
  const { refresh } = inspection;
  useEffect(() => {
    void refresh();
  }, [refresh, refreshRevision]);
  const native = inspection.data?.containers;
  const single = native?.length === 1 ? native[0] : undefined;
  return (
    <>
      <OsInformationSection title="硬件信息">
        <dl className="workbench-facts">
          <OsFact label="架构">
            {allocation.architecture === "amd64" ? "x86-64" : "ARM64"}
          </OsFact>
          {allocation.resources ? (
            <OsFact label="分配资源">
              {capacity(allocation.resources.request)}
            </OsFact>
          ) : null}
          {allocation.networkMode ? (
            <OsFact label="网络模式">
              {networkModes[allocation.networkMode]}
            </OsFact>
          ) : null}
          {!native && allocation.storage.length ? (
            <OsFact label="授权挂载">
              {allocation.storage
                .map(
                  ({ mountPath, mode }) =>
                    `${mountPath}（${mode === "read_only" ? "只读" : "读写"}）`,
                )
                .join("、")}
            </OsFact>
          ) : null}
          {single ? <DockerHardware detail={single} /> : null}
        </dl>
        <ContainerDetails
          containers={native}
          render={(detail) => <DockerHardware detail={detail} />}
        />
      </OsInformationSection>
      <OsInformationSection title="软件信息">
        <dl className="workbench-facts">
          <OsFact label="操作系统">{osFamilyLabels[allocation.guestOs]}</OsFact>
          {single ? <DockerSoftware detail={single} /> : null}
        </dl>
        <ContainerDetails
          containers={native}
          render={(detail) => <DockerSoftware detail={detail} />}
        />
      </OsInformationSection>
      <OsInformationSection title="配置信息">
        <dl className="workbench-facts">
          <div>
            <dt>节点状态</dt>
            <dd data-resource-status>
              {resourceNodeStatusLabel(selection.status, connected)}
            </dd>
          </div>
          {allocation.lease?.expiresAt ? (
            <OsFact label="租期截止">
              {dateLabel(allocation.lease.expiresAt)}
            </OsFact>
          ) : null}
          {allocation.lease?.claimBy &&
          !allocation.lease.claimedAt &&
          allocation.ticketPhase === "ready" ? (
            <OsFact label="首次接用截止">
              {dateLabel(allocation.lease.claimBy)}
            </OsFact>
          ) : null}
          {inspection.data?.checkedAt ? (
            <OsFact label="采集时间">
              {dateLabel(inspection.data.checkedAt)}
            </OsFact>
          ) : null}
          {single ? <DockerRuntimeFacts detail={single} /> : null}
        </dl>
        <ContainerDetails
          containers={native}
          render={(detail) => <DockerRuntimeFacts detail={detail} />}
        />
        {docker && !native && allocation.cleanupStatus !== "complete" ? (
          <p className="muted" role="status">
            {inspection.error || inspection.at
              ? "暂时无法读取容器配置。"
              : "正在读取容器配置…"}
          </p>
        ) : null}
        <details className="workbench-inline-detail">
          <summary>资源标识</summary>
          <code>{allocation.id}</code>
        </details>
      </OsInformationSection>
    </>
  );
}
