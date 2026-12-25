# Hitchlet 工作区包及存储边界

Hitchlet 后端在一个服务中装配工作区包。包公开的是业务输入、结果、类型和必要的依赖端口。入口导入时没有连接数据库、启动 Worker 或访问 Provider 的副作用。直接引用这些包的测试放在包旁边。

## 业务目录和可独立引用的包

`apps/backend/src` 是可执行应用的入口，目录按业务组织。最终由它选定数据库、Provider、时钟和配置，装配业务与 HTTP、CLI、后台进程。工作区包拥有规则、用例、状态和依赖端口。原生 Provider 和数据库实现也属于工作区包。业务包可以脱离后端、驱动及公网服务独立测试。后端当前按装配、入口和跨域用例组织，见[源码与业务所有权](HITCHLET-BACKEND-MAP.md)。

### 第一批

| 包入口                                                | 提供的能力                                                                         | 装配依赖                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `@hitchlet/resources/compute`、`/network`、`/storage` | 计算规格与限额、网络授权、存储挂载计划                                             | 现有 contracts。调用方传入领域数据，数据库行映射在后端。                           |
| `@hitchlet/capacity`                                  | 容量运算、人机共用和观测新鲜度判定                                                 | 调用方传预算、占用与观测。数据库里的原子预留由 Hitchlet 执行。                     |
| `@hitchlet/scheduling`                                | 通用队列顺序、节点匹配、能力与唤醒条件                                             | Ticket 模块传入候选和事务端口，SQLite 持有实际的预留写入。                         |
| `@hitchlet/tickets`                                   | 申请、单票契约、查询、命令与回执、到期、终止和归还对账                             | 消费业务 Contract，沿用 Foundation 契约和事件。SQLite 持有配套写入和原子账本事务。 |
| `@hitchlet/execution-contract`                        | 计划、Provider 操作口和原生回执                                                    | 调用方实现自己的 Provider。                                                        |
| `@hitchlet/environments`                              | 环境计划、资源清单及分页查询                                                       | 查询服务注入 `EnvironmentReadStore`。                                              |
| `@hitchlet/tooling`                                   | 同租约的通用只读工具包挂载与原操作重试                                             | 注入 Lease 授权、`ToolActivationStore` 和 Runtime 挂载。                           |
| `@hitchlet/sqlite`                                    | Hitchlet 的 SQLite Worker、初始化与迁移、备份、Foundation 同写锁提交和安装标识存储 | 数据库实现，仅由应用装配和存储适配层引用。                                         |

### 第二批

| 包入口                            | 提供的能力                                                   | 后端接入                                                                                    |
| --------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `@hitchlet/identity`              | 访问凭据校验、主体构造与鉴权错误                             | Fastify 请求映射及凭据、会话的持久实现留在 `identity`。                                     |
| `@hitchlet/access`                | 租约访问规则、角色权限范围与控制台帧处理                     | 连接、凭据签发和访问数据适配留在 `access`。                                                 |
| `@hitchlet/audit`                 | 管理命令重放裁决与回执构造                                   | 审计查询和命令日志落库留在 `audit`。                                                        |
| `@hitchlet/inventory`             | 节点 Agent 配对、登记、可信主机观测与节点能力核验            | Host Agent 凭据及事务仓储由 `inventory` 实现。                                              |
| `@hitchlet/images`                | 镜像缓存及回收、镜像引用、启动配方与 OCI 平台规则            | 镜像目录、资格执行与 Provider 接线留在 `images` 和管理工作流。                              |
| `@hitchlet/maintenance`           | 本地维护编排及电源裁决，电源规则经 `/power` 导入             | 恢复审批、历史留存、主机电源握手归维护包。后端接入持久化、文件系统和设备。                  |
| `@hitchlet/leases`                | Lease 使用窗口、首用、续租及原提案恢复                       | Lease 规则消费具名事实和事务端口。与 Ticket 和 Environment 的首用及交付联动由原子写入完成。 |
| `@hitchlet/execution-engine`      | 运行时登记、执行模式选择、Provider 派发                      | `execution` 注册实际 Providers、持有原生凭据与作业凭证。                                    |
| `@hitchlet/environment-lifecycle` | 交付与初次接用窗口、资源失联终止、确认回收和归还后的契约对账 | 执行 Worker 与 Ticket 服务注入原有事务仓储和提交后事件。                                    |

两批原包完成合并审查后，`platform-policy` 中的角色范围、镜像配方、节点能力证明和电源裁决分别归到对应业务包。环境、调度和 Provider 共用执行契约。Ticket 的受理、单票规则和生命周期现统一由 `@hitchlet/tickets` 提供，内部按 `admission`、`contract`、`policy` 和 `lifecycle` 组织。首用、续租和使用时序由独立的 `@hitchlet/leases` 提供。两个包通过 Contract 与装配层协作。

业务包可单独构建和跑测试。例如：

```sh
pnpm --filter @hitchlet/resources... build
pnpm --filter @hitchlet/resources test
pnpm --filter @hitchlet/environment-lifecycle... build
pnpm --filter @hitchlet/environment-lifecycle test
```

Hyper-V Ubuntu 的[环境状态](../packages/environments/src/hyperv-ubuntu.ts)、[下级 Docker 容量](../packages/capacity/src/delegated-pool.ts)和[受管 Docker Engine 证明](../packages/provider-docker/src/hyperv-ubuntu.ts)分别归环境、容量与 Provider。后端编排预留、绑定和排空，SQLite 在既有事务中提交父子关系及容量记录。

## 数据库替换边界

- 业务代码调用具名端口。环境查询复用同一分页逻辑，测试可用内存读仓库，后端使用 SQLite 读仓库。工具挂载逻辑负责原操作重试，持久实现负责在同一事务复核租约并提交确认和幂等回执。
- 访问资格使用领域时间和布尔标记，身份接收已解码的 scope，管理审计区分命令重放事实与读回回执。适配层只在确认是原命令的完成回执后解码响应。
- 交付接收已获批的租期，网络、存储计划接收解码后的配置。SQLite 列名、`bigint`、原始 JSON 字符串和错误解释放在对应适配器。既有资源快照与哈希编码继续按原格式保存。
- 持久化实现内部可以使用参数化 SQL。各领域继续把具体 SQL 放在自己的存储适配中，SQLite 的查询、行映射、驱动、连接、写锁、迁移和备份统一由 `@hitchlet/sqlite` 提供。启动和 Provider、Host、维护适配共用一个安装身份及 epoch 查询，事务中的条件仍在写锁内判断。
- 申请占位和归还结案共享数据库事务。预留、分配、票据状态和执行意图一起提交。回收证据确认后提交容量释放和契约结案。Foundation 回执、版本检查和时钟裁决沿用同一写入边界。
- 业务包定义读事实与写意图所需的接口。数据库替换时，应用入口接入提供相同端口的新适配器。端口以领域事实和操作结果为参数，不暴露表名、行对象、驱动错误、数据库时间语法或跨应用传递的事务句柄。测试比较同一组并发、原子性和恢复契约。需要处理原有数据时，资产、账本、回执与活动租约的迁移另作为适配层工作。

## 第二批验收

2026-12-06，冻结安装、格式和类型检查通过。全仓测试 1,630 项通过，5 项跳过。TurboCli 工作区工具的 10 项测试通过，覆盖在干净工作区按依赖顺序构建后测试目标包。

独立生产安装包和 Linux ARM64 Docker 镜像均用临时 SQLite 启动。通过真实 SDK 确认同一张 Ticket 从等待到就绪、归还中、已关闭，重复申请和结束沿用原票，最终读回资源清理完成。镜像内的 11 个新包入口及子入口均可导入，10 份 SQLite 迁移均随包交付。Docker 验收使用 Simulator，Windows 原生执行链路见[首轮实机报告](HITCHLET-BACKEND-MODULARIZATION-ACCEPTANCE-2026-12-06.md)。

## 合并后复验

2026-12-06。身份的默认权限和管理侧的权限上限共用访问包中的角色定义，环境分页消费适配器已经校验的环境记录。复查工作区源代码导入、重导出与类型引用，22 个工作区单元的依赖无环。检查 350 个源码文件的运行时导入，无循环。原子预留、交付、撤销、回收和基础契约提交继续由原事务持有。

冻结离线安装、格式、类型检查均通过。全仓 1,631 项通过、5 项跳过，TurboCli 工作区工具 10 项通过。独立生产安装包及 Linux ARM64 镜像 `sha256:01dcb7f4c1659410b32a23d247df522c5b4982ba3da24cf8c6875e904d0420bd` 都从正常入口启动，真实 SDK 经过等待、就绪、归还中和关闭，重复申请与结束沿用原票。停止各自测试实例后只读账本，均为一个分配、零活跃容量占用，创建与清理各成功一次。两次验证使用隔离 Simulator。

## 统一基线推送前复验

从独立干净检出冻结安装后，构建、类型和格式通过。全仓 1,631 项通过、5 项跳过，工作区及制品工具 25 项通过。可搬迁生产制品验证了 18 个生产依赖包的 28 个导出入口，并逐份比对了 10 项随包迁移。

配套 SDK 在独立生产制品的 Simulator 模式中沿同一张原票完成申请、列表、查询和提前结束。重复申请、重复结束、分配及成功清理各只有一条原记录。终态为已关闭，已清除分配并释放全部本轮容量。原生 Provider 凭据继续以各自实机报告为准。

## 当前边界

| 能力                                           | 业务包及端口                                                                                                                                                                                                  | 适配与装配                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket 提前结束、撤回及命令回执                | [终止用例](../packages/tickets/src/lifecycle/termination.ts) 使用 `TicketTerminationStore`，[回执与重放](../packages/tickets/src/lifecycle/commands.ts) 使用 `TicketCommandJournal` 和 `TicketCommandReads`。 | [SQLite 终止](../packages/sqlite/src/tickets/termination-store.ts) 负责投影授权范围、事务版本和原子写，翻译版本竞争。入口实例化适配器。事件在成功提交后通知。                                                                                                                                                                                                                                                     |
| 队列调度                                       | [队列编排](../packages/scheduling/src/queue.ts)按候选顺序尝试预留，接收候选和事务结果、记录版本变化后的评估。                                                                                                 | [Ticket 调度](../packages/ticket-admission/src/admission/scheduler.ts)通过 Contract 读取冻结的申请和候选。SQLite 适配器原子提交预留与 Foundation 命令。                                                                                                                                                                                                                                                           |
| Ticket 入队、预留、读取、续租、Foundation 账本 | Foundation 持有账本语义。现阶段候选事实适配和票据读模型仍读取 SQLite 投影。                                                                                                                                   | [SQLite 适配入口](../packages/sqlite/src/tickets/index.ts) 持有这些短事务、主机准入快照和写锁校验。预留、分配、容量、租约和执行意图仍在原事务内。                                                                                                                                                                                                                                                                 |
| 租约访问签发                                   | [访问签发用例](../packages/access/src/lease-access-issuance.ts)处理签发、权限复查、回执与私钥读取时机。                                                                                                       | [访问装配](../apps/backend/src/bootstrap/access/ssh-access.ts)从 SQLite 投影当前租约与权限，接入由应用提供的密钥读取。                                                                                                                                                                                                                                                                                            |
| 镜像资格                                       | [资格用例](../packages/images/src/qualification.ts)消费已解码的镜像、运行时与授权事实，生成原资格意图和后续检查，[资格生命周期](../packages/images/src/qualification/termination.ts) 决定终止和清理意图。     | [SQLite 验证适配](../packages/sqlite/src/images/validation-store.ts)持有解码、版本栅栏和原子预留。                                                                                                                                                                                                                                                                                                                |
| 运行时执行尝试                                 | [执行引擎](../packages/execution-engine/src/operation-attempt.ts) 持有进程内并发保护、重试与提供者回读选择。接受已领取的操作事实和绑定到原操作的效果。                                                        | [Worker](../packages/execution-engine/src/operation-worker.ts) 通过[执行端口](../packages/execution-engine/src/operation-store.ts)执行领取、冻结计划重建和原操作恢复。应用连入跨域交付和清理确认。[后端装配](../apps/backend/src/bootstrap/providers/operation-worker.ts)注入持久化、各领域及运行时实现。[SQLite 仓储](../packages/sqlite/src/execution/operation-store.ts)负责领取、行解码、版本校验和原子写入。 |
| Docker、Hyper-V 和 Tart                        | 使用既有 `ExecutionPort`。Provider 从注入的端口取得运行时组件与访问材料。                                                                                                                                     | [Docker](../packages/provider-docker/src/index.ts)、[Hyper-V](../packages/provider-hyperv/src/index.ts) 和 [Tart](../packages/provider-tart/src/index.ts) 各自持有原生调用与回执，共用 [SSH 就绪传输](../packages/provider-ssh/src/index.ts)和 [Runtime 客户端](../packages/runtime-client/src/index.ts)。应用解析运行时连接和凭据，再装配各 Provider。                                                           |

迁移判断以真实依赖方向为准。一个包能从自己的入口编译、用替代端口运行，并只从公开入口被上层引用，才算把对应职责迁出。旧目录中剩余的消费端接线仍应能定位到它使用的业务包、共享事务和物理适配。

## 单张 Hitchlet Ticket 的对象边界

| 对象        | 持有的事实与操作                                                                                                                                                                             | 持久提交                                                                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 申请        | 需求、申请人、原请求键及受理或拒绝回执。`RequestAdmission` 提供 `acquire`、`preview`。                                                                                                       | 受理时，原请求、冻结授予、签发命令与回执一起写入。驳回保留申请结果。                                                                    |
| Ticket      | 基于 Foundation 的单张契约快照，持有票号、参与方、条款、状态、修订与履约和收回事实。`HitchletTicket` 提供 `offer`、`beginFulfillment`、`accept`、`recall`、`confirmReturn`、`settleReturn`。 | 对象从已提交修订产生契约命令。Foundation 验证参与方、合法迁移与证据，再和原回执原子提交。需要与资源动作一同提交的写入由集成适配器接入。 |
| Lease       | 使用授权、首次接用、已确认期限与版本。`LeaseService` 提供 `renew`、`get`，后台用 `maintainAutomatically` 和 `reconcilePending` 续接。                                                        | 使用时间和版本在写锁内核对。首次接用的原事务同时提交 Foundation 接受命令。                                                              |
| Environment | 资源分配、代次、真实制备结果与核实归还的证据。交付走 `DeliverEnvironment.begin`、`confirm`，物理收尾走现有 `completeReturn`。                                                                | Provider 在写锁外执行。清理查实后先记录事实并释放容量，票据适配器据此恢复确认和结案。                                                   |

业务命令依赖已经认证的身份。[单票公开入口](../packages/tickets/src/contract/index.ts)为 `@hitchlet/tickets/contract`。Ticket 对象只接收契约条款和履约证据，判断单张票的动作。授予选择、实际租期、资源发现、SQL 和事件投递由调用方各自负责。

### 单票公开方法

| 调用                                                       | 用法                                         |
| ---------------------------------------------------------- | -------------------------------------------- |
| `HitchletTicket.offer(commandId, scope, consumerId)`       | 在批准条款后准备控制器签发的根票。           |
| `new HitchletTicket(snapshot)`                             | 从 Foundation 的一个已提交修订恢复单票对象。 |
| `ticket.beginFulfillment(commandId, reporterId, evidence)` | 使用已认证报告者和履行证据准备登记履约。     |
| `ticket.accept(commandId, consumerId)`                     | 使用已认证的消费者 ID 准备接用当前待接收票。 |
| `ticket.recall(commandId, actorId, reason)`                | 使用已认证的当事方准备收回。                 |
| `ticket.confirmReturn(commandId, reporterId, evidence)`    | 准备对原收回意图提交归还证据。               |
| `ticket.settleReturn(commandId, actorId, evidence)`        | 在归还确认提交后准备由签发人结案。           |

提交使用 `TicketManager.execute(command)`，未知结果使用同一份命令重放。若只读取已经提交的回执，可用 `TicketManager.getReceipt(commandId, actorId)`。准备新动作前要重新读取已提交修订。方法返回 `undefined` 时，当前快照没有该动作待处理，调用方据此结束扫描或报告状态变化。权限、证据和版本仍由 Foundation 裁决。

归还编排通过 [TicketReturnEvidenceSource](../packages/contracts/src/ticket-return.ts) 读取待处理收回及已核实的归还证据。[SQLite 实现](../packages/sqlite/src/tickets/return-evidence.ts)在一次查询里匹配同一原分配和代次的环境、租约及成功清理操作，由后端装配时注入。Ticket 负责把符合条款的证据交给 Foundation 结案。

首次接用通过 Contract 的确认首用接口发起。SQLite 适配器在同一写锁核对原票、消费者、代次、决策类型和截止时间，并一次提交租约、Foundation 接受和原回执。配套 SQL 由 SQLite 适配器内部组装。

多级转租沿用 Foundation 的同账本转授。普通申请可以用 `delegable: true` 开启转授。已经接用且仍有效的持有人可通过 `ticketDelegations.grant` 给指定消费者签发子票，允许再转授的子票也可以签发下一层。调用同一个入口即可形成二房东、三房东及更深的契约链。签发方可查询和收回自己直接签发的票，新持有人用原有 Ticket 接口查询、接用和结束。

Ticket 依据上级的冻结条款、已确认的剩余租期和同级在途额度裁决授予。子票使用现有队列独立分配环境并实际占用资源。原票的凭据、持久存储挂载和加速器授权不下传。子票期限同时受不可变授予截止和每个上级当前使用权约束。上级续租不会增加已签发子票的原授予期限。

签发时，子票、原申请回执及根账本索引与 Foundation 命令原子提交。签发人持有原申请键和结果，重复提交按原收件人及请求内容核对。签发人主动收回时，审计记录保留该签发人的身份和转租收回动作。上级终止或使用权失效会停止下级的新使用授权，其后沿现有执行路径清退。无分配的子票直接关闭，已分配的子票以物理清理证据结案。每一层等直接子票归还并完成契约结算后再收回自身。历史保留按同一根账本处理。Hyper-V 的父子资源容量、排空和回收语义继续由原资源模块负责。

## 剩余业务边界和迁出次序

| 子域                   | 业务所有权与需要的端口                                                                                                                                                                                                                                                                                                                                                           | 写入与恢复边界                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 申请、冻结授权与调度   | `ticket-admission` 持有受理、授权规则和 Ticket 特定的候选预留编排，`scheduling` 提供通用候选顺序、匹配与唤醒算法。[申请](../packages/ticket-admission/src/admission/index.ts)和[队列调度](../packages/ticket-admission/src/admission/scheduler.ts)已按具名端口接线。[候选评估](../packages/ticket-admission/src/admission/matching.ts)接收后端装配的执行、镜像、库存和维护检查。 | 申请重放、受理与原拒绝回执一次判定。预览由活跃候选提供；预留适配器在同一写锁重验候选、主机同意、容量与版本，并保存 Foundation 命令和原执行意图。     |
| 接用、续租与读模型     | `leases` 持有首用、续租及原提案恢复。Ticket 通过具名读端口取得票据、资源和租约事实，使用窗口由 Lease Contract 判定。                                                                                                                                                                                                                                                             | 新提案、旧租期、决策截止、接用窗口在写锁内核验。迟到回执读原操作。                                                                                   |
| 环境、交付与归还证据   | `environments` 组合计算、网络和存储。资源包负责各自的计划与约束；`tickets` 校验 [就绪](../packages/tickets/src/fulfillment/ticket-ready-inventory.ts) 和 [清理](../packages/tickets/src/fulfillment/ticket-cleanup-proof.ts) 所需的证据。环境查询从仓储取得节点和关系。                                                                                                          | 版本、身份、代次、运行时修订与冻结契约来自同一快照。清理证明、物理状态和容量释放按原事务提交。契约对账随后读已提交证据，使用原清理操作 ID 幂等结案。 |
| 资源执行与恢复         | `execution-engine` 接手剩余的计划重建、未知结果恢复和回执采信。原生 Provider 报告资源身份与实际证据，机器与连接通过具名事实端口读取。                                                                                                                                                                                                                                            | 操作 ID、owner token、操作版本和控制版本随效果回传。Provider 调用在写锁外进行。释放和接管从原持久操作恢复。                                          |
| 镜像、库存与维护       | `images` 持有镜像资格和发布语义，`inventory` 持有登记、心跳、节点能力，`maintenance` 持有维护与电源语义。管理入口负责鉴权与装配。                                                                                                                                                                                                                                                | 镜像预留、发布的版本条件及资源退场保留原子边界。主机 epoch、序列和观测一起提交。维护标记、Admission 及已有分配在同一次决策中验证。                   |
| 身份、访问、工具和审计 | `identity`、`access`、`tooling` 和 `audit` 接管剩余的业务服务、回执和投影。密钥载体和置备客户端由适配器提供。                                                                                                                                                                                                                                                                    | 访问发放、工具开关和权限撤销沿用原租约与 generation。审计和回执随原操作保存。                                                                        |

对外 Ticket 生命周期由 SDK 的申请、单张查询、我的票和提前结束组成。首用、续期和清退由后台根据租约及执行事实推进。交付清单、归还证明和已分配环境的访问、工具操作仍经各自的集成接口提供。包内测试分别验证状态、竞态、权限和恢复。真实 Windows → Hyper-V Ubuntu → Docker → TurboCli 联验单独留下构建、同票、资源和回执证据。

## 本次申请、续租与执行恢复接续

- [Ticket admission](../packages/ticket-admission/src/admission/index.ts)持有受理、拒绝、同键重放、预览和候选优先级。授权与资源冻结从具名事实端口读入。原票与 Foundation 账本、请求回执仍在原事务落盘，并发时返回实际获胜的 Ticket。
- [续租](../packages/leases/src/renewals.ts)持有提案、竞态结果、首领用、自动续租与决策。业务包读取 [RenewalStore](../packages/leases/src/renewal-store.ts) 的语义快照。SQLite 检查原租约期限、提案截止、版本和首次接受窗口，首次接受与 Foundation 契约同一事务提交。Ticket 的到期扫描和写入由 [SQLite 适配包](../packages/sqlite/src/tickets/deadline-store.ts)衔接。排队票发生预期的并发更新时，后续到期票仍继续处理。
- [执行引擎](../packages/execution-engine/src/index.ts)持有计划、库存身份核验、耗尽尝试后的恢复、从操作栅栏到交付确认的流程，以及巡检扫描、认领、原环境身份与证据决策。[环境生命周期](../packages/environment-lifecycle/src/cleanup-recovery.ts)处理未知创建、资源回收次序和读回缺席。执行 Worker 按原事务映射 SQLite 效果。一般执行队列认领、交付写入及验证预约重试仍有应用编排。
- 当前候选的后端进程与配对 SDK 在 Studio 的独立存储上走通同一张票。重复申请和提前结束返回同一张票，状态依次为等待、就绪、归还中、已关闭。这次使用 Simulator 执行器。
- Windows 主机通过只读预检，封存 Ubuntu 模板关机且可找到，Default Switch 在位，隔离端口检查为空。该预检未开启新来宾，不能替代本候选的实机执行与归还。

## Ticket、Lease 与 Environment 的业务 Contract

| 调用                                                                            | 业务所有者                                                                                   | 写入与恢复                                                                                                         |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [申请和候选预留](../packages/contracts/src/ticket-admission.ts)                 | Ticket Admission 负责受理、预览和原回执。Scheduling 负责从队列候选推进预留。                 | SQLite 在旧事务内提交票据、配套记录和 Foundation 命令。调度重验授权、版本、配额和容量。                            |
| [Ticket 查询与提前结束](../packages/contracts/src/ticket-operations.ts)         | Tickets 提供票的当前状态和终止动作。当前能否使用 Lease 由 Lease 的策略判定。                 | 终止意图与原幂等回执一起保存。HTTP 进行鉴权、校验和响应映射，从装配层接收业务接口。                                |
| [Environment 交付与 Lease 首用](../packages/contracts/src/lease-environment.ts) | Environment Lifecycle 提交验证过的交付事实。Leases 计算初始使用窗口并确认首用。              | 一次交付同时写入原操作、环境账、Lease、容量、Ticket 和就绪事件。确认首用一次写入 Lease、原回执与 Foundation 接受。 |
| [归还及契约对账](../packages/contracts/src/ticket-return.ts)                    | Environment Lifecycle 协调确认归还。Tickets 根据已提交的清理证据完成 Foundation 召回和结算。 | Provider 操作由执行器恢复。物理归还与容量释放先落库，后续对账可以用同一操作证明恢复。                              |
| [环境查询](../packages/contracts/src/environment-query.ts)                      | Environments 为 HTTP 提供范围内的环境查询。                                                  | SQLite 查询适配器负责持久快照，查询接口没有写入权限。                                                              |

同样的接线已用于[租约访问](../packages/contracts/src/lease-access.ts)和[资源审计事件](../packages/contracts/src/resource-events.ts)。访问凭据和 Hyper-V 控制台共用已解码的票、租约及目标事实，原归属、代次、撤销及执行后复查继续生效。审计包共用分页和实时读回，SQLite 负责限定可见事件并解码持久记录。

### 本轮验证

- 在 Mac Studio 上使用本机 HTTP、文件型 SQLite、持久 Simulator 和同工作区 SDK。原 Ticket 在 Controller 重启后继续履行并归还。重复申请和提前结束沿原 ID 回放，最终仅有一次交付、一次清理，未释放容量数为零。
- [交付和首用回归](../apps/backend/test/foundation-lease.integration.test.ts)覆盖交付最后一条就绪事件写入失败时 Ticket、Lease、Allocation、容量及执行记录一起回滚。首用覆盖错票、错误确认类型及取得写锁前跨过截止时间。另测已提交信号未消费后的恢复和审计续页。
- 后端 12 套共 263 项通过，9 个相关包共 44 项通过。冻结离线安装、后端依赖构建、Foundation 风格、改动文件的 Prettier 和 Git 差异检查均通过。此次现场条件为隔离 Simulator 和合成 Runtime。Windows、Hyper-V 及物理 Docker 环境的复验另计。

### 写锁内的排队与交付截止

排队预留在写入 Allocation 前按持锁的 SQLite 时间重新检查 Ticket 截止。 Capacity 按实际依赖的节点、主机观测或临时同意给出决定有效期，Ticket、镜像资格和基础环境预留共同使用该写锁复核。过期后原物理记录与 Foundation 命令一起回滚，调度继续检查后续可用的票。

租客交付在原事务的第一笔写入检查 Ticket 交付截止、作业截止和作业所有权期限。Hyper‑V 托管 Ubuntu 交付在同一位置检查其作业截止和所有权期限。 镜像资格通过、执行认领、续持有和原生创建意图也使用写锁内时钟。执行端负责绑定已解析的环境契约，保存原分配、冻结选择及当前执行令牌；Ticket 预留只写入已接受的需求。租期起点沿用验证通过时记录的时间。交付事件、容量、Lease、Allocation 和 Ticket 继续在同一个事务提交。

定向测试使用两个独立 SQLite 连接，在隔离数据库中制造真实写锁竞争。测试连接使用可竞争的锁模式，事务执行仍走原 Worker 与 `BEGIN IMMEDIATE`。排队测试验证过期票不占容量、后续票正常分配。三个交付用例分别验证跨过任一截止时整笔拒绝。此次相关后端回归 236 项，SQLite、Ticket Lifecycle、Scheduling 和 Environment Lifecycle 共 30 项通过。

## Hitchlet Ticket 模块

[Ticket 包入口](../packages/tickets/src/index.ts)集中提供申请与匹配、单票契约、状态查询、终止和到期扫描。[交付与归还证据](../packages/tickets/src/fulfillment/index.ts)也由同一包读取和验证。按职责从包的公开入口引用。后端在装配时传入 SQLite、环境清单构建、已安装的 Provider 及维护能力。

[Lease](../packages/leases/src/index.ts)持有首用、续租、自动对账及租期窗口。Environment 保有清单构建、交付和物理回收。执行侧通过 Contract 报告资源丢失事实，Ticket 负责终止和到期、收回对账。Scheduling 提供通用队列算法。Ticket 计算申请的排队截止、解释持久化冲突和详情健康状态。Provider 与镜像目录负责访问配方可用性，装配时将判定接口传给 Ticket。SQLite 保留锁内核验、原子提交和事实解码。

归并后复跑后端 16 套共 346 项、8 个相关包共 49 项测试，全部通过。交付清单、回收证明及合成 Portainer 集成涵盖其中 147 项。公开模块入口可独立导入。

锁内截止的 Windows 实机证据保存在 Studio 的 `.hitchlet-foundation-artifacts/20261207-lockdeadline.uoPBR8/ACCEPTANCE.md`。该运行使用归并前冻结的截止校验候选，TurboCli 走完同一张票的申请、使用和归还，原容器及 Hyper-V 父 VM 原生缺席，父子容量均归零。

### Ticket、Environment 与 Lease 的生命周期

[Ticket Contract](../packages/contracts/src/ticket-lifecycle.ts)定义单票的业务动作和写入计划。[TicketLifecycle](../packages/tickets/src/lifecycle/ticket-lifecycle.ts)根据同一张票的状态及版本作出裁决。Foundation 账本仍是契约授予、首次接用和收回结算的持久事实。

| 当前 Ticket 阶段 | 合法推进                                         | 使用方所见                                                                                  |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| 尚无票           | 申请通过后签发 `queued`                          | `pending`。排队时无 Environment                                                             |
| `queued`         | 预留 `reserved`，或因撤回、超时直接到 `released` | `pending`，无预留可立即结案                                                                 |
| `reserved`       | 开始交付到 `provisioning`，或终止到 `releasing`  | `pending`                                                                                   |
| `provisioning`   | 验证交付到 `ready`，或终止到 `releasing`         | `pending`                                                                                   |
| `ready`          | 结束或到期进入 `releasing`                       | 首用确认且 Lease 有效才为 `ready`。首用前是 `pending`，已确认使用但租期已结束时为 `closing` |
| `releasing`      | 验证归还到 `released`                            | `closing`                                                                                   |
| `released`       | 读回终态；同键重放原回执                         | 正常结束 `closed`，交付等失败 `failed`                                                      |

| 接口层     | Ticket                                                                                                                                                   | Environment                                                                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用户和 SDK | `TicketClient.acquire/get/list/end`。用户以同一张票发起、看进度和提前结束                                                                                | 从票进入已交付环境或归还记录。环境详情提供技术状态；访问授权由 Lease 检查。拓扑和诊断按管理权限开放                                                        |
| 消费模块   | `TicketApplication`、`TicketPlacement`、`TicketReadOperations`、`TicketOwnerEnd`、`TicketOperatorEnd`、`TicketReturnOperations` 与交付／归还证据查询端口 | `EnvironmentQueryService` 提供作用域查询；`EnvironmentDeliveryPort` 接收已验证交付证据。执行与归还工作流使用同一 allocation、generation 和 control version |
| 模块内部   | `issue`、`reserve`、`beginProvisioning`、`confirmDelivery`、`end`、`expire`、`confirmReturn` 裁决合法推进及原因；事务层负责提交、事件和回执              | `Environment` 根据已提交事实判定可否开始交付、确认交付、执行回收、确认归还。Provider 完成实际执行与观测                                                    |

[Environment Contract](../packages/contracts/src/environment-lifecycle.ts)和[单 Environment 对象](../packages/environments/src/environment.ts)分别表达三个维度。阶段为 `preparing`、`delivered`、`draining`、`reclaiming`、`released`。技术可用性为 `not_ready`、`available`、`unknown`、`unavailable`。归还进度为 `not_requested`、`pending`、`running`、`blocked`、`complete`。已验证交付但尚未接用时，管理员可诊断物理环境，租客仍等候当前票。同一环境进入归还时，租客可以读回进度，Lease 已经停止授权。

交付在同一事务更新 Ticket、Environment、初始 Lease、容量及执行回执。首用在同一事务确认 Lease、接用 Foundation 契约并写原提案回执。回收在证明原资源已不存在后提交物理终态、释放容量及落审计。Foundation 的收回结算继续按原持久恢复路径对账。锁内继续核验阶段、版本、执行认领和截止，阻止旧计划覆盖并发提交。取消与首次接用并发时，同一写锁也核对已经裁决的首用事实。

普通续租超时只结束提案及其处理记录，并保存原幂等回执。现行 Lease 保留原到期时间及使用权，真正到期由既有到期扫描发起归还。首次接用超时由 Lease 提出决定、Ticket 裁决是否结束，SQLite 在原事务里核对仍未接用的租约世代和版本，并一起写入驳回回执与清理意图。归还提交取得写锁后核对清理操作的认领期限和原分配身份；失去认领的执行者无法释放容量。物理拓扑的父子容量关系仍由 Environment 和 Capacity 表达，Foundation 授予根票策略沿用现状。

### 平台票与子池准入

Hitchlet 的服务消费者身份和初始配额由 Identity 提供。管理员选择宿主、镜像和网络后，Lease 给出固定期限，Ticket 依次决定签发和预留，再把合法阶段、版本和绝对截止交给持久化端口。指定放置在同一 SQLite 事务写入 Foundation 签发、Ticket、待接用 Lease、容量 Claim 和执行操作。首用和归还沿用共用的 Lease 与 Ticket 入口。

新任务占用子池时，Capacity 沿父池链验证 backing VM 和已记账的容量。Lease 提供已确认使用权的独占截止。普通 Ticket 与镜像验证使用同一准入快照，SQLite 在写锁内复核事实及所有截止。父环境进入归还或租约到期即停止新占用，已有子 Claim 仍按原归还流程结算。

### Docker 引擎操作与恢复

Inventory 持有引擎部署的阶段、原操作和执行者。后台恢复只认领同一持久运行记录，并重新核验所登记的主机与引擎身份。Controller 装配执行器和周期入口，SQLite 负责原操作的所有权和条件写入。

控制器通过正式备份恢复时，恢复清单包含原 Docker SSH 直连版本。保持恢复后的控制器停止，在原已登记主机上安装新公钥，并以离线 secret CLI 将包含 `privateKey` 字段的 JSON 导入恢复目录。执行 `recovery-cli.js stage-docker-ssh <旧版本 ID> <新 secret 引用>`，沿用 `DATA_DIR`、`HITCHLET_SECRET_KEY_FILE` 和 `OLD_CONTROLLER_STOPPED=true`。该命令核对固定 SSH 主机和原 Docker 引擎后登记并激活新版本，输出接管计划需要的连接和版本 ID。

撤销旧公钥后，使用返回的两个 ID 和既有 Runtime 接管条目提交 `recovery-cli.js takeover`。旧凭据须被原 SSH 主机明确拒绝，新连接须证明是原 Docker 引擎。网络超时或主机密钥不匹配会保留原恢复状态。取回控制权后沿用现有隔离对账和审批流程。主机巡检与 Docker 调用均使用同一已激活的直连凭据。

## 此前拆包候选的本机证据

- Node.js 24.22.1。冻结离线安装、后端依赖构建、Foundation 风格与 Prettier 检查通过。工作区生产依赖无环。
- 12 个相关包共 132 项通过；后端 16 套相关测试共 389 项通过。覆盖真实 SDK 请求、归还与回执重放、续租截止竞态、持久操作恢复、镜像审查、Provider 模拟、访问签发及同租约 IDE 重放。
- 独立后端生产制品从装包目录导入 15 个工作区入口，SQLite 在临时目录成功执行并读回 10 份随包迁移。物理 Hyper-V、Portainer、Tart 本轮使用隔离夹具，实机链路待重跑。
