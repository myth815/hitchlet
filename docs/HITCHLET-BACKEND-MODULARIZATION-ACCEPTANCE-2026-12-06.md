# Hitchlet 后端拆分首轮验收

2026-12-06（北京时间）。对应[后端拆分实施计划](HITCHLET-BACKEND-MODULARIZATION.md)的 Ticket 编排、计算规格、网络计划、存储挂载和 Windows → Hyper-V Ubuntu → Docker → TurboCli 主线。

## 实现边界

- Ticket 的 [申请](../apps/backend/src/workflows/rent-environment/request-environment.ts)、[调度预留](../apps/backend/src/scheduling/queue/ticket-scheduler.ts)、[交付](../packages/environment-lifecycle/src/delivery.ts)和[归还](../apps/backend/src/workflows/return-environment/return-environment.ts)由对应模块负责。HTTP 解析和返回原票，执行器负责原生资源与回执。申请、环境核验、终止的唤醒在持久提交后发出。
- [计算规格](../apps/backend/src/compute/specifications/provision-specification.ts)与[限额核验](../packages/resources/src/compute.ts)、[网络计划](../apps/backend/src/network/plans/provisioning.ts)、[存储挂载计划](../apps/backend/src/storage/mounts/provision-mounts.ts)经[环境合同](../packages/environments/src/provision-contract.ts)接入实际制备。原操作、绑定版本、冻结 JSON 与哈希继续使用原契约。SQLite 事务继续原子提交 Ticket、租约、环境、容量及回执。
- 本轮集中在租用和制备主线。管理侧配置、库存和其他平台用例的目录归位仍在整体计划后续切片。

## 软件验证

`pnpm format:check`、`pnpm typecheck`、`pnpm test` 均退出 0。全仓 1,587 项通过，5 项运行条件相关的测试跳过。新增集成验证覆盖通知未被消费时重启续办原制备、接用和清理，以及调用方修改异步结束命令的输入时仍只结束原票。

Studio 专用证据目录为同级 `.hitchlet-foundation-artifacts/20261206-windows-hybrid-next.YHykhzvs`。Hitchlet 候选保留 1,086 个源码与构建文件的清单，`hitchlet-candidate.sha256` 的 SHA-256 为 `0d0749a7546ef43e972bd4a23b6ad6ba56b0f63dbcb56d888d8618db1a787457`。软件检查记录位于 `verification/`。配套的 `@hitchlet/contracts` 和 `@hitchlet/sdk` 保存在 `hitchlet-sdk/`。

## 实机结果

| 环节                           | 本轮实测                                                                                                                                                                                                                                                              | 原始证据                                                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows → Hyper-V Ubuntu       | Hitchlet 创建了一台隔离的 4 vCPU／8,192 MiB Ubuntu VM。两次并发创建请求返回同一个操作。来宾的原生 Docker Engine 核验后登记到派生子池。                                                                                                                                | `controller/parent-create.json`、`parent-native-readback.json`、`docker-attach.json`                                                                                |
| Docker → TurboCli              | 两条真实云线分别通过四动作消费者 SDK 接用。两条容器启动时均无 IDE。子池占用 2,000 mCPU／2,048 MiB，Windows 根池维持父 VM 的 4,000 mCPU／8,192 MiB／12,288 MiB 磁盘预算。                                                                                              | `controller/capacity-active.json`、`turbocli/line-0-native-opened.json`                                                                                             |
| 同租约开启、关闭、重开 VS Code | A 在 Chrome 打开编辑器并从集成终端写入探针。关闭后旧路径 HTTP 409，两个旧 WebSocket 均关闭。重开为新的 IDE 运行，HTTP 200，原编辑可读。同一 Ticket、租约、分配和代次下，容器、镜像、启动时间、原任务 PID 的启动刻度与只读 ext4 挂载保持一致，重启次数始终为 0。       | `turbocli/browser-a-{opened,closed,reopened}.json`、`line-0-native-{opened,closed,reopened}.json`、浏览器截图和文件读回                                             |
| 独立与逐级回收                 | B 两次并行启用得到同一入口。父 VM 排空后先归还 A，B 的容器及工具挂载仍可用，子池只剩 1,000 mCPU／1,024 MiB，根池预算保持。归还 B 后，两张票均关闭、两容器消失、最后一个共享 loop 设备已释放。Windows 的 Hyper-V 与 CIM 均确认本轮父 VM 移除，根池和子池实际占用归零。 | `controller/capacity-after-a-return.json`、`capacity-released.json`、`parent-released.json`、`turbocli/line-{0,1}-returned.json`、`return-last-native-watch.ndjson` |

实机验证了并发创建和并发启用的幂等结果。通知遗漏与回执丢失在可控集成用例中验证。本次 TurboCli 使用独立联验快照，把既有消费者四动作与已实测的动态 IDE 实现组合，并接入本次构建的 SDK。隔离源码归档的 SHA-256 为 `5dea49a10f00ca04cba43aa6a6e7d9491d91c4f25164cca88dd84f5754022853`，来宾内 19 项定向测试通过。

## 证据与清退

证据目录中的 `ACCEPTANCE.md`、`ACCEPTANCE.json` 和 `acceptance-evidence.sha256` 保存完整实机回执与校验索引。42 项证据均通过 SHA-256 校验，清单摘要为 `2d84436a08e80149555c1cbd15051ff4d9c8edcb3446ea37d5052a089ce1d1bf`。

测试专用 Runtime、转发和 Studio 监听均已收尾，Windows 测试 VM 与本轮专用暂存目录已清理，验收凭据已撤销或清除。原封存模板保持关机，隔离账本、浏览器截图和原生读回继续保留。
