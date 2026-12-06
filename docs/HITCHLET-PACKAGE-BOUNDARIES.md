# Hitchlet 工作区包及存储边界

Hitchlet 后端在一个服务中装配工作区包。包公开的是业务输入、结果、类型和必要的依赖端口。入口导入时没有连接数据库、启动 Worker 或访问 Provider 的副作用。直接引用这些包的测试放在包旁边。

## 业务目录和可独立引用的包

`apps/backend/src` 是可执行应用的入口，目录按业务组织。最终由它选定数据库、Provider、时钟和配置，装配业务与 HTTP、CLI、后台进程。工作区包拥有规则、用例、状态和依赖端口。原生 Provider 和数据库实现也属于工作区包。业务包可以脱离后端、驱动及公网服务独立测试。当前后端还持有下文列出的待迁实现。

### 第一批

| 包入口                                                | 提供的能力                                                                         | 装配依赖                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `@hitchlet/resources/compute`、`/network`、`/storage` | 计算规格与限额、网络授权、存储挂载计划                                             | 现有 contracts。调用方传入领域数据，数据库行映射在后端。           |
| `@hitchlet/capacity`                                  | 容量运算、人机共用和观测新鲜度判定                                                 | 调用方传预算、占用与观测。数据库里的原子预留由 Hitchlet 执行。     |
| `@hitchlet/scheduling`                                | 节点匹配、能力与唤醒条件                                                           | 调用方传候选证据。原候选查询、顺序和实际预留在后端。               |
| `@hitchlet/ticket-policy`                             | 申请归一化、租期和终止规则、Foundation 证据规则                                    | 现有 Foundation 和 contracts。命令的账本与物理资源事务由后端协调。 |
| `@hitchlet/execution-contract`                        | 计划、Provider 操作口和原生回执                                                    | 调用方实现自己的 Provider。                                        |
| `@hitchlet/environments`                              | 环境计划、资源清单及分页查询                                                       | 查询服务注入 `EnvironmentReadStore`。                              |
| `@hitchlet/tooling`                                   | 同租约的 VS Code 挂载与原操作重试                                                  | 注入 `ToolActivationStore` 和运行时挂载函数。                      |
| `@hitchlet/sqlite`                                    | Hitchlet 的 SQLite Worker、初始化与迁移、备份、Foundation 同写锁提交和安装标识存储 | 数据库实现，仅由应用装配和存储适配层引用。                         |

### 第二批

| 包入口                            | 提供的能力                                                   | 后端接入                                                       |
| --------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------- |
| `@hitchlet/identity`              | 访问凭据校验、主体构造与鉴权错误                             | Fastify 请求映射及凭据、会话的持久实现留在 `identity`。        |
| `@hitchlet/access`                | 租约访问规则、角色权限范围与控制台帧处理                     | 连接、凭据签发和访问数据适配留在 `access`。                    |
| `@hitchlet/audit`                 | 管理命令重放裁决与回执构造                                   | 审计查询和命令日志落库留在 `audit`。                           |
| `@hitchlet/inventory`             | 节点 Agent 配对、登记、可信主机观测与节点能力核验            | Host Agent 凭据及事务仓储由 `inventory` 实现。                 |
| `@hitchlet/images`                | 镜像缓存及回收、镜像引用、启动配方与 OCI 平台规则            | 镜像目录、资格执行与 Provider 接线留在 `images` 和管理工作流。 |
| `@hitchlet/maintenance`           | 本地维护编排及电源裁决，电源规则经 `/power` 导入             | SQLite、文件系统与设备维护适配留在 `maintenance`。             |
| `@hitchlet/ticket-lifecycle`      | 已提交的 Ticket 事件、到期扫描、终止意图与并发恢复           | `tickets` 提供原子期限写入、Foundation 契约账本和 HTTP 入口。  |
| `@hitchlet/execution-engine`      | 运行时登记、执行模式选择、Provider 派发                      | `execution` 注册实际 Providers、持有原生凭据与作业凭证。       |
| `@hitchlet/environment-lifecycle` | 交付与初次接用窗口、资源失联终止、确认回收和归还后的契约对账 | 执行 Worker 与 Ticket 服务注入原有事务仓储和提交后事件。       |

两批 18 个原包完成合并审查后，保留 17 个独立包。`platform-policy` 中的角色范围、镜像配方、节点能力证明和电源裁决分别归到对应的四个业务包。环境、调度和 Provider 都直接使用执行契约，它继续作为单独的类型包。Ticket 策略集中由 `ticket-policy` 导出，`ticket-lifecycle` 负责到期扫描和已提交事件。

业务包可单独构建和跑测试。例如：

```sh
pnpm --filter @hitchlet/resources... build
pnpm --filter @hitchlet/resources test
pnpm --filter @hitchlet/environment-lifecycle... build
pnpm --filter @hitchlet/environment-lifecycle test
```

## 数据库替换边界

- 业务代码调用具名端口。环境查询复用同一分页逻辑，测试可用内存读仓库，后端使用 SQLite 读仓库。工具挂载逻辑负责原操作重试，持久实现负责在同一事务复核租约并提交确认和幂等回执。
- 访问资格使用领域时间和布尔标记，身份接收已解码的 scope，管理审计区分命令重放事实与读回回执。适配层只在确认是原命令的完成回执后解码响应。
- 交付接收已获批的租期，网络、存储计划接收解码后的配置。SQLite 列名、`bigint`、原始 JSON 字符串和错误解释放在对应适配器。既有资源快照与哈希编码继续按原格式保存。
- 持久化实现内部可以使用参数化 SQL。各领域继续把具体 SQL 放在自己的存储适配中，SQLite 的驱动、连接、写锁、迁移和备份统一由 `@hitchlet/sqlite` 提供。启动和 Provider、Host、维护适配共用一个安装身份及 epoch 查询，事务中的条件仍在写锁内判断。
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

| 能力                                           | 业务包及端口                                                                                                                                                                                                | 适配与装配                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket 提前结束、撤回及命令回执                | [终止用例](../packages/ticket-lifecycle/src/termination.ts) 使用 `TicketTerminationStore`，[回执与重放](../packages/ticket-lifecycle/src/commands.ts) 使用 `TicketCommandJournal` 和 `TicketCommandReads`。 | [SQLite 终止](../packages/sqlite/src/tickets/termination-store.ts) 负责投影授权范围、事务版本和原子写，翻译版本竞争。入口实例化适配器。事件在成功提交后通知。                                                                                                                                                                                                 |
| 队列调度                                       | [队列编排](../packages/scheduling/src/queue.ts)按候选顺序尝试预留，接收候选和事务结果、记录版本变化后的评估。                                                                                               | [调度装配](../apps/backend/src/scheduling/queue/ticket-scheduler.ts)读取带冻结授予的票和候选，保留现有 SQLite 与 Foundation 的共同事务。                                                                                                                                                                                                                      |
| Ticket 入队、预留、读取、续租、Foundation 账本 | Foundation 持有账本语义。现阶段候选事实适配和票据读模型仍读取 SQLite 投影。                                                                                                                                 | [SQLite 适配入口](../packages/sqlite/src/tickets/index.ts) 持有这些短事务、主机准入快照和写锁校验。预留、分配、容量、租约和执行意图仍在原事务内。                                                                                                                                                                                                             |
| 租约访问签发                                   | [访问签发用例](../packages/access/src/lease-access-issuance.ts)处理签发、权限复查、回执与私钥读取时机。                                                                                                     | [访问装配](../apps/backend/src/access/issuance/access.ts)从 SQLite 投影当前租约与权限，接入由应用提供的密钥读取。                                                                                                                                                                                                                                             |
| 镜像资格                                       | [资格用例](../packages/images/src/qualification.ts)消费已解码的镜像、运行时与授权事实，生成原资格意图和后续检查。                                                                                           | [SQLite 验证适配](../apps/backend/src/images/storage/validation-store.ts)持有解码、版本栅栏和原子预留。                                                                                                                                                                                                                                                       |
| 运行时执行尝试                                 | [执行引擎](../packages/execution-engine/src/operation-attempt.ts) 持有进程内并发保护、重试与提供者回读选择。接受已领取的操作事实和绑定到原操作的效果。                                                      | [当前 Worker](../apps/backend/src/execution/operations/operation-worker.ts) 仍编排操作领取、计划重建、交付与清理对账；[操作仓储](../packages/sqlite/src/execution/operation-store.ts)负责 SQLite 领取和写入。提供者异常转换为执行引擎的语义事实。                                                                                                             |
| Portainer、Hyper-V 和 Tart                     | 使用既有 `ExecutionPort`。Provider 从注入的端口取得运行时组件与访问材料。                                                                                                                                   | [Portainer](../packages/provider-portainer/src/index.ts)、[Hyper-V](../packages/provider-hyperv/src/index.ts) 和 [Tart](../packages/provider-tart/src/index.ts) 各自持有原生调用与回执，共用 [SSH 就绪传输](../packages/provider-ssh/src/index.ts)和 [Runtime 客户端](../packages/runtime-client/src/index.ts)。应用解析运行时连接和凭据，再装配各 Provider。 |

迁移判断以真实依赖方向为准。一个包能从自己的入口编译、用替代端口运行，并只从公开入口被上层引用，才算把对应职责迁出。旧目录中剩余的消费端接线仍应能定位到它使用的业务包、共享事务和物理适配。

## 剩余业务边界和迁出次序

| 子域                   | 业务所有权与需要的端口                                                                                                                                                                                                                                                                                        | 写入与恢复边界                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 申请、冻结授权与调度   | `ticket-policy` 处理接受和授权规则，`scheduling` 负责有序候选和层级容量可用性。迁出 [申请工作流](../apps/backend/src/workflows/rent-environment/request-environment.ts) 和 [候选事实装配](../apps/backend/src/scheduling/matching/ticket-candidate.ts) 前，以具名请求、不可变授予与候选事实代替 SQLite 投影。 | 申请重放、受理与原拒绝回执一次判定。预览由活跃候选提供；预留适配器在同一写锁重验候选、主机同意、容量与版本，并保存 Foundation 命令和原执行意图。 |
| 接用、续租与读模型     | `ticket-lifecycle` 持有接用、续租及重放状态，消费命令和租期事实。读模型以专用查询端口读校验过的 Ticket、资源和租约。                                                                                                                                                                                          | 新提案、旧租期、决策截止、接用窗口在写锁内核验。迟到回执读原操作。                                                                               |
| 环境、交付与归还证据   | `environments` 组合计算、网络和存储。资源包负责各自的计划与约束；`environment-lifecycle` 解释 [就绪](../apps/backend/src/tickets/fulfillment/ticket-ready-inventory.ts) 和 [清理](../apps/backend/src/tickets/fulfillment/ticket-cleanup-proof.ts) 所需的证据。环境查询从仓储取得节点和关系。                 | 版本、身份、代次、运行时修订与冻结契约来自同一快照。资源缺席、解除未知创建、释放父子容量和契约结案由适配器原子写入。                             |
| 资源执行与恢复         | `execution-engine` 接手剩余的计划重建、未知结果恢复和回执采信。原生 Provider 报告资源身份与实际证据，机器与连接通过具名事实端口读取。                                                                                                                                                                         | 操作 ID、owner token、操作版本和控制版本随效果回传。Provider 调用在写锁外进行。释放和接管从原持久操作恢复。                                      |
| 镜像、库存与维护       | `images` 持有镜像资格和发布语义，`inventory` 持有登记、心跳、节点能力，`maintenance` 持有维护与电源语义。管理入口负责鉴权与装配。                                                                                                                                                                             | 镜像预留、发布的版本条件及资源退场保留原子边界。主机 epoch、序列和观测一起提交。维护标记、Admission 及已有分配在同一次决策中验证。               |
| 身份、访问、工具和审计 | `identity`、`access`、`tooling` 和 `audit` 接管剩余的业务服务、回执和投影。密钥载体和置备客户端由适配器提供。                                                                                                                                                                                                 | 访问发放、工具开关和权限撤销沿用原租约与 generation。审计和回执随原操作保存。                                                                    |

对外 Ticket 接口继续用 SDK 的申请、单张查询、我的票和提前结束。包内测试分别验证状态、竞态、权限和恢复。每次迁移再运行直接消费者或现有 Simulator 路径。真实 Windows → Hyper-V Ubuntu → Docker → TurboCli 联验单独留下构建、同票、资源和回执证据。

## 本次申请、续租与执行恢复接续

- [Ticket admission](../packages/ticket-admission/src/index.ts)持有受理、拒绝、同键重放、预览和候选优先级。授权与资源冻结从具名事实端口读入。原票与 Foundation 账本、请求回执仍在原事务落盘，并发时返回实际获胜的 Ticket。
- [续租](../packages/ticket-lifecycle/src/renewals.ts)持有提案、竞态结果、首领用、自动续租与决策。业务包读取 [RenewalStore](../packages/ticket-lifecycle/src/renewal-store.ts) 的语义快照。SQLite 检查原租约期限、提案截止、版本和首次接受窗口，首次接受与 Foundation 契约同一事务提交。Ticket 的到期扫描和写入由 [SQLite 适配包](../packages/sqlite/src/tickets/deadline-store.ts)衔接。排队票发生预期的并发更新时，后续到期票仍继续处理。
- [执行引擎](../packages/execution-engine/src/index.ts)持有计划、库存身份核验、耗尽尝试后的恢复、从操作栅栏到交付确认的流程，以及巡检扫描、认领、原环境身份与证据决策。[环境生命周期](../packages/environment-lifecycle/src/cleanup-recovery.ts)处理未知创建、资源回收次序和读回缺席。执行 Worker 按原事务映射 SQLite 效果。一般执行队列认领、交付写入及验证预约重试仍有应用编排。
- 当前候选的后端进程与配对 SDK 在 Studio 的独立存储上走通同一张票。重复申请和提前结束返回同一张票，状态依次为等待、就绪、归还中、已关闭。这次使用 Simulator 执行器。
- Windows 主机通过只读预检，封存 Ubuntu 模板关机且可找到，Default Switch 在位，隔离端口检查为空。该预检未开启新来宾，不能替代本候选的实机执行与归还。

## 本轮本机证据

- Node.js 24.22.1。冻结离线安装、后端依赖构建、Foundation 风格与 Prettier 检查通过。工作区生产依赖无环。
- 12 个相关包共 132 项通过；后端 16 套相关测试共 389 项通过。覆盖真实 SDK 请求、归还与回执重放、续租截止竞态、持久操作恢复、镜像审查、Provider 模拟、访问签发及同租约 IDE 重放。
- 独立后端生产制品从装包目录导入 15 个工作区入口，SQLite 在临时目录成功执行并读回 10 份随包迁移。物理 Hyper-V、Portainer、Tart 本轮使用隔离夹具，实机链路待重跑。
