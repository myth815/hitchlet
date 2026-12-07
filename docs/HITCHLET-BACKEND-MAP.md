# Hitchlet 后端源码与业务所有权

[`apps/backend`](../apps/backend) 是一个可执行应用。它装配 HTTP、后台任务、Provider 和持久化。应用源码按接入职责组织。领域状态、规则和公开端口在[工作区包](../packages)，SQLite 的表、锁和事务在[适配包](../packages/sqlite)。详细包说明见[工作区包与数据库边界](HITCHLET-PACKAGE-BOUNDARIES.md)。

## 应用源码

| 路径                                             | 责任                                                                               |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [`bootstrap`](../apps/backend/src/bootstrap)     | 构造应用，接入时钟、事件、SQLite、Provider 和密钥存储，绑定各包的端口。            |
| [`entrypoints`](../apps/backend/src/entrypoints) | HTTP、管理路由、认证、输入校验、响应与后台调度入口。                               |
| [`workflows`](../apps/backend/src/workflows)     | 调用各模块协调交付、归还、基础设施管理和维护。保留必须跨模块提交的用例与效果顺序。 |
| [`cli`](../apps/backend/src/cli)                 | 初始化、密钥和离线恢复命令。通过适配包读写账本。                                   |
| [`server.ts`](../apps/backend/src/server.ts)     | 进程启动入口。                                                                     |

## 领域与适配

| 发生的动作                             | 领域所有者                                                                                                                                            | 业务事实如何提交                                                                                                                                                                                                       |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 受理、排队、终止、票据回执与契约结算   | [Ticket](../packages/tickets/src)。[撤权终止入口](../packages/tickets/src/lifecycle/termination.ts)接受受影响票据的版本快照并决定是否终止及清理意图。 | [票据适配器](../packages/sqlite/src/tickets)提交配套账本。Profile 更新、受影响票据的终止、审计与原回执由[一个事务](../packages/sqlite/src/administration/profile-revocation-store.ts)提交。                            |
| 租约首用、续期与使用窗口               | [Lease](../packages/leases/src)。                                                                                                                     | [续租适配器](../packages/sqlite/src/tickets/renewal-store.ts)在写锁内重验窗口、版本、代次和授权。首用与 Foundation 接受和原回执一起提交。                                                                              |
| 环境状态、原生制备与回收               | [Environment](../packages/environments/src)、[Environment Lifecycle](../packages/environment-lifecycle/src)。                                         | [交付归还编排](../apps/backend/src/workflows/provision-environment/operation-coordination.ts)接入跨域确认，由[执行适配器](../packages/sqlite/src/execution/operation-store.ts)记录经核实的物理状态并原子提交相关记录。 |
| 冻结计划重建、认领、原操作恢复、重试   | [Execution Engine](../packages/execution-engine/src)。通过[执行 Contract](../packages/execution-contract/src)接入 Provider。                          | [SQLite 执行端口](../packages/sqlite/src/execution)负责操作存储、认领和写锁冲突。Provider 在写事务外执行。                                                                                                             |
| 节点登记、人工转观测模式、Hyper-V 资质 | [Inventory](../packages/inventory/src)，原生模板匹配复用 [Hyper-V Provider](../packages/provider-hyperv/src)。                                        | [节点和资质适配](../packages/sqlite/src/inventory)读取记录并核对事务版本、连接身份与截止。                                                                                                                             |
| 槽位与容量、节点观测有效期             | [Capacity](../packages/capacity/src)。节点观测窗口由[单一策略](../packages/capacity/src/observation.ts)定义；候选查询和写锁内复核使用同一上界。       | 预留占用、交付转为已使用，查实原分配缺席后才释放。                                                                                                                                                                     |
| SSH、控制台、凭据和工具                | [Access](../packages/access/src)和[Tooling](../packages/tooling/src)。                                                                                | 后端注入读取授权、持久意图、密钥和 Runtime 调用。                                                                                                                                                                      |

处理真实请求时，从[票据 HTTP 入口](../apps/backend/src/entrypoints/http/tickets/ticket-routes.ts)进入，通过[票据与租约装配](../apps/backend/src/bootstrap/tickets)调用模块，经[后台通道](../apps/backend/src/entrypoints/background/controller-lanes.ts)推进。退出或重启后从原票、原操作和版本继续。接用、交付和确认归还各自保持原子提交；事件在提交后传播已成立的事实。Foundation 的归还结算使用同一条已提交的回收证据恢复。
