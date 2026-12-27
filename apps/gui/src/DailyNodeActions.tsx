import React from "react";
import { useManagementRead, type ManagementUI } from "./ManagementUI.js";

export type FocusedNode = {
  id: string;
  kind: "docker-engine" | "virtual-machine-engine";
  provider: "docker" | "hyperv" | "tart";
  status: string;
  hostEnabled: boolean;
  canAdmit: boolean;
  storageBlocked?: boolean;
  observedHealth: string;
};

export const admissionLabels = {
  enabled: "已开启",
  draining: "已暂停",
  disabled: "未开启",
};

export function placementLabel({
  canAdmit,
  hostEnabled,
  observedHealth,
  storageBlocked,
}: Pick<
  FocusedNode,
  "canAdmit" | "hostEnabled" | "observedHealth" | "storageBlocked"
>) {
  if (canAdmit) return "可接单";
  if (storageBlocked) return "存储未配置";
  if (!hostEnabled) return "设备已暂停接单";
  if (observedHealth === "unknown") return "等待能力验证";
  if (observedHealth !== "healthy") return "引擎状态异常";
  return "暂不可调度";
}

/** Use the current authorized catalogue version for each admission change. */
export function DailyNodeActions({
  client,
  disabled,
  action,
  focused,
  onAdmissionChanged,
}: ManagementUI & {
  focused?: FocusedNode | undefined;
  onAdmissionChanged?: (() => Promise<void>) | undefined;
}) {
  const load = React.useCallback(() => client.catalog(), [client]);
  const snapshot = useManagementRead(load);
  const [choice, setNode] = React.useState("");
  const [artifactId, setArtifact] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [editing, setEditing] = React.useState(false);
  const nodeId = focused?.id ?? choice;
  const node = snapshot.data?.nodes.find((item) => item.id === nodeId);
  const lookupInstallation =
    focused?.provider === "hyperv" && node?.admission === "disabled"
      ? node.machineId
      : undefined;
  const readInstallation = React.useCallback(
    () =>
      lookupInstallation
        ? client.admin.inventory.machineEngines(lookupInstallation)
        : Promise.resolve(null),
    [client, lookupInstallation],
  );
  const installation = useManagementRead(readInstallation);
  const canEnable =
    node?.admission !== "disabled" ||
    installation.data?.instances.some(
      (instance) =>
        instance.provider === "hyperv" &&
        instance.state === "managed" &&
        !instance.retirement &&
        instance.nodes.some((entry) => entry.id === nodeId && entry.active),
    );
  const blocked = disabled || !!snapshot.error;
  const pause = node?.admission === "enabled";
  const storageBlocked = !pause && focused?.storageBlocked === true;
  const actionLabel = pause
    ? "暂停接单"
    : node?.admission === "disabled"
      ? "开启接单"
      : "恢复接单";
  const artifacts =
    node &&
    pause &&
    (!focused || (focused.kind === "docker-engine" && focused.hostEnabled))
      ? (snapshot.data?.versions.flatMap((version) =>
          version.platforms
            .filter(
              (platform) =>
                platform.kind === "container" &&
                platform.architecture === node.architecture,
            )
            .map((platform) => ({
              id: platform.artifactId,
              label:
                version.imageName +
                " / " +
                version.version +
                " · " +
                platform.digest.slice(7, 19),
            })),
        ) ?? [])
      : [];

  function reset() {
    setEditing(false);
    setReason("");
    setArtifact("");
  }

  async function updateAdmission() {
    if (!node || !reason.trim() || blocked || !canEnable || storageBlocked)
      return;
    const ok = await action(actionLabel + " " + node.id, (key) =>
      client.admin.management.admission(
        "nodes",
        node.id,
        {
          expectedVersion: node.version,
          admission: pause ? "draining" : "enabled",
          reason: reason.trim(),
        },
        key,
      ),
    );
    if (ok) {
      reset();
      await Promise.all([snapshot.refresh(), onAdmissionChanged?.()]);
    }
  }

  const controls = (
    <>
      {snapshot.error ? <p role="alert">{snapshot.error}</p> : null}
      {!focused ? (
        <label>
          引擎
          <select
            value={nodeId}
            onChange={(event) => {
              setNode(event.target.value);
              reset();
            }}
          >
            <option value="">选择引擎</option>
            {snapshot.data?.nodes.map((item) => (
              <option key={item.id} value={item.id}>
                {item.machineName} / {item.name} ·{" "}
                {admissionLabels[item.admission]}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {node ? (
        <>
          {focused ? (
            <dl className="workbench-facts">
              <div>
                <dt>引擎状态</dt>
                <dd>{focused.status}</dd>
              </div>
              <div>
                <dt>接单状态</dt>
                <dd>{admissionLabels[node.admission]}</dd>
              </div>
              {pause ? (
                <div>
                  <dt>调度状态</dt>
                  <dd>{placementLabel(focused)}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}
          {storageBlocked ? (
            <div className="workbench-toolbar">
              <button
                className="secondary-button"
                type="button"
                title="存储未配置"
                disabled
              >
                {actionLabel}
              </button>
              <span className="muted">存储未配置</span>
            </div>
          ) : installation.error && lookupInstallation ? (
            <p role="alert">{installation.error}</p>
          ) : !canEnable ? (
            <p className="muted">完成引擎能力验证后可接单。</p>
          ) : (
            <>
              {editing ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void updateAdmission();
                  }}
                >
                  <label>
                    {actionLabel}原因
                    <input
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                      maxLength={500}
                      required
                    />
                  </label>
                  <div className="workbench-toolbar">
                    <button
                      className="primary-button"
                      type="submit"
                      disabled={blocked || !reason.trim()}
                    >
                      确认{actionLabel}
                    </button>
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={reset}
                    >
                      取消
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  className="secondary-button"
                  type="button"
                  disabled={blocked}
                  onClick={() => setEditing(true)}
                >
                  {actionLabel}
                </button>
              )}
            </>
          )}
          {artifacts.length ? (
            <div className="workbench-section">
              <label>
                镜像预热
                <select
                  value={artifactId}
                  onChange={(event) => setArtifact(event.target.value)}
                >
                  <option value="">选择已发布镜像</option>
                  {artifacts.map((artifact) => (
                    <option value={artifact.id} key={artifact.id}>
                      {artifact.label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="secondary-button"
                type="button"
                disabled={
                  blocked ||
                  !artifacts.some((artifact) => artifact.id === artifactId)
                }
                onClick={() =>
                  void action("镜像预热 " + nodeId + " " + artifactId, (key) =>
                    client.admin.inventory.prewarm(nodeId, artifactId, key),
                  )
                }
              >
                预热镜像
              </button>
            </div>
          ) : null}
        </>
      ) : nodeId && !snapshot.error ? (
        <p className="muted" role="status">
          {snapshot.data ? "当前账号无法管理此引擎。" : "正在读取引擎配置…"}
        </p>
      ) : null}
    </>
  );

  return focused ? (
    <div className="engine-maintenance">{controls}</div>
  ) : (
    <details className="admin-card">
      <summary>引擎接单与镜像预热</summary>
      {controls}
    </details>
  );
}
