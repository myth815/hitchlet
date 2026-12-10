import React from "react";
import type {
  ComputeClientError,
  EnvironmentView,
  HitchletClient,
} from "@hitchlet/sdk";
import {
  capacity,
  dateLabel,
  operationNames,
  operationStates,
} from "./format.js";
import {
  osFamilyLabels,
  resourceNodeRuntimeLabel,
  resourceNodeStatusLabel,
} from "./resource-node-display.js";
import {
  managementError,
  Observation,
  rethrowUnauthorized,
  useManagementRead,
} from "./ManagementUI.js";
import {
  EnrolledHostInventory,
  HostRetirementActions,
} from "./HostEnrollmentPanel.js";
import {
  DeviceRemoteDesktop,
  DeviceRemoteLinks,
} from "./DeviceRemoteDesktop.js";
import { DeviceDockerPanel } from "./DeviceDockerPanel.js";
import { VmEngineSetupPanel } from "./VmEngineSetupPanel.js";
import { VmDeviceTransportPanel } from "./VmDeviceTransportPanel.js";
import { EngineEnvironmentPanel } from "./EngineEnvironmentPanel.js";
import { EngineRetirementPanel } from "./EngineRetirementPanel.js";
import { EngineDeploymentPanel } from "./EngineDeploymentPanel.js";
import { SystemPerformance } from "./SystemPerformance.js";
import { LeasePerformance } from "./LeasePerformance.js";
import { MachinePanel } from "./MachinePanel.js";
import { InspectorSections, ResourceInspector } from "./ResourceInspector.js";
import {
  HostedResourceTickets,
  ResourceTicketTimeline,
} from "./ResourceTicketRecords.js";
import {
  isInVmTree,
  type HostRetirement,
  type TopologyEntry,
  type TopologyMachine,
} from "./resource-topology-model.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

type ResourceSelection = Extract<TopologyEntry, { claimed: unknown }>;

interface TopologyResourceInspectorProps {
  readonly client: HitchletClient;
  readonly machine: TopologyMachine;
  readonly selection: ResourceSelection;
  readonly navigate: Navigate;
  readonly canWrite: boolean;
  readonly connected: boolean;
  readonly refreshRevision: number;
  readonly refreshTopology: () => Promise<void>;
  readonly retirement?: HostRetirement | undefined;
  readonly refreshRetirements: () => Promise<void>;
  readonly onUnauthorized: (error: ComputeClientError) => void;
  readonly onClose: () => void;
  readonly onEngineRegistered: () => void;
  readonly nodeActions?:
    | ((
        nodeId: string,
        refresh: () => Promise<void>,
        connected: boolean,
      ) => React.ReactNode)
    | undefined;
}

/**
 * Presents one real resource and the records scoped to that resource.
 * @param props - Selection, current rights and workspace actions.
 * @returns Information, configuration, Ticket and ledger sections.
 */
export function TopologyResourceInspector({
  client,
  machine,
  selection,
  navigate,
  canWrite,
  connected,
  refreshRevision,
  refreshTopology,
  retirement,
  refreshRetirements,
  onUnauthorized,
  onClose,
  onEngineRegistered,
  nodeActions,
}: TopologyResourceInspectorProps) {
  const nodeKey =
    selection?.kind === "allocation"
      ? machine?.dependencyTree.find((entry) => entry.key === selection.key)
          ?.parentKey
      : selection?.key;
  const node = machine?.nodes.find((entry) => `node:${entry.id}` === nodeKey);
  const ownedChildPool =
    selection?.kind === "allocation"
      ? machine?.dependencyTree.find(
          (item) => item.kind === "pool" && item.parentKey === selection.key,
        )
      : undefined;
  const enginePool =
    selection?.kind === "node" && node
      ? machine?.dependencyTree.find(
          (item) => item.kind === "pool" && item.id === node.poolId,
        )
      : undefined;
  const runtime =
    selection && "runtime" in selection ? selection.runtime : undefined;
  const engine = runtime && runtime.kind !== "os" ? runtime : undefined;
  const localEngineNodes =
    machine?.source === "local" && runtime?.kind === "os"
      ? machine.nodes.filter(
          (entry) =>
            entry.parentAllocationId ===
            (selection?.kind === "allocation" ? selection.id : null),
        )
      : [];
  const insideVm = isInVmTree(machine.dependencyTree, selection.key);
  const allocationId = selection.kind === "allocation" ? selection.id : null;
  const sourceId =
    selection?.kind === "node" ? (node?.parentAllocationId ?? null) : null;
  const allocationRead = useTopologyEnvironment(
    client,
    allocationId,
    refreshRevision,
    onUnauthorized,
  );
  const sourceRead = useTopologyEnvironment(
    client,
    sourceId,
    refreshRevision,
    onUnauthorized,
  );
  const allocation =
    allocationRead.data?.id === allocationId &&
    allocationRead.data?.nodeId === node?.id
      ? allocationRead.data
      : null;
  const sourceEnvironment =
    sourceRead.data?.id === sourceId &&
    sourceRead.data?.machineId === machine?.machineId
      ? sourceRead.data
      : null;
  const isSelectedEngine = selection?.kind === "node";
  const containerTicketId =
    allocation?.provider === "docker" &&
    allocation.environmentType === "container"
      ? allocation.ticketId
      : null;
  const isSelectedHost =
    selection?.kind === "machine" || selection?.kind === "cloud-vm";
  const nativeProfileScope =
    isSelectedEngine && engine?.kind === "docker-engine"
      ? "engine"
      : runtime?.kind === "os" &&
          (isSelectedHost ||
            (runtime.os === "linux" &&
              selection.kind === "allocation" &&
              allocation?.kind === "infrastructure"))
        ? "host"
        : null;
  const [profileWindowMs, setProfileWindowMs] = React.useState(300_000);
  const profileTimeRange = {
    value: profileWindowMs,
    onChange: setProfileWindowMs,
  };
  const nativeProfile: React.ComponentProps<typeof SystemPerformance> | null =
    nativeProfileScope
      ? {
          client,
          scope: nativeProfileScope,
          id: selection.id,
          architecture: selection.nativeArchitecture,
          canWrite,
          timeRange: profileTimeRange,
          onUnauthorized,
        }
      : null;
  return (
    <ResourceInspector
      title={
        selection.kind === "allocation"
          ? (allocation?.name ?? (runtime?.kind === "os" ? "虚拟机" : "容器"))
          : selection.name
      }
      onClose={onClose}
    >
      <InspectorSections
        key={selection.key}
        sections={[
          {
            id: "info",
            content: (
              <>
                <dl className="workbench-facts">
                  <div>
                    <dt>资源 ID</dt>
                    <dd>{selection.id}</dd>
                  </div>
                  <div>
                    <dt>节点状态</dt>
                    <dd data-resource-status>
                      {resourceNodeStatusLabel(selection.status, connected)}
                    </dd>
                  </div>
                  {selection.nativeArchitecture ? (
                    <div>
                      <dt>架构</dt>
                      <dd>
                        {selection.nativeArchitecture === "amd64"
                          ? "x86-64"
                          : "ARM64"}
                      </dd>
                    </div>
                  ) : null}
                  {runtime?.kind === "os" ? (
                    <div>
                      <dt>操作系统</dt>
                      <dd>
                        {resourceNodeRuntimeLabel(runtime) ??
                          osFamilyLabels[runtime.os]}
                      </dd>
                    </div>
                  ) : null}
                  {isSelectedHost ? (
                    <>
                      <div>
                        <dt>使用方式</dt>
                        <dd>
                          {machine.usageMode === "shared" ? "人机共用" : "专用"}
                        </dd>
                      </div>
                      <div>
                        <dt>现场使用</dt>
                        <dd>
                          {
                            {
                              present: "有人使用",
                              absent: "无人",
                              unknown: "未知",
                            }[machine.hostObservation.humanPresence]
                          }
                        </dd>
                      </div>
                      <div>
                        <dt>接单状态</dt>
                        <dd>
                          {machine.admission === "enabled"
                            ? "已开启"
                            : machine.admission === "draining"
                              ? "正在排空"
                              : "已关闭"}
                        </dd>
                      </div>
                    </>
                  ) : null}
                  {isSelectedEngine && node ? (
                    <>
                      <div>
                        <dt>引擎</dt>
                        <dd>
                          {resourceNodeRuntimeLabel(engine) ??
                            (engine?.kind === "docker-engine"
                              ? "Docker Engine"
                              : node.name)}
                        </dd>
                      </div>
                      {engine?.kind === "docker-engine" &&
                      engine.distribution &&
                      engine.version ? (
                        <div>
                          <dt>Docker 版本</dt>
                          <dd>{engine.version}</dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>管理连接</dt>
                        <dd>
                          {engine?.connection === "verified"
                            ? "身份已验真"
                            : "待验真"}
                        </dd>
                      </div>
                      <div>
                        <dt>接单状态</dt>
                        <dd>{node.canAdmit ? "可接单" : "暂停接单"}</dd>
                      </div>
                    </>
                  ) : null}
                  {allocation ? (
                    <>
                      {allocation.lease?.expiresAt ? (
                        <div>
                          <dt>租期截止</dt>
                          <dd>{dateLabel(allocation.lease.expiresAt)}</dd>
                        </div>
                      ) : null}
                      {allocation.lease?.claimBy &&
                      !allocation.lease.claimedAt &&
                      allocation.ticketPhase === "ready" ? (
                        <div>
                          <dt>首次接用截止</dt>
                          <dd>{dateLabel(allocation.lease.claimBy)}</dd>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </dl>
                {allocationId && allocationRead.error ? (
                  <Observation
                    at={allocationRead.at}
                    error={allocationRead.error}
                  />
                ) : null}
                {allocationId && !allocation && !allocationRead.error ? (
                  <p role="status">
                    {allocationRead.data
                      ? "无法确认该环境与所选节点的关联。"
                      : "正在读取环境状态…"}
                  </p>
                ) : null}
                {allocation ? (
                  <a
                    className="workbench-link"
                    href={workspaceHref("environments", allocation.id, {
                      scope: "managed",
                      show: "all",
                    })}
                    onClick={(event) => followWorkspaceLink(event, navigate)}
                  >
                    打开环境详情
                  </a>
                ) : null}
                {sourceEnvironment ? (
                  <a
                    className="workbench-link"
                    href={workspaceHref("environments", sourceEnvironment.id, {
                      scope: "managed",
                      show: "all",
                    })}
                    onClick={(event) => followWorkspaceLink(event, navigate)}
                  >
                    所属环境 · {sourceEnvironment.name}
                  </a>
                ) : null}
                {selection.kind === "machine" ? (
                  <EnrolledHostInventory
                    key={machine.machineId}
                    client={client}
                    id={machine.machineId}
                    canWrite={false}
                  />
                ) : null}
                {selection.kind === "machine" &&
                retirement?.state === "registered" &&
                !retirement.deviceService &&
                canWrite ? (
                  <DeviceRemoteLinks
                    key={"remote-links:" + machine.machineId}
                    client={client.remote}
                    machineId={machine.machineId}
                    navigate={navigate}
                  />
                ) : null}
                {canWrite &&
                machine.source === "local" &&
                selection.kind === "machine" &&
                runtime?.kind === "os" &&
                runtime.os === "linux" ? (
                  <EngineEnvironmentPanel
                    key={"container-request:" + machine.machineId}
                    client={client}
                    machineId={machine.machineId}
                    architecture={selection.nativeArchitecture ?? null}
                    connected={connected}
                    navigate={navigate}
                    onEngineRegistered={onEngineRegistered}
                  />
                ) : null}
                {canWrite &&
                machine.source === "local" &&
                selection.kind === "machine" &&
                !insideVm &&
                runtime?.kind === "os" &&
                (runtime.os === "macos" || runtime.os === "windows") ? (
                  <EngineEnvironmentPanel
                    key={"vm-request:" + machine.machineId}
                    client={client}
                    machineId={machine.machineId}
                    architecture={selection.nativeArchitecture ?? null}
                    kind="vm"
                    connected={connected}
                    navigate={navigate}
                    onEngineRegistered={onEngineRegistered}
                  />
                ) : null}
                {containerTicketId ? (
                  <LeasePerformance
                    key={containerTicketId}
                    client={client}
                    ticketId={containerTicketId}
                    readOnly
                    display="overview"
                    timeRange={profileTimeRange}
                  />
                ) : nativeProfile ? (
                  <SystemPerformance {...nativeProfile} overview />
                ) : null}
              </>
            ),
          },
          {
            id: "config",
            content: (
              <>
                {isSelectedHost ? (
                  <>
                    {selection.kind === "machine" &&
                    canWrite &&
                    (!retirement || retirement.state === "registered") ? (
                      <MachineAdmissionToggle
                        client={client}
                        machine={machine}
                        connected={connected}
                        onRefresh={refreshTopology}
                      />
                    ) : null}
                    {selection.kind === "machine" && canWrite ? (
                      <MachineDisplayName
                        client={client}
                        machine={machine}
                        connected={connected}
                        onRefresh={refreshTopology}
                      />
                    ) : null}
                    {selection.kind === "machine" && canWrite ? (
                      <EnrolledHostInventory
                        key={"inventory:" + machine.machineId}
                        client={client}
                        id={machine.machineId}
                        canWrite
                      />
                    ) : null}
                    {canWrite &&
                    retirement?.state === "registered" &&
                    retirement.deviceService &&
                    selection.kind === "machine" &&
                    runtime?.kind === "os" &&
                    runtime.os === "linux" ? (
                      <DeviceDockerPanel
                        key={machine.machineId}
                        client={client}
                        machineId={machine.machineId}
                        connected={connected}
                        onAttached={onEngineRegistered}
                      />
                    ) : null}
                    {canWrite &&
                    machine.source === "local" &&
                    selection.kind === "machine" &&
                    runtime?.kind === "os" &&
                    runtime.os === "linux" ? (
                      <EngineDeploymentPanel
                        key={"engine:" + machine.machineId}
                        client={client}
                        machineId={machine.machineId}
                        connected={connected}
                        onRegistered={onEngineRegistered}
                        deviceService={retirement?.deviceService === true}
                      />
                    ) : null}
                    {canWrite &&
                    machine.source === "local" &&
                    (!retirement || retirement.state === "registered") &&
                    selection.kind === "machine" &&
                    runtime?.kind === "os" &&
                    (runtime.os === "macos" || runtime.os === "windows") ? (
                      <>
                        {!insideVm ? (
                          <VmEngineSetupPanel
                            key={"vm-setup:" + machine.machineId}
                            client={client}
                            machineId={machine.machineId}
                            connected={connected}
                          />
                        ) : null}
                        <VmDeviceTransportPanel
                          key={"vm-transport:" + machine.machineId}
                          client={client}
                          machineId={machine.machineId}
                          connected={connected}
                          onChanged={refreshTopology}
                          onUnauthorized={onUnauthorized}
                        />
                      </>
                    ) : null}
                    {canWrite &&
                    retirement?.state === "registered" &&
                    !retirement.deviceService &&
                    selection.kind === "machine" &&
                    runtime?.kind === "os" &&
                    (runtime.os === "linux" ||
                      runtime.os === "windows" ||
                      runtime.os === "macos") ? (
                      <DeviceRemoteDesktop
                        key={machine.machineId}
                        client={client.remote}
                        machineId={machine.machineId}
                        os={runtime.os}
                        navigate={navigate}
                        disabled={!connected}
                      />
                    ) : null}
                    <MachinePanel
                      key={"machine:" + machine.machineId}
                      client={client}
                      machines={[machine]}
                      onRefresh={refreshTopology}
                      canWrite={canWrite}
                      connected={connected}
                      showDependencyTree={false}
                    />
                    {retirement && canWrite ? (
                      <HostRetirementActions
                        client={client}
                        host={retirement}
                        disabled={!connected}
                        onRetired={refreshRetirements}
                      />
                    ) : null}
                  </>
                ) : null}
                {allocation ? (
                  <dl className="workbench-facts">
                    <div>
                      <dt>交付类型</dt>
                      <dd>
                        {allocation.environmentType === "vm"
                          ? "虚拟机"
                          : "Docker 容器"}
                      </dd>
                    </div>
                    <div>
                      <dt>运行后端</dt>
                      <dd>
                        {
                          {
                            docker: "Docker",
                            hyperv: "Hyper-V",
                            tart: "Tart",
                          }[allocation.provider]
                        }
                      </dd>
                    </div>
                    <div>
                      <dt>网络</dt>
                      <dd>
                        {allocation.networkMode
                          ? {
                              isolated_bridge: "隔离桥接",
                              isolated_vm: "隔离虚拟网络",
                              trusted_nat: "NAT",
                            }[allocation.networkMode]
                          : "未记录"}
                      </dd>
                    </div>
                    <div>
                      <dt>存储挂载</dt>
                      <dd>
                        {allocation.storage.length
                          ? allocation.storage
                              .map(
                                (mount) =>
                                  mount.mountPath +
                                  (mount.mode === "read_only"
                                    ? "（只读）"
                                    : "（读写）"),
                              )
                              .join("、")
                          : "无"}
                      </dd>
                    </div>
                  </dl>
                ) : null}
                {canWrite && localEngineNodes.length ? (
                  <div className="workbench-link-group">
                    {localEngineNodes.map((target) => {
                      const candidate = machine.dependencyTree.find(
                        (entry) => entry.id === target.id,
                      )?.runtime;
                      if (
                        !candidate ||
                        candidate.kind === "os" ||
                        candidate.connection !== "verified"
                      )
                        return null;
                      const kind =
                        candidate.kind === "docker-engine" ? "container" : "vm";
                      if (kind === "vm" && insideVm) return null;
                      const href = workspaceHref("environments", null, {
                        view: "acquire",
                        nodeId: target.id,
                        kind,
                      });
                      return (
                        <a
                          key={target.id}
                          className="workbench-link"
                          href={href}
                          onClick={(event) =>
                            followWorkspaceLink(event, navigate)
                          }
                        >
                          {kind === "container"
                            ? "创建 Docker 容器"
                            : "创建虚拟机"}{" "}
                          · {target.name}
                        </a>
                      );
                    })}
                  </div>
                ) : null}
                {isSelectedEngine && node
                  ? nodeActions?.(node.id, refreshTopology, connected)
                  : null}
                {canWrite &&
                isSelectedEngine &&
                node &&
                machine.source === "local" &&
                engine ? (
                  <EngineRetirementPanel
                    key={node.id}
                    client={client}
                    nodeId={node.id}
                    connected={connected}
                    verified={engine.connection === "verified"}
                    onChange={refreshTopology}
                  />
                ) : null}
                {selection.kind === "allocation" && !allocation ? (
                  allocationRead.error ? (
                    <Observation
                      at={allocationRead.at}
                      error={allocationRead.error}
                    />
                  ) : (
                    <p role="status">
                      {allocationRead.data
                        ? "无法确认该环境与所选节点的关联。"
                        : "正在读取环境配置…"}
                    </p>
                  )
                ) : null}
              </>
            ),
          },
          {
            id: "tickets",
            content: (
              <>
                {allocation ? (
                  <EnvironmentContract
                    environment={allocation}
                    heading="本环境 Ticket"
                    navigate={navigate}
                  />
                ) : null}
                {sourceEnvironment ? (
                  <EnvironmentContract
                    environment={sourceEnvironment}
                    heading="来源 Ticket"
                    navigate={navigate}
                  />
                ) : null}
                {allocationId && !allocation ? (
                  allocationRead.error ? (
                    <Observation
                      at={allocationRead.at}
                      error={allocationRead.error}
                    />
                  ) : (
                    <p role="status">
                      {allocationRead.data
                        ? "无法确认该环境与所选节点的关联。"
                        : "正在读取环境关联的 Ticket…"}
                    </p>
                  )
                ) : null}
                {sourceId && !sourceEnvironment ? (
                  sourceRead.error ? (
                    <Observation at={sourceRead.at} error={sourceRead.error} />
                  ) : (
                    <p role="status">
                      {sourceRead.data
                        ? "无法确认来源环境。"
                        : "正在读取来源 Ticket…"}
                    </p>
                  )
                ) : null}
                {isSelectedEngine && node ? (
                  <HostedResourceTickets
                    client={client}
                    nodeId={node.id}
                    navigate={navigate}
                    onUnauthorized={onUnauthorized}
                  />
                ) : null}
                {localEngineNodes.length ? (
                  <section
                    className="workbench-section"
                    aria-label="按引擎查票"
                  >
                    <h3>按引擎查票</h3>
                    <ul className="resource-ticket-list">
                      {localEngineNodes.map((target) => (
                        <li key={target.id}>
                          <a
                            className="workbench-link"
                            href={workspaceHref("tickets", null, {
                              scope: "managed",
                              nodeId: target.id,
                            })}
                            onClick={(event) =>
                              followWorkspaceLink(event, navigate)
                            }
                          >
                            {target.name} 的 Ticket
                          </a>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {!allocationId &&
                !sourceId &&
                !isSelectedEngine &&
                !localEngineNodes.length ? (
                  <p className="muted">这个资源没有可查看的关联 Ticket。</p>
                ) : null}
              </>
            ),
          },
          {
            id: "ledger",
            content: (
              <>
                <section className="workbench-section" aria-label="容量">
                  <h3>容量</h3>
                  <dl className="workbench-facts">
                    {isSelectedHost ? (
                      <>
                        <div>
                          <dt>主机总预算</dt>
                          <dd>{capacity(machine.capacity)}</dd>
                        </div>
                        <div>
                          <dt>宿主容量占用</dt>
                          <dd>{capacity(machine.physicalUsage)}</dd>
                        </div>
                        <div>
                          <dt>工作负载占用</dt>
                          <dd>{capacity(machine.workloadUsage)}</dd>
                        </div>
                      </>
                    ) : null}
                    {selection.kind === "allocation" ? (
                      <div>
                        <dt>环境预留容量</dt>
                        <dd>{capacity(selection.claimed)}</dd>
                      </div>
                    ) : null}
                    {ownedChildPool ? (
                      <div>
                        <dt>子容量池占用</dt>
                        <dd>{capacity(ownedChildPool.claimed)}</dd>
                      </div>
                    ) : null}
                    {enginePool ? (
                      <div>
                        <dt>所属容量池占用</dt>
                        <dd>{capacity(enginePool.claimed)}</dd>
                      </div>
                    ) : null}
                    {isSelectedEngine && node ? (
                      <div>
                        <dt>可用额度</dt>
                        <dd>{capacity(node.available)}</dd>
                      </div>
                    ) : null}
                  </dl>
                </section>
                {allocation?.latestOperation ? (
                  <section className="workbench-section" aria-label="最近操作">
                    <h3>最近操作</h3>
                    <p>
                      {operationNames[allocation.latestOperation.kind] ??
                        "环境操作"}{" "}
                      · {operationStates[allocation.latestOperation.state]} ·{" "}
                      {dateLabel(allocation.latestOperation.updatedAt)}
                    </p>
                  </section>
                ) : null}
                {allocation?.provider === "hyperv" && ownedChildPool ? (
                  <PlatformCapacity
                    client={client}
                    allocationId={allocation.id}
                    onUnauthorized={onUnauthorized}
                  />
                ) : null}
                {sourceEnvironment?.provider === "hyperv" ? (
                  <PlatformCapacity
                    client={client}
                    allocationId={sourceEnvironment.id}
                    onUnauthorized={onUnauthorized}
                  />
                ) : null}
                {allocation?.ticketId ? (
                  <ResourceTicketTimeline
                    client={client}
                    ticketId={allocation.ticketId}
                    heading="关联 Ticket 的执行记录"
                    navigate={navigate}
                    onUnauthorized={onUnauthorized}
                  />
                ) : null}
                {sourceEnvironment?.ticketId &&
                sourceEnvironment.ticketId !== allocation?.ticketId ? (
                  <ResourceTicketTimeline
                    client={client}
                    ticketId={sourceEnvironment.ticketId}
                    heading="来源 Ticket 的执行记录"
                    navigate={navigate}
                    onUnauthorized={onUnauthorized}
                  />
                ) : null}
              </>
            ),
          },
          ...(containerTicketId
            ? [
                {
                  id: "profile" as const,
                  content: (
                    <LeasePerformance
                      key={containerTicketId}
                      client={client}
                      ticketId={containerTicketId}
                      readOnly
                      timeRange={profileTimeRange}
                    />
                  ),
                },
              ]
            : nativeProfile
              ? [
                  {
                    id: "profile" as const,
                    content: <SystemPerformance {...nativeProfile} />,
                  },
                ]
              : []),
        ]}
      />
    </ResourceInspector>
  );
}

function MachineAdmissionToggle({
  client,
  machine,
  connected,
  onRefresh,
}: React.ComponentProps<typeof MachineDisplayName>) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const active = machine.admission === "enabled";
  async function change() {
    setBusy(true);
    setError("");
    try {
      await client.admin.management.admission(
        "machines",
        machine.machineId,
        {
          admission: active ? "disabled" : "enabled",
          expectedVersion: machine.version,
          reason: "Device admission configuration",
        },
        crypto.randomUUID(),
      );
      await onRefresh();
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="admin-card">
      <button
        type="button"
        role="switch"
        aria-checked={active}
        disabled={!connected || busy}
        onClick={() => void change()}
      >
        接单
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}

function MachineDisplayName({
  client,
  machine,
  connected,
  onRefresh,
}: {
  readonly client: HitchletClient;
  readonly machine: TopologyMachine;
  readonly connected: boolean;
  readonly onRefresh: () => Promise<void>;
}) {
  const [draft, setDraft] = React.useState<string>();
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const value = draft ?? machine.name;
  const name = value.trim();
  const canSave =
    connected && !saving && name.length > 0 && name !== machine.name;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError("");
    try {
      await client.admin.inventory.renameMachine(machine.machineId, name);
      await onRefresh();
      setDraft(undefined);
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="admin-card" onSubmit={(event) => void save(event)}>
      <label>
        机器显示名
        <input
          value={value}
          maxLength={120}
          disabled={!connected || saving}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <button className="secondary-button" type="submit" disabled={!canSave}>
        {saving ? "正在保存…" : "保存名称"}
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </form>
  );
}

export function PlatformCapacity({
  client,
  allocationId,
  onUnauthorized,
}: {
  client: HitchletClient;
  allocationId: string;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const load = React.useCallback(
    () =>
      client.admin
        .hyperVUbuntu(allocationId)
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, allocationId, onUnauthorized],
  );
  const snapshot = useManagementRead(load);
  const view =
    snapshot.data?.allocationId === allocationId ? snapshot.data : null;
  return (
    <section className="workbench-section">
      <h3>父子池容量</h3>
      {snapshot.error ? (
        <Observation at={snapshot.at} error={snapshot.error} />
      ) : null}
      {view ? (
        <dl className="workbench-facts">
          <div>
            <dt>Windows 根池占用</dt>
            <dd>{capacity(view.rootClaim)}</dd>
          </div>
          {view.docker ? (
            <>
              <div>
                <dt>Docker 子池额度</dt>
                <dd>{capacity(view.docker.total)}</dd>
              </div>
              <div>
                <dt>来宾保留</dt>
                <dd>{capacity(view.docker.reserve)}</dd>
              </div>
              <div>
                <dt>子池使用</dt>
                <dd>{capacity(view.docker.inUse)}</dd>
              </div>
            </>
          ) : (
            <div>
              <dt>Docker 子池</dt>
              <dd>尚未接入</dd>
            </div>
          )}
        </dl>
      ) : null}
    </section>
  );
}

/**
 * Reads an authorized environment for the selection, including after release.
 * @param client - The current workbench client.
 * @param allocationId - The environment to read, when applicable.
 * @param refreshRevision - The workbench's explicit refresh revision.
 * @param onUnauthorized - The workbench's session handler.
 * @returns The observed environment and any read error.
 */
function useTopologyEnvironment(
  client: HitchletClient,
  allocationId: string | null,
  refreshRevision: number,
  onUnauthorized: (error: ComputeClientError) => void,
) {
  const load = React.useCallback(
    () =>
      allocationId
        ? client.environments
            .get(allocationId)
            .catch((error: unknown) =>
              rethrowUnauthorized(error, onUnauthorized),
            )
        : Promise.resolve(null),
    [client, allocationId, onUnauthorized],
  );
  const snapshot = useManagementRead(load);
  React.useEffect(() => {
    if (refreshRevision > 0) void snapshot.refresh();
  }, [refreshRevision, snapshot.refresh]);
  return snapshot;
}

/**
 * Links one environment's contract without mixing it with the selected engine.
 * @param props - The verified environment, relationship label and navigation callback.
 * @returns The relationship, state and available links.
 */
function EnvironmentContract({
  environment,
  heading,
  navigate,
}: {
  readonly environment: EnvironmentView;
  readonly heading: string;
  readonly navigate: Navigate;
}) {
  return (
    <section className="workbench-section" aria-label={heading}>
      <h3>{heading}</h3>
      <p>{environment.name}</p>
      <div className="workbench-actions">
        <a
          className="workbench-link"
          href={workspaceHref("environments", environment.id, {
            scope: "managed",
            show: "all",
          })}
          onClick={(event) => followWorkspaceLink(event, navigate)}
        >
          查看对应环境
        </a>
        {environment.ticketId ? (
          <a
            className="workbench-link"
            href={workspaceHref("tickets", environment.ticketId, {
              scope: "managed",
            })}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            查看 {heading} · {environment.ticketId.slice(0, 8)}
          </a>
        ) : (
          <p className="muted">该环境没有关联 Ticket。</p>
        )}
      </div>
    </section>
  );
}
