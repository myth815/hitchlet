/**
 * 消费者接入示例。只描述调用顺序，不创建网络客户端、不在导入时执行任务。
 * 真实客户端由已实现的 @hitchlet/sdk HitchletClient 提供并注入认证；可执行接入和管理恢复示例见 docs/api-sdk.md。此文件只做编译期调用合同校验。
 */
import type { ComputeClient, Id } from './public';

/** 使用同一受理键申请环境，保存 Ticket ID 供迁移或服务重启后查询。 */
export async function openDevelopmentEnvironment(client: ComputeClient, imageVersionId: Id, networkProfileId: Id, idempotencyKey: string) {
  const { ticket } = await client.tickets.acquire({
    image: { versionId: imageVersionId },
    resources: { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 20480 },
    networkProfileId,
  }, { idempotencyKey });
  return ticket;
}

/** Controller 确认首次接用并在冻结的使用期限内自动续租。 */
export function observeEnvironment(client: ComputeClient, ticketId: Id) {
  return client.tickets.get(ticketId);
}

/** 保存持久数据后申请归还，继续按原票查询回收结果。 */
export function returnEnvironmentAfterSaving(client: ComputeClient, ticketId: Id, idempotencyKey: string) {
  return client.tickets.end(ticketId, { idempotencyKey });
}
