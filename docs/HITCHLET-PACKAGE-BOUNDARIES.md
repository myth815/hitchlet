# Hitchlet 工作区包及存储边界

Hitchlet 后端在一个服务中装配工作区包。包公开的是业务输入、结果、类型和必要的依赖端口。入口导入时没有连接数据库、启动 Worker 或访问 Provider 的副作用。直接引用这些包的测试放在包旁边。

## 业务目录和可独立引用的包

`apps/backend/src` 按业务组织。排查租用时，从 `tickets` 找 HTTP 与存储适配，从 `workflows` 找跨域装配，从 `execution` 找运行时执行器与原生 Provider。工作区包持有能单独运行的代码，通过显式端口接收用户身份、数据、时钟和外部操作。这样可以沿业务目录定位整条链路，也可在独立包内维护其中的稳定能力。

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
- 当前数据库继续使用既有 schema 和数据。换数据库时，先为已定义的仓储和事务端口实现新方言，再迁移并核对原 ID、版本、时间、幂等回执、尚未结束的租约与操作，以及父子容量。用同一组并发、原子性、恢复和迁移用例比较两个实现。尚未迁到具名端口的 SQL 按实际业务适配逐项转移。

## 第二批验收

2026-12-06，冻结安装、格式和类型检查通过。全仓测试 1,630 项通过，5 项跳过。TurboCli 工作区工具的 10 项测试通过，覆盖在干净工作区按依赖顺序构建后测试目标包。

独立生产安装包和 Linux ARM64 Docker 镜像均用临时 SQLite 启动。通过真实 SDK 确认同一张 Ticket 从等待到就绪、归还中、已关闭，重复申请和结束沿用原票，最终读回资源清理完成。镜像内的 11 个新包入口及子入口均可导入，10 份 SQLite 迁移均随包交付。Docker 验收使用 Simulator，Windows 原生执行链路见[首轮实机报告](HITCHLET-BACKEND-MODULARIZATION-ACCEPTANCE-2026-12-06.md)。

## 合并后复验

2026-12-06。身份的默认权限和管理侧的权限上限共用访问包中的角色定义，环境分页消费适配器已经校验的环境记录。复查工作区源代码导入、重导出与类型引用，22 个工作区单元的依赖无环。检查 350 个源码文件的运行时导入，无循环。原子预留、交付、撤销、回收和基础契约提交继续由原事务持有。

冻结离线安装、格式、类型检查均通过。全仓 1,631 项通过、5 项跳过，TurboCli 工作区工具 10 项通过。独立生产安装包及 Linux ARM64 镜像 `sha256:01dcb7f4c1659410b32a23d247df522c5b4982ba3da24cf8c6875e904d0420bd` 都从正常入口启动，真实 SDK 经过等待、就绪、归还中和关闭，重复申请与结束沿用原票。停止各自测试实例后只读账本，均为一个分配、零活跃容量占用，创建与清理各成功一次。两次验证使用隔离 Simulator。

## 统一基线推送前复验

从独立干净检出冻结安装后，构建、类型和格式通过。全仓 1,631 项通过、5 项跳过，工作区及制品工具 25 项通过。可搬迁生产制品验证了 18 个生产依赖包的 28 个导出入口，并逐份比对了 10 项随包迁移。

配套 SDK 在独立生产制品的 Simulator 模式中沿同一张原票完成申请、列表、查询和提前结束。重复申请、重复结束、分配及成功清理各只有一条原记录。终态为已关闭，已清除分配并释放全部本轮容量。原生 Provider 凭据继续以各自实机报告为准。

## 剩余迁出顺序

子域包应该能单独读、写、测试。代理拿到一个子域任务时，输入是该包的公开契约、依赖的事实、允许修改的文件和需要验证的接点。上层沿已经存在的入口验证组合后的业务流程。

1. **Portainer 执行适配器。** 现在的 [Portainer Provider](../apps/backend/src/execution/adapters/docker/portainer-provider.ts) 同时持有容器组、镜像缓存、资源回执和故障恢复，优先提为独立适配器包。用现有 `ExecutionPort`、`ResourceJournal`、运行时网络和访问材料端口接线。[工具包适配](../apps/backend/src/execution/adapters/runtime/runtime-tool-packs.ts)中的容器挂载判定可复用 `@hitchlet/tooling`。后端解析运行时凭据、注册 Provider，并在原事务中提交容量释放。先迁回收、未知结果、能力和镜像缓存的定向测试，再用同一张原生 Docker 票验接缝。Tart 和 Hyper-V 按各自的运行时契约分别迁出。
2. **Ticket 交付证据。** [就绪清单](../apps/backend/src/tickets/fulfillment/ticket-ready-inventory.ts)和[清理凭据](../apps/backend/src/tickets/fulfillment/ticket-cleanup-proof.ts)中的主体、代次、资源和冻结回执匹配适合归入 `@hitchlet/environment-lifecycle`。后端通过同一授权快照提供证据。包内验证错误代次、权限、缺失项及资源冲突，SDK 集成测试确认同票读回。
3. **执行恢复。** [运行执行器](../apps/backend/src/execution/operations/operation-worker.ts)的回执判断、重试和对账规则适合放进 `@hitchlet/execution-engine`。通过原操作、执行器和时钟接口测试崩溃恢复、结果未知和迟到对象。[操作仓储](../apps/backend/src/execution/storage/operation-store.ts)继续在同一原子事务确认资源缺席、释放容量、关闭租约并保存 Foundation 契约回执。
4. **镜像资格。** [验证](../apps/backend/src/images/qualification/image-validation.ts)和[发布](../apps/backend/src/images/catalog/image-publishing.ts)的兼容、资格与回执判定适合放进 `@hitchlet/images`。通过有限探测及仓储接口验证不可变镜像、运行报告、清理和并发发布。版本检查与验证资源预留继续由后端事务负责。其后再处理库存观测和节点晋升规则。

[应用入口](../apps/backend/src/bootstrap/app.ts)和 Fastify 错误映射保留在后端。入口内部可按 HTTP 职责拆成独立注册函数。跨域依赖通过公开包入口，在应用里组装。

迭代时构建目标包和依赖，运行目标包测试。涉及公开接口、事务、恢复或依赖方向时，增加直接消费者或集成场景。共享基线推送前重新验证全仓和正常部署入口。
