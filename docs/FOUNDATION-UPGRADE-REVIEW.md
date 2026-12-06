# Hitchlet 接入 Foundation 的升级计划核查

2026-12-05。第一轮核查，供后续开工校准。目标是在保持实际租用、续租、恢复和归还行为的同时，把通用契约逻辑交给 Foundation。Hitchlet 继续作为独立的环境供给服务，与 TurboCli、其他 Agent 和人工消费者使用同一套资源生命周期。

## 1. 基线及已有计划

| 对象       | 核实结果                                                                                                                                                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Foundation | GitHub `main` 为 `55b20271143b9990610f405005affb4fc1b3fc4a`。TurboCli 正式联验使用同一提交制品。                                                                                                                                                                                                             |
| Hitchlet   | GitHub `myth815/hitchlet` 的联调分支 `baseline/turbocli-hitchlet-phase1` 为 `e08dca0cd52324226c3c4ec083d02045164e535c`。TurboCli 的 SDK、Contracts 和 Studio 联验均对应此提交。部分本地镜像仍停在父提交 `60723c3`。独立 `main` 为 `135128e8a2e8a913991a943d21459ee38701410a`。                               |
| TurboCli   | GitHub `baseline/turbocli-hitchlet-phase1` 为 `0563b22169227f69438f0695b5f13040beac8d80`。按 [已验制品和真实回执](https://github.com/DifferentiableAI/TurboCli/blob/0563b22169227f69438f0695b5f13040beac8d80/docs/handoff/TurboCli-Foundation-Studio-%E9%AA%8C%E6%94%B6%E7%B4%A2%E5%BC%95.md) 复核业务流程。 |
| 其他候选   | `codex/hitchlet-cloud-usability`、旧 `codex/architecture-rebuild` 和本地 native health 尚未提交的后续修改各自保留。实施时对照有用差异和测试，避免把这些历史分支直接拼成基线。                                                                                                                                |

[全自动节点接入计划](DEVELOPMENT-NEXT.md#当前唯一平台交付主线) 聚焦新主机、Runtime 和模板交付。历史架构重建 `d1efdbb` 补充了设备、Runtime、容量来源、环境和应用栈的关系。两份计划均需要新增 Foundation 的契约与现有租用闭环之间的接线。建议以实际联调过的 `e08dca0` 开始，先在独立测试实例使用新账本和合成数据，正式环境沿用现有数据保全约定，另行处理正在使用的老票、未完成操作、凭据和恢复记录。

## 2. 三类权威状态

| 层                  | 权威状态与完成时机                                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundation 契约     | `TicketManager` 管签发、接收、履行登记、转授、延期、到期、收回和结算。契约提交与原命令回执使用同一个 `ITicketStore` 修订。领域策略核对可授范围与真实证据。                                                     |
| Hitchlet 租约与资源 | 现有 `TicketStore`、`LeaseService`、`OperationWorker` 和 SQLite 继续管请求冻结、调度、容量预留、Provider 创建、`ready`、首次 `claim`、访问、续租、清理、删除查实和容量释放。对外 DTO、事件和错误沿原入口投影。 |
| 消费者业务          | TurboCli 管项目、任务、模型、云线和工作区。业务交付可引用 Hitchlet 资源租约和原回执。普通 SDK 或人工租客仍可独立使用 Hitchlet。                                                                                |

先测现有租约的状态转换，再绑定 Foundation 命令。`Accept` 是接收契约，实际接用需取得原 `claim` 回执。`Extend` 表示约定延长，租客可使用到的时间以最后 `confirmed` 的租期为准。现行回执对离线执行明确为 `not_guaranteed`。`ready` 是环境可以接用的技术状态，应继续走租约到期和收回，不能用 Foundation 的 `Submitted` 表达，后者会保留已经提交、等待验收的交付。只要 external create 可能发生，应先保留 `BeginFulfillment` 对应的持久履行意图和原操作身份。无分配、从未启动履行的排队取消仍可直接撤回。 [首次接用与续租](../apps/backend/src/tickets/lifecycle/leases.ts#L48) · [Foundation Ticket](https://github.com/DifferentiableAI/Foundation/blob/55b20271143b9990610f405005affb4fc1b3fc4a/README.md#ticket-契约)

## 3. 存储、回执和身份

- 在 Controller 实现 Hitchlet 专用 SQLite `ITicketStore`。优先复用现有写事务，将契约、回执和启动外部动作所需的原意图绑定。现有 `reserve` 继续原子提交 allocation、pending lease、operation、capacity claim 和 Ticket 事件。取得 SQLite 写锁后按真实时间窗裁决，写事务限于核对和落盘。Provider 调用在事务外进行，随后的写回核对分配、代次和控制版本。若实际事务入口无法一次提交，只使用现有操作账本保留可按原 ID 恢复的持久交接，并验证两侧提交后响应丢失。 [原子预留](../apps/backend/src/tickets/storage/ticket-store.ts#L636) · [原子回收](../apps/backend/src/execution/storage/operation-store.ts#L815)
- 契约当事人映射到稳定的消费者、个人或组织 ID。具体凭据、会话、记录操作者和授权仍由 Hitchlet 认证。按现有 `(consumer, route, key)` 规则生成并持久保存原命令 ID 和原输入。轮换凭据后，同一当事人能读回自己确认提交的命令。验不同当事人隔离、同键异输入和重启后重复请求。 [现有身份读取](../apps/backend/src/identity/storage/identity-store.ts#L12) · [原回执读取契约](https://github.com/DifferentiableAI/Foundation/blob/55b20271143b9990610f405005affb4fc1b3fc4a/packages/foundation/src/Tickets/Engine/TicketManager.ts#L440)
- 收回证据引用已认证报告者、原租约、allocation、generation、control version，以及关联的 create、cleanup 和资源清单。报告者被许可和证据被查实是两次不同判断。创建可能迟到或清理结果未知时，继续占用容量并沿原恢复记录对账。原 NAS 数据只按授权解绑，出盘结果单独读回。 [清理证明](../apps/backend/src/tickets/fulfillment/ticket-cleanup-proof.ts#L183) · [接用前归还证明](PRE-READY-CLEANUP-PROOF.md)
- `TicketManager` 提交事件可用于本地唤醒。持久操作扫描、事件游标、SSE 重连和 Runtime 重启仍读持久记录。测典型与较长历史下的延迟、写入量和并发下的 SQLite 锁时间，因为当前 `ITicketStore` 加载完整账本。只有实测出现问题，才决定按权责独立的租用域划分或讨论增量接口。同一转租树和共享物理容量仍须分别维持各自的一致性边界。 [存储端口](https://github.com/DifferentiableAI/Foundation/blob/55b20271143b9990610f405005affb4fc1b3fc4a/packages/foundation/src/Tickets/Model/Contracts.ts#L363)

## 4. 其他可复用的 Foundation 模块

| 模块                                         | 建议接点及边界                                                                                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Factory                                      | 在 Controller 组合入口有重复时复用 Provider／执行端构造。执行器仍由既有 dispatcher 按冻结的 `executionMode` 选择。重新组装或禁新建后，仍可观察、清理原分配。Provider 的异步关闭由宿主继续等待。 |
| DisposableGroup、Events                      | 用于本地同步订阅、监听器和计时器的释放，以及提交后可丢失的通知。Runtime 的跨进程认证、命令协议、SQLite SSE 游标、取消与排空沿用现有能力。                                                       |
| Identity                                     | 仅在有实际用途时复用进程内关系、寻址接口或新内部 ID 的类型。持久身份、租客访问权、设备配对、Agent epoch 和原生实例 ID 继续由 Hitchlet 权威来源管理。                                            |
| DirectedGraph                                | 可从同一份一致的 SQL 快照派生容量依赖图，做祖先、环和拓扑校验。设备承载、容量入账、共享底座清退和电源裁决保留现有事务事实。                                                                     |
| Serializer、数据结构、Variable／TextRenderer | 快照适合新只读诊断导出。现有 Zod、HTTP、哈希、SQLite 和 Runtime 执行日志保留现有格式。没有实际模板消费者就先保留类型化配置和参数。其余容器按真实调用点引入。                                    |

先由 `@hitchlet/backend` 依赖固定 Git 提交打包的 Foundation ESM 制品。公开 SDK、Contracts 和离线 Runtime 先沿用现有依赖闭包。Hitchlet Node 24、TypeScript 5.9 满足版本要求。Controller Dockerfile 在全源码复制前安装，需把 Foundation 制品提前复制到正确路径，再验证 `pnpm deploy --prod` 成品从空目录冷启动。若后来 SDK 或 Runtime 真需要 Foundation，则同步核对独立离线发行包及配对包。改造的手写 TypeScript 按 [Foundation 编码风格](https://github.com/DifferentiableAI/Foundation/blob/55b20271143b9990610f405005affb4fc1b3fc4a/CODING_STYLE.md) 写。Foundation 风格的集成模块及对应测试由 `pnpm foundation:style:check` 检查，避免 Prettier 改写 Allman 排版；现有格式命令继续检查仓库其余内容。风格与行为变化使用独立提交。 [Controller 构建](../Dockerfile#L4) · [Runtime 打包](../scripts/package-runtime.mjs#L88) · [格式命令](../package.json#L14)

## 5. 施工与验收顺序

1. **固定输入并建立业务对照。** 以 `e08dca0` 加已独立确认的必要修复为候选起点。用普通 API／SDK 固定原请求、响应、分页、清理证明和错误语义。固定 Controller、Runtime、SDK／Contracts、Foundation 与 Studio ARM64 Worker 的源码 SHA 和实际制品摘要。核对 TurboCli 的 vendor 锁和 Center 真正加载的 SDK 入口与摘要。保留真实消费链已验行为，包括原 deadline 下 Docker 镜像健康等待、MBP 的 OCI index／普通 bridge 特殊部署行为及各后端各自已有的证据。 [消费端状态](CONSUMER-READINESS.md) · [Studio 已验基线](https://github.com/DifferentiableAI/TurboCli/blob/0563b22169227f69438f0695b5f13040beac8d80/docs/handoff/TurboCli-Foundation-Studio-%E9%AA%8C%E6%94%B6%E7%B4%A2%E5%BC%95.md)
2. **接通单租约。** 沿现有入口跑通申请、排队、原子预留、启动、ready inventory、claim、执行和最后确认的续期，最后同票归还。覆盖超过首次接用窗口、续租 pending、到期与重启、创建或提交回执丢失、清理未知及错代次回执。按既有合同区分 ready 清理、接用前 `not_created`／`reclaimed` 及无 allocation 的取消。没有删除或从未创建的确证前保持占用。确认两个运行互不影响，重复操作读回原回执。
3. **再实现转租和逐级收回。** 用 A→B→C→D 实际核对签发、受限转授、父期限和范围、兄弟竞争及父收回与子续期并发。先用独立可回收的子环境验证物理分配和收回。若同时接同一环境的受限转授，先确认有可独立撤销的访问材料，归还叶票只撤叶权限，共用环境继续按其实际分配计量。契约转授树、物理依赖图和身份组织关系分别记录。父约只在要求的子约已结算、自己应还的资源有证据时结算。
4. **从真实消费端联验。** 在 Studio 隔离实例用 Portainer／Docker、既有 Worker 和 WorkNAS 授权目录，跑真实镜像资格、短期租用、Git／文件写读及同票归还。用 TurboCli Center 和普通 SDK 各验证一条实际租用。实测原命令丢回执的恢复，以及 Hitchlet 已归还而 Center 尚未卸载时的跨层恢复。核对原租约、proof、身份／路由和 ext4 卸载。Tart、Hyper-V、双成员网关、宿主安装或电源只有在改到对应共享链路时进入实机复验。现行 SDK ready 清理证明的主要已验路径仍是 Portainer。
5. **候选确认与交接。** 记录冻结 SHA、各包与 OCI 摘要、实跑及跳过、真实测试票与证明。测试独立旧版本、空库和升级后的读回。若要覆盖现役数据库，先按旧票和未完成动作对账，核备份及回退是否可恢复。无法安全向旧版读回的新写入准备受控停写与恢复路径。真实证据达到本轮范围后再发布。

## 本轮证据与后续边界

在干净的 `e08dca0` 检出中使用冻结依赖构建 Controller 及其依赖，运行 Ticket、续租后台、SQLite 原子操作、清理证明和 Provider 集成夹具，共 **200/200**。SDK 的 9 个套件 **76/76**。Foundation 的消费者及 SQLite 适配测试 **15/15**。本轮结果用于比较升级前的行为，实际接线后的 Controller 和真 Provider 流程仍需上面的验收。Hitchlet 产品源码与在途改动均留在原工作状态。

首轮工作围绕契约和物理归还闭环。现有节点接入继续使用已经明确的范围。更广的云供给、Stack 编排、快照和新电源策略维持各自需求和验收节奏。只有出现能由多个上游共享的抽象缺口，或 Foundation 本身的缺陷，才评估基础包改动。

## 逐级转租的接口和事务边界

- 由已接用的持有者签发给指定消费者的邀请，由接收者本人用原 `AcquireRequest` 兑换。签发和持久邀请随同一个 Foundation `Offer` 提交。兑换按接收者原有权限和配额校验，在创建排队票的事务里锁定邀请和当前祖先授权。尚未兑换的邀请只占父约的可转授额度。候选中的 `canDelegate:false` 已随原契约冻结，之后只给新授权开启转授。
- 同一父子链共享根账本，保留每个契约 ID 与独立物理票、allocation 和 lease 的对照。一套祖先查询用于预留、首次接用、访问和续租。允许到期时间取邀请、当前租期和祖先最后确认租期的最早值。父约缩短或收回后，Controller 立即拒绝新增访问和续租。已发凭据由既有回收流程撤销，历史成功回执仍按原键读回。
- Foundation 推进整支收回。每个物理子环境按自己的 allocation、代次和清理证明完成回收。父契约等应结算的子约，物理容量按各自的删除证据释放。自动结算要有签发方签约时授予的明确代办权，并记录实际执行者。公共 API 联验使用 A→B→C→D，至少同时覆盖父收回对正在续租的子票、兄弟争用和叶票清理未知三种情况。
