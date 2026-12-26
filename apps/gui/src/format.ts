import {
  EnvironmentAvailability,
  EnvironmentPhase,
  EnvironmentReturnProgress,
  type EnvironmentView,
  type ConsumerTicketStatus,
} from "@hitchlet/sdk";

/**
 * Labels the consumer-visible Ticket result or preparation step.
 * @param status - The verified public Ticket status.
 * @param progress - The server's optional pending detail.
 * @returns A display label for the Ticket.
 */
export function consumerTicketLabel(
  status: ConsumerTicketStatus,
  progress?: "queued" | "preparing",
): string {
  if (status === "pending")
    return progress === "preparing" ? "准备环境" : "等待中";
  return {
    ready: "使用已授权",
    closing: "回收中",
    closed: "已结束",
    failed: "交付失败",
  }[status];
}

export function phaseLabel(phase: string) {
  return (
    (
      {
        queued: "排队中",
        reserved: "已预留",
        provisioning: "准备环境",
        ready: "可接用",
        releasing: "回收中",
        released: "已释放",
      } as Record<string, string>
    )[phase] ?? phase
  );
}

export function cleanupLabel(status: string) {
  return (
    (
      {
        not_needed: "无需清理",
        pending: "等待清理",
        running: "清理中",
        blocked: "清理受阻，仍占用资源",
        complete: "清理完成",
      } as Record<string, string>
    )[status] ?? status
  );
}

export function reasonLabel(code: string) {
  return (
    (
      {
        environment_unsupported: "当前没有对应的环境能力",
        capability_tags_unavailable: "等待符合能力标签的 Engine",
        project_workspace_unsupported: "该 Engine 无法挂载所选工作盘",
        guest_os_unsupported: "当前执行实现尚不支持该客体 OS",
        environment_kind_unsupported: "当前实现不支持该环境类型",
        tart_contract_unsupported:
          "Tart 当前需要整核 CPU、SSH、尽力临时盘且无托管挂载",
        capacity_exhausted: "可用容量不足，等待已有资源归还",
        capabilities_expired: "能力观测已过期，等待刷新",
        execution_mode_disabled: "对应执行实现当前未启用",
        awaiting_scheduler: "等待调度器分配",
        no_matching_node: "没有匹配的节点",
        insufficient_capacity: "可用资源不足",
        image_unavailable: "镜像暂不可用",
        network_profile_unavailable: "网络配置不可用",
        scratch_limit_unverified: "临时盘硬限制未验证",
        provider_unavailable: "执行后端不可用",
        cleanup_blocked: "存在尚未回收的资源",
        inspection_unknown: "资源状态尚未查实",
      } as Record<string, string>
    )[code] ?? code
  );
}

export function terminalLabel(reason: string | null) {
  if (!reason) return "无";
  return (
    (
      {
        consumer_release: "用户确认归还",
        consumer_cancel: "用户取消",
        queue_timeout: "排队超时",
        provision_timeout: "环境准备超时",
        provision_failed: "环境准备失败",
        unclaimed_timeout: "未按时接用",
        lease_expired: "租约到期",
        max_lifetime: "达到总寿命上限",
        resource_lost: "资源丢失",
        admin_revoke: "管理员撤销",
      } as Record<string, string>
    )[reason] ?? reason
  );
}

export function dateLabel(value: string | null) {
  return value ? new Date(value).toLocaleString("zh-CN") : "—";
}

export function capacity(value: {
  cpuMillis: number;
  memoryMiB: number;
  scratchMiB: number;
}): string {
  return `${value.cpuMillis / 1000} vCPU · ${value.memoryMiB} MiB 内存 · ${value.scratchMiB} MiB 临时盘`;
}

export function environmentStatus(environment: EnvironmentView): string {
  const lifecycle = environment.lifecycle;
  if (!lifecycle) return "状态未提供";
  if (lifecycle.phase === EnvironmentPhase.Released) return "已释放";
  if (lifecycle.returnProgress === EnvironmentReturnProgress.Blocked)
    return "清理受阻";
  if (lifecycle.phase === EnvironmentPhase.Reclaiming) return "回收中";
  if (lifecycle.phase === EnvironmentPhase.Draining) return "排空中";
  if (lifecycle.availability === EnvironmentAvailability.Available)
    return "运行中";
  if (lifecycle.availability === EnvironmentAvailability.Unknown)
    return "待查实";
  if (lifecycle.availability === EnvironmentAvailability.Unavailable)
    return "当前不可用";
  return "准备中";
}

export const operationStates = {
  planned: "等待执行",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  unknown: "待查实",
  cancelled: "已取消",
} satisfies Record<
  NonNullable<EnvironmentView["latestOperation"]>["state"],
  string
>;

export const operationNames: Readonly<Record<string, string>> = {
  "allocation.provision": "准备环境",
  "allocation.cleanup": "回收环境",
};
