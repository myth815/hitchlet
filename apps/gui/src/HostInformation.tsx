import { useCallback } from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import { useManagementRead } from "./ManagementUI.js";
import type {
  TopologyEntry,
  TopologyMachine,
} from "./resource-topology-model.js";
import {
  osFamilyLabels,
  resourceNodeRuntimeLabel,
  resourceNodeStatusLabel,
} from "./resource-node-display.js";

export function HostInformation({
  client,
  machine,
  selection,
  connected,
}: {
  client: HitchletClient;
  machine: TopologyMachine;
  selection: Extract<TopologyEntry, { claimed: unknown }>;
  connected: boolean;
}) {
  const isDevice = selection.kind === "machine";
  const load = useCallback(
    () =>
      isDevice
        ? client.admin.inventory.deviceInventory(machine.machineId)
        : Promise.resolve(null),
    [client, isDevice, machine.machineId],
  );
  const { data } = useManagementRead(load);
  const inventory = data?.snapshot;
  const runtime = selection.runtime;
  const os =
    runtime?.kind === "os"
      ? (resourceNodeRuntimeLabel(runtime) ?? osFamilyLabels[runtime.os])
      : inventory?.version;
  const architecture = selection.nativeArchitecture ?? inventory?.architecture;
  return (
    <>
      <section className="workbench-section" aria-label="硬件信息">
        <h3>硬件信息</h3>
        {architecture || inventory ? (
          <dl className="workbench-facts">
            {architecture ? (
              <div>
                <dt>架构</dt>
                <dd>{architecture === "amd64" ? "x86-64" : "ARM64"}</dd>
              </div>
            ) : null}
            {inventory ? (
              <>
                <div>
                  <dt>CPU</dt>
                  <dd>
                    {inventory.cpu} · {inventory.logicalCpu} 核
                  </dd>
                </div>
                <div>
                  <dt>内存</dt>
                  <dd>{inventory.memoryMiB} MiB</dd>
                </div>
                <div>
                  <dt>系统盘</dt>
                  <dd>{inventory.diskMiB} MiB</dd>
                </div>
              </>
            ) : null}
          </dl>
        ) : (
          <p className="muted">暂无硬件信息。</p>
        )}
      </section>
      <section className="workbench-section" aria-label="软件信息">
        <h3>软件信息</h3>
        {os || inventory ? (
          <dl className="workbench-facts">
            {os ? (
              <div>
                <dt>操作系统</dt>
                <dd>{os}</dd>
              </div>
            ) : null}
            {inventory ? (
              <div>
                <dt>系统主机名</dt>
                <dd>{inventory.name}</dd>
              </div>
            ) : null}
            {inventory?.dockerEngines?.length ? (
              <div>
                <dt>发现的 Docker Engine</dt>
                <dd>
                  <ul>
                    {inventory.dockerEngines.map((engine) => (
                      <li key={engine.nativeId}>
                        {engine.source} · {engine.version}
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            ) : null}
          </dl>
        ) : (
          <p className="muted">暂无软件信息。</p>
        )}
      </section>
      <section className="workbench-section" aria-label="配置信息">
        <h3>配置信息</h3>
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
          <div>
            <dt>使用方式</dt>
            <dd>{machine.usageMode === "shared" ? "人机共用" : "完全托管"}</dd>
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
          {machine.nodes.length > 0 ? (
            <div>
              <dt>可出租余量</dt>
              <dd>
                {machine.available.cpuMillis}m CPU ·{" "}
                {machine.available.memoryMiB} MiB · 临时盘{" "}
                {machine.available.scratchMiB} MiB
              </dd>
            </div>
          ) : (
            <div>
              <dt>调度引擎</dt>
              <dd>尚未接入可调度引擎</dd>
            </div>
          )}
          {data ? (
            <>
              <div>
                <dt>采集时间</dt>
                <dd>{dateLabel(data.snapshot.collectedAt)}</dd>
              </div>
              <div>
                <dt>最近同步</dt>
                <dd>{new Date(data.lastSeenAtMs).toLocaleString()}</dd>
              </div>
            </>
          ) : null}
        </dl>
      </section>
    </>
  );
}
