# Hitchlet 引擎与环境架构计划审查

审查基线为 `codex/hitchlet-foundation-task-eval` 的 `c5ed6cc`。本文记录源码审查结论和调整后的实施顺序，实施另行安排。

电源与节能作为独立能力沿用本文的领域和端口边界。产品意图、接口组织、账本切换和旧功能退役见 [电源与策略架构设计](POWER-STRATEGY-ARCHITECTURE.md)。

## 审查结论

原计划可以继续，实施顺序需要调整。先明确引擎、执行作用域和连接修订，验证存量租约可以沿原账本履约和回收，再切换引擎管理入口。Environment 的 OS 能力提取放在后面单独做。

1. **统一引擎 ID 之前，先区分原生实例与执行作用域。** Docker 清单按 daemon 的原生 ID 归并连接。Tart 和 Hyper-V 的设备接入会把 Runtime 命名空间写入 `runtime_identities.native_id`，退役命令又把这个值叫作 `engineId`。直接统一会把 VM 命名空间当成原生引擎，影响退役范围和容量归属。 [Docker 清单](../apps/device-agent/docker_inventory.go#L21) · [VM Runtime 绑定](../packages/sqlite/src/inventory/vm-engine-setup-store.ts#L182) · [退役意图](../packages/sqlite/src/inventory/engine-retirement-store.ts#L59)
2. **拆包按规则的所有者，平台差异留在现有适配器。** `inventory` 已经有部署与退役用例，执行已有 `ExecutionPort`。本轮在这两个边界收敛重复语义，新增接口以实际替换需求为准。 [引擎部署计划](RESOURCE-WORKSPACE-PLAN.md#模块职责和依赖) · [ExecutionPort](../packages/execution-contract/src/index.ts#L252)
3. **迁移先做可撤回的读取，再做增量写入。** 现有 SQLite 对 Runtime、连接修订、分配身份和操作绑定设有不可变约束。新引擎关系只能补充这些事实。先验证真实形态的旧账本，再考虑引擎管理入口切换。 [账本不可变约束](../packages/sqlite/src/migrations/001-initial.sql#L837)

## 引擎实例与执行身份

| 对象                | 持有的事实与规则                                                                                                                                                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 设备、登记、会话    | 设备是 OS 管理目标。登记记录授权归属，会话记录当前通道。IP、显示名、套接字、Portainer 端点及设备会话都可能变化。强制退役后重新登记时，按原生证据接续旧资源，保留原设备和操作记录。                                                        |
| Engine 实例         | Inventory 中稳定的管理身份。Docker 按已验证的 daemon 原生 ID 和归属归并连接，同一 daemon 的不同连接只对应一个实例。Tart、Hyper-V 由适配器提供可重读的实例范围和归属证据。同一宿主、同一 Provider 名称或命名空间数量都不足以判定实例数量。 |
| Runtime 执行作用域  | 继续用现有 `runtimeIdentityId` 引用冻结的执行边界。Docker 的 daemon 与 Runtime 已经一一对应时，第一阶段沿用现有 ID 做只读投影。一个经证实的 VM 引擎可以承载多个 Runtime 作用域。关联有疑义时保留各 Runtime 原样，等证据齐全再绑定。       |
| Connection revision | 某个 Runtime 上已经验真的连接方式与修订。地址变化、设备服务重连和 transport 接管更新连接事实。旧操作通过既有验真和接续回收协议使用替代通道，保留原来冻结的修订引用。                                                                      |
| Environment 与容量  | Environment 保留分配 ID、代次、归属和技术交付证据。Docker、VM 等来源作为交付属性。Capacity 按现有根池、子池和 Claim 记账。同台机器接入多个引擎、或同一引擎接入多个 Runtime 时，继续共享原物理预算。                                       |

管理入口需要让实例独立于 Runtime 增减而存在，或需要跨多个 Runtime 操作时，再单独持久化引擎 ID。为已验真的实例分配一次稳定 ID，记录所关联的 Runtime 和验真来源。一个 Runtime 同时只归属一个已验真实例，绑定变化追加历史。同一设备重装后若验真为新的原生实例，单独登记并保留旧实例的归属及回收证据。新安装在取得原生身份之前，复用原操作 ID、目标设备、明确的安装范围及回执做重试。拿到证据后再绑定实例。发现、接管和由 Hitchlet 安装分开记录归属，卸载权限按已证明的原生安装范围裁决。迁移 037 已有按 Runtime 和登记保存的安装记录，VM Runtime 自身的归属还见退役意图。新增映射时保持这些记录的原粒度。 [VM 原生标记](../apps/device-agent/vm_engine_runtime.go#L14) · [安装归属迁移](../packages/sqlite/src/migrations/037-engine-installations.sql) · [退役意图的归属判定](../packages/sqlite/src/inventory/engine-retirement-store.ts#L67)

多引擎接入涉及真实的路由改造。当前 VM setup 以机器去重，设备只加载一个 `vm-runtime.json` 并按 Provider 注册处理器。先验证管理意图携带明确目标，再让每条设备命令定位到指定 Runtime，并验证回执来自同一作用域。重试继续认原操作及目标。停止接单可以针对具体节点或作用域。卸载共享原生引擎时，要先盘清受影响作用域和存量依赖，并沿现有退役流程等到清理查实。外部引擎退役时解除 Hitchlet 侧绑定，只清理归属已查实的 Hitchlet 资源。 [VM setup 去重](../packages/sqlite/src/inventory/vm-engine-setup-store.ts#L19) · [设备端当前路由](../apps/device-agent/vm_runtime.go#L59) · [当前退役的待归还判定](../packages/sqlite/src/inventory/engine-retirement-store.ts#L22)

## 包依赖与领域职责

- **DDD 管业务语义。** 用统一语言定义 Ticket、Lease、Environment 和 Engine 的职责及状态规则。例如，Lease 决定使用权何时结束，归还流程按已查实的资源状态释放容量。 [Eric Evans 的 DDD Reference](https://www.domainlanguage.com/ddd/reference/)
- **端口与适配器管技术差异。** 端口表达调用方需要的能力，适配器把它落实为 Docker、Tart、Hyper-V 或各 OS 的原生操作。环境交付沿用现有 `ExecutionPort`，新增端口以实际替换、测试或职责边界为准。 [Alistair Cockburn 的 Hexagonal Architecture](https://alistair.cockburn.us/hexagonal-architecture/)

保留一个 Controller 和一个 SQLite 账本。箭头表示源码依赖，跨域事务继续由现有 Backend 用例和存储适配器装配。

| 边界                                                                           | 调整后的职责和依赖                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gui → sdk → contracts`                                                        | `contracts` 持有公开 DTO、运行时 schema 和跨进程消息。GUI 展示实例、能力和状态，通过 SDK 发出意图。规则和原生对象留在业务层及适配器。                                                                                  |
| `tickets → contracts / resources / scheduling`                                 | Ticket 冻结申请与接受的条款，负责排队、取消和生命周期裁决。交付和归还继续沿原应用用例协调。                                                                                                                            |
| `leases → contracts`                                                           | Lease 决定接用、续租、到期及授权撤销。账本保持同一个分配代次，原到期语义继续生效。基础设施和镜像验证继续用各自用途，复用 Environment 的技术生命周期。                                                                  |
| `inventory → contracts`，`capacity → inventory / contracts`                    | Inventory 持有设备、引擎、Runtime 及验真连接关系。Capacity 持有准入与共享预算。现有依赖已用于出勤事实，先保留。退役所需的有效租约、待归还分配和 Claim 由现有用例与账本给出，Inventory 无需反向导入 Lease 或 Capacity。 |
| `execution-engine → environment-lifecycle → environments → execution-contract` | 复用现有执行编排和 `ExecutionPort`。Environment 管交付、技术状态与归还证据。Provider 提供原生执行与读回。引擎管理适配器由 Backend 注入现有 Inventory 用例，按实际分歧扩充接口。                                        |
| `backend`、`sqlite`、`provider-*`、设备服务                                    | Backend 装配用例和适配器，SQLite 持久化身份、操作和跨域原子事实，Provider 持有厂商实现，设备服务负责本机能力和通信。业务包通过现有消费方接口与它们协作。                                                               |

DockerEngine 和 VMEngine 共用部署意图、验真、退役裁决和操作回执，复用现有用例、值和函数。各 Provider 持有发现、安装、启动、读回与卸载的差异。等实际出现第二种行为实现，再决定是否提取独立包。Environment 的 OS 能力也按这个方式拆，Linux、Windows、macOS 负责各自系统调用。容器和 VM 上的同一 OS 可以复用采样实现。Profile 通过可用能力和分配代次定位，现有监控仍带 Docker 和容器 ID 条件，待 Linux 容器与 VM 有对照验证后单独调整。消费者远程继续归现有消费者业务。 [分包现状](HITCHLET-PACKAGE-BOUNDARIES.md#ticketenvironment-与-lease-的生命周期) · [当前 Lease 监控](../apps/backend/src/workflows/manage-environment/lease-monitoring.ts#L82) · [消费者远程边界](RESOURCE-WORKSPACE-PLAN.md#消费者浏览器远程)

还有一处可单独处理的依赖。镜像资格目前从 `execution-engine` 导入 `executionEnabled`。后续可由现有应用用例把已装配的执行能力传给资格判断，减少 Images 对执行编排的依赖。这项调整独立于账本迁移。 [镜像资格判断](../packages/images/src/qualification.ts#L156)

## 现有账本迁移与回收

| 账本范围                             | 迁移做法                                                                                                                                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime、设备、节点、连接及修订      | 保留全部原 ID、关联和历史修订。第一阶段只读展示。需要持久化新增关系时只回填有证据的记录，并保留证据来源。多条旧记录归属不明时维持原执行和回收路径，管理入口只在所选目标能够验真时执行变更。                                                      |
| Ticket、Lease、Allocation、Operation | 保留冻结申请、镜像和策略修订、访问权及绝对截止、分配代次、操作认领、幂等键、回执、原 Runtime 和原连接修订。租客继续走现有接用、续租与归还入口。原操作的解析与调度保留到该操作终态。                                                              |
| Capacity Claim 与归还证据            | 保留根池、子池、占用、隔离和替代池补扣。容量释放继续由原回收事务裁决。父 VM 缺席需要原生 VM 身份证据。能够证明与父 VM 同生共灭的访客资源据此结算，独立存储、网络和授权按各自归属逐项查实，共享数据按原约定保留。缺少证据时沿用待核实和隔离占用。 |

回填只补充账本里的管理事实。缺少原生证据的记录延后验真，迁移事务本身无原生调用。复用现有追加修订和只供回收使用的替代通道。原生验证在事务外完成，短写事务内复核原身份、版本、操作认领、截止及清理证据，再原子提交。停接单与容量预留继续在原账本内协调。迁移和引擎映射本身均无权释放容量。 [VM 接续回收](../packages/sqlite/src/execution/recovered-vm.ts#L3) · [Docker 接续回收](../packages/sqlite/src/execution/recovered-docker.ts#L3) · [父 VM 与独立资源查实](RESOURCE-WORKSPACE-PLAN.md#强制退役后的恢复与嵌套回收)

若需要新表或约束，追加下一号迁移，将结构和可由账本确定的回填与版本标记一起提交，在旧版账本副本上验证后再确定部署窗口。当前 Worker 精确匹配 schema 版本，旧二进制会拒绝打开高版本账本。回撤先靠支持新 schema、仍能运行原管理路径的构建。数据问题用保留新增业务写入的向前修复。旧备份只进入受控恢复与对账流程。演练要覆盖跨重启的截止与操作恢复，也要验证回撤管理入口后可继续读取升级以来的业务写入。 [Worker 的版本检查](../packages/sqlite/src/worker.ts#L747)

## 后续复审原则

- **每条业务规则只有一个责任方。** 规则由所属领域集中定义，各用例调用同一处规则作出裁决。Provider 和 OS 适配器负责读回并转换各自的原生证据。
- **相同的业务事实经不同适配器也要得到同一个裁决。** 在账本状态和适用规则相同的前提下，对比最终业务结果。例如，Docker、Tart 或 Hyper-V 都只有工作负载缺席证据，且独立资源仍待查实时，继续保留相应的容量占用。

等主要功能齐备后，沿完整业务流程逐条核对规则的责任方，并用同一组业务事实验证跨适配器的裁决一致性。

## 修订后的实施顺序与验收

1. **只读建模。** 用旧账本对照清单，列出 Docker 多连接、VM 多命名空间、外部接管与 Hitchlet 安装、强制退役后重登。核对实例、作用域和连接修订能否用现有证据区分。仅当持久化需求成立时再确定新增表结构。
2. **演练账本迁移。** 在代表性的旧账本副本上比对主键、外键、冻结字段、截止、操作回执、各池 Claim 和归还读回。覆盖待接用、活跃、续租处理中、归还结果未知、强制下线、带子分配的父 VM 和镜像验证。验证 `foreign_key_check`、重复启动及中断重试，确认迁移本身无原生调用和容量变化。
3. **逐条切换管理入口。** 先用一个已验真实例贯通读回、停单与退役，再验证同一设备上两个引擎能分别定址。先以两个真实 Docker daemon 验证多实例路由，再检验单个 VM 引擎的多作用域证据。验证退役一个引擎时另一个仍可服务、共享根预算只算一份。补上活跃租约跨切换继续续租和归还、强制退役复活，以及父 VM 消失后子资源查实。旧入口只在存量或历史操作有确定接续路径后收口。
4. **单独统一 Environment 能力。** 先以 Linux 容器和 Linux VM 对照采样、重连恢复与归还清理。再逐步接入 Windows 和 macOS，有实机证据后再声明对应能力。

已有回归入口可作为演练基础。 [存储迁移](../apps/backend/test/foundation-storage-migration.test.ts) · [VM 设备通道](../apps/backend/test/vm-device-runtime.test.ts) · [父 VM 与 Docker 子分配](../apps/backend/test/hyperv-ubuntu-infrastructure.test.ts)
