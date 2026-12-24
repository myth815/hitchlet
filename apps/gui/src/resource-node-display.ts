import type { TreeEntry } from "./resource-topology-model.js";

type NodeStatus = NonNullable<TreeEntry["status"]>;
type NodeIndicator = NonNullable<NodeStatus["state"]> | "neutral";
type NodeRuntime = TreeEntry["runtime"];

/** System family labels for the inspector and accessible descriptions. */
export const osFamilyLabels = {
  linux: "Linux",
  macos: "macOS",
  windows: "Windows",
} as const;

/**
 * Formats the observed OS release or engine identity for a resource.
 * @param runtime - The runtime facts provided by Inventory.
 * @returns The specific platform label, or undefined when only its icon category is known.
 */
export function resourceNodeRuntimeLabel(
  runtime: NodeRuntime,
): string | undefined {
  if (runtime?.kind === "os") {
    const release = runtime.release;
    if (release && runtime.os === "macos" && /^\d/.test(release)) {
      return `macOS ${release}`;
    }
    return release?.replace(/^Microsoft (?=Windows\b)/i, "");
  }
  if (runtime?.kind === "virtual-machine-engine") {
    const names = { hyperv: "Hyper-V", tart: "Tart" } as const;
    return names[runtime.provider];
  }
  if (runtime?.kind === "docker-engine") {
    return (
      runtime.distribution ??
      (runtime.version ? `Docker ${runtime.version}` : undefined)
    );
  }
  return undefined;
}

const phaseLabels: Readonly<Record<NodeStatus["phase"], string>> = {
  starting: "唤醒中",
  deploying: "部署或核验中",
  verifying_connection: "等待连接验证",
  preparing: "准备中",
  creating: "创建中",
  verifying_readiness: "等待交付验证",
  running: "运行中",
  failed: "异常",
  draining: "排空中",
  shutting_down: "关机中",
  shutdown_unconfirmed: "等待关机确认",
  powered_off: "已关机",
  sleeping: "休眠中",
  stopped: "已停止",
  owner_stopped: "所属环境已停止",
  owner_draining: "所属环境正在排空",
  owner_reclaiming: "所属环境正在回收",
  owner_released: "所属环境已归还",
  return_pending: "等待回收",
  reclaiming: "回收中",
  cleanup_blocked: "回收受阻",
  released: "已归还",
  device_unreachable: "设备失联",
  awaiting_confirmation: "状态待确认",
};

/**
 * Translates the resource status from Inventory and masks a disconnected observation.
 * @param status - The resource snapshot supplied by the controller.
 * @param connected - Whether this read still has a connection to its source.
 * @returns The label displayed in the canvas and inspector.
 */
export function resourceNodeStatusLabel(
  status: NodeStatus | undefined,
  connected: boolean,
): string {
  if (!connected) return "控制器连接不可用";
  return status ? phaseLabels[status.phase] : phaseLabels.awaiting_confirmation;
}

/**
 * Selects the marker for the controller's current state.
 * @param status - The resource snapshot supplied by the controller.
 * @param connected - Whether this read still has a connection to its source.
 * @returns The state marker, or a neutral marker for transitions and uncertain observations.
 */
export function resourceNodeIndicator(
  status: NodeStatus | undefined,
  connected: boolean,
): NodeIndicator {
  return (connected ? status?.state : null) ?? "neutral";
}
