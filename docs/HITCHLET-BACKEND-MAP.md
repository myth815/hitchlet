# Hitchlet 后端源码语义索引

Hitchlet 后端应用位于 [`apps/backend`](../apps/backend)，工作区包为 `@hitchlet/backend`。一个后端进程负责 HTTP、租约裁决、容量记账、执行编排和恢复。GUI 通过 SDK 调用其接口，真实执行由选定的 Provider 和节点上的 Runtime Agent 完成。后端也提供 GUI 的同源静态文件服务。

## 目录怎么读

从 [源码根目录](../apps/backend/src) 按业务找代码。根部的 `server.ts` 调用 `bootstrap/`。`cli/` 保留运维命令入口。各功能的持久化与 HTTP 适配随业务模块归位。可以单独引用的业务实现链接到[工作区包](HITCHLET-PACKAGE-BOUNDARIES.md)。

| 功能                          | 目录与主要入口                                                                                                                                                                          |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket、租约、消费者入口      | [`tickets/`](../apps/backend/src/tickets) · [`index.ts`](../apps/backend/src/tickets/index.ts)                                                                                          |
| 申请、交付与归还              | [`workflows/rent-environment/`](../apps/backend/src/workflows/rent-environment) · [`@hitchlet/environment-lifecycle`](../packages/environment-lifecycle/src/index.ts)                   |
| 归还与期限恢复                | [`workflows/return-environment/`](../apps/backend/src/workflows/return-environment) · [`return-environment.ts`](../apps/backend/src/workflows/return-environment/return-environment.ts) |
| 队列、匹配与预留              | [`scheduling/`](../apps/backend/src/scheduling) · [`index.ts`](../apps/backend/src/scheduling/index.ts)                                                                                 |
| 计算规格与限额                | [`compute/`](../apps/backend/src/compute) · [`index.ts`](../apps/backend/src/compute/index.ts)                                                                                          |
| 网络策略与计划                | [`network/`](../apps/backend/src/network) · [`index.ts`](../apps/backend/src/network/index.ts)                                                                                          |
| 存储授权与挂载                | [`storage/`](../apps/backend/src/storage) · [`index.ts`](../apps/backend/src/storage/index.ts)                                                                                          |
| 环境合同、查询与拓扑          | [`environments/`](../apps/backend/src/environments) · [`index.ts`](../apps/backend/src/environments/index.ts)                                                                           |
| Hyper-V Ubuntu 与 Docker 子池 | [`workflows/manage-infrastructure/`](../apps/backend/src/workflows/manage-infrastructure) · [`index.ts`](../apps/backend/src/workflows/manage-infrastructure/index.ts)                  |
| VS Code 工具绑定              | [`tooling/`](../apps/backend/src/tooling) · [`index.ts`](../apps/backend/src/tooling/index.ts)                                                                                          |
| Provider、操作与回执          | [`execution/`](../apps/backend/src/execution) · [`index.ts`](../apps/backend/src/execution/index.ts)                                                                                    |
| 节点与容量                    | [`inventory/`](../apps/backend/src/inventory) · [`storage/machine-node-store.ts`](../apps/backend/src/inventory/storage/machine-node-store.ts)                                          |
| 容量和主机准入                | [`capacity/`](../apps/backend/src/capacity) · [`index.ts`](../apps/backend/src/capacity/index.ts)                                                                                       |
| 镜像与资格                    | [`images/`](../apps/backend/src/images) · [`catalog/image-queries.ts`](../apps/backend/src/images/catalog/image-queries.ts)                                                             |
| 身份、访问、审计              | [`identity/`](../apps/backend/src/identity) · [`index.ts`](../apps/backend/src/identity/index.ts)                                                                                       |
| 运维、备份和电源              | [`maintenance/`](../apps/backend/src/maintenance) · [`data-maintenance/maintenance.ts`](../apps/backend/src/maintenance/data-maintenance/maintenance.ts)                                |
| SQLite、迁移与备份            | [`persistence/`](../apps/backend/src/persistence) · [`index.ts`](../apps/backend/src/persistence/index.ts)                                                                              |
| HTTP、后台通道、启动装配      | [`bootstrap/`](../apps/backend/src/bootstrap) · [`app.ts`](../apps/backend/src/bootstrap/app.ts)                                                                                        |

调度、计算、网络和存储的业务调用走模块入口。跨域写入仍由工作流协调，以一个 SQLite 事务提交 Ticket、环境、容量和操作意图。

## 先读一次实际请求

1. [`bootstrap/server.ts`](../apps/backend/src/bootstrap/server.ts) 启动进程，装载配置、账本、执行适配器和后台工作。
2. [`tickets/http/ticket-routes.ts`](../apps/backend/src/tickets/http/ticket-routes.ts) 接收申请，核对身份与权限后交给 [`tickets/lifecycle/tickets.ts`](../apps/backend/src/tickets/lifecycle/tickets.ts) 预检、匹配和冻结执行计划。
3. [`tickets/storage/ticket-store.ts`](../apps/backend/src/tickets/storage/ticket-store.ts) 原子写入分配、租约、容量预留与待执行操作。[应用层的 Foundation 桥接](../apps/backend/src/tickets/contract/foundation-lease-contracts.ts) 和 [账本提交](../packages/sqlite/src/foundation-ticket-commit.ts) 把通用契约与实际资源记录接起来。
4. [`execution/operations/operation-worker.ts`](../apps/backend/src/execution/operations/operation-worker.ts) 接手持久操作，[执行调度器](../apps/backend/src/execution/dispatch/execution-dispatcher.ts) 选定 Portainer、Tart、Hyper-V 或 Simulator。Docker 容器生命周期由 Portainer 执行，节点侧的网络和工具挂载交给 Runtime Agent。
5. [`tickets/read/queries.ts`](../apps/backend/src/tickets/read/queries.ts) 读取账本生成 Ticket 视图，关联环境由[环境查询](../packages/environments/src/environment-queries.ts)提供。清理先核实原资源已释放，再确认收回容量。

下面索引覆盖后端的 TypeScript 实现和 SQL 迁移。接口、执行模式和持久字段仍由各层对应的源码定义。

## 启动与进程

| 文件                                                                                         | 职责                                                                                        |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [`bootstrap/server.ts`](../apps/backend/src/bootstrap/server.ts)                             | 后端进程入口。打开 SQLite，装配 Provider 和运行时客户端，启动服务与后台循环，处理进程退出。 |
| [`bootstrap/app.ts`](../apps/backend/src/bootstrap/app.ts)                                   | 组装 Fastify HTTP 应用，注册业务入口、认证、错误响应、OpenAPI、事件流和同源 GUI。           |
| [`bootstrap/config.ts`](../apps/backend/src/bootstrap/config.ts)                             | 解析环境变量、执行模式和相关配置，验证启动条件并设置日志脱敏。                              |
| [`cli/init-admin.ts`](../apps/backend/src/cli/init-admin.ts)                                 | 初始化安装账本和首个管理员，建立初始权限、配额与网络策略。                                  |
| [`cli/init-simulator.ts`](../apps/backend/src/cli/init-simulator.ts)                         | 创建 Simulator 用的测试消费者、镜像、节点和容量。                                           |
| [`cli/secret-cli.ts`](../apps/backend/src/cli/secret-cli.ts)                                 | 经本地运维入口写入加密秘密，供后台按引用读取。                                              |
| [`cli/recovery-cli.ts`](../apps/backend/src/cli/recovery-cli.ts)                             | 执行离线恢复与旧运行时控制权接管流程。                                                      |
| [`bootstrap/logging/rotating-log.ts`](../apps/backend/src/bootstrap/logging/rotating-log.ts) | 写本地轮转日志并限制历史文件数量。                                                          |

## HTTP 接口

| 文件                                                                                                                         | 职责                                                        |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [`identity/authentication/http-authenticator.ts`](../apps/backend/src/identity/authentication/http-authenticator.ts)         | 认证 Bearer 和浏览器会话，验证 CSRF，读取身份及其权限范围。 |
| [`entrypoints/management-http/admin-protocol.ts`](../apps/backend/src/entrypoints/management-http/admin-protocol.ts)         | 统一引用共享 contracts 中的管理员协议声明。                 |
| [`entrypoints/management-http/management-routes.ts`](../apps/backend/src/entrypoints/management-http/management-routes.ts)   | 注册授权范围内的管理接口，调用运维用例并保留原请求回执。    |
| [`entrypoints/http/openapi.ts`](../apps/backend/src/entrypoints/http/openapi.ts)                                             | 发布公共 API 的路由与 Schema 文档。                         |
| [`entrypoints/management-http/management-openapi.ts`](../apps/backend/src/entrypoints/management-http/management-openapi.ts) | 向 OpenAPI 加入管理接口的声明。                             |
| [`entrypoints/http/foundation-event-stream.ts`](../apps/backend/src/entrypoints/http/foundation-event-stream.ts)             | 管理 SSE 的订阅、背压、定时器与连接释放。                   |
| [`tickets/http/ready-inventory-route.ts`](../apps/backend/src/tickets/http/ready-inventory-route.ts)                         | 鉴权后返回指定 Ticket 的已核实就绪资源清单。                |
| [`tickets/http/cleanup-proof-route.ts`](../apps/backend/src/tickets/http/cleanup-proof-route.ts)                             | 鉴权后返回指定 Ticket 的回收证明。                          |
| [`tickets/http/ticket-routes.ts`](../apps/backend/src/tickets/http/ticket-routes.ts)                                         | 注册消费者动作、按票事件、证明和旧票对账。                  |

## 领域规则

| 文件                                                                                                                 | 职责                                                   |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| [`tickets/domain/admission.ts`](../apps/backend/src/tickets/domain/admission.ts)                                     | 规范化申请，并判断环境类型、能力和约束能否进入调度。   |
| [`inventory/capabilities/attested-capability.ts`](../apps/backend/src/inventory/capabilities/attested-capability.ts) | 检查能力证明的来源、适用范围和有效期。                 |
| [`access/console/console-frame.ts`](../apps/backend/src/access/console/console-frame.ts)                             | 将 RGB565 控制台画面编码成 PNG。                       |
| [`images/catalog/docker-image-reference.ts`](../apps/backend/src/images/catalog/docker-image-reference.ts)           | 规范化容器镜像引用，并核对镜像平台。                   |
| [`images/catalog/docker-recipe.ts`](../apps/backend/src/images/catalog/docker-recipe.ts)                             | 验证受支持的 Docker 来宾及 SSH 初始化配方。            |
| [`capacity/host-admission/human-use.ts`](../apps/backend/src/capacity/host-admission/human-use.ts)                   | 根据物理机的人员使用、预留额度和维保状态计算准入条件。 |
| [`maintenance/power/power-policy.ts`](../apps/backend/src/maintenance/power/power-policy.ts)                         | 定义电源计划和预演的状态、门槛和原因。                 |
| [`maintenance/power/power-execution-policy.ts`](../apps/backend/src/maintenance/power/power-execution-policy.ts)     | 定义真实电源动作的资格、执行条件和上下文。             |
| [`@hitchlet/environments` 的资源清单](../packages/environments/src/resource-manifest.ts)                             | 表示分配拥有的资源集合，生成用于核对的摘要。           |
| [`access/authorization/role-scopes.ts`](../apps/backend/src/access/authorization/role-scopes.ts)                     | 定义角色对应的权限集合。                               |
| [`tickets/domain/ticket.ts`](../apps/backend/src/tickets/domain/ticket.ts)                                           | 定义 Ticket 终态和租约时间边界。                       |
| [`capacity/claims/capacity.ts`](../apps/backend/src/capacity/claims/capacity.ts)                                     | 计算容量占用和平台预留。                               |

## 用例与编排

| 文件                                                                                                                       | 职责                                                                     |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`tickets/lifecycle/tickets.ts`](../apps/backend/src/tickets/lifecycle/tickets.ts)                                         | 编排预检、申请、调度匹配、资源预留、执行契约冻结、取消和管理撤销。       |
| [`tickets/lifecycle/commands.ts`](../apps/backend/src/tickets/lifecycle/commands.ts)                                       | 编排针对已有 Ticket 的命令，并维护原请求的幂等回执。                     |
| [`tickets/lifecycle/leases.ts`](../apps/backend/src/tickets/lifecycle/leases.ts)                                           | 处理续租提案、有效期裁决与未确认续租对账。                               |
| [`tickets/lifecycle/ticket-deadlines.ts`](../apps/backend/src/tickets/lifecycle/ticket-deadlines.ts)                       | 裁决排队、交付、接用和租约到期并记录终止。                               |
| [`tickets/contract/foundation-lease-contracts.ts`](../apps/backend/src/tickets/contract/foundation-lease-contracts.ts)     | 将 Foundation Ticket 契约接入 Hitchlet 租约、履行和资源回收账本。        |
| [`execution/operations/operation-worker.ts`](../apps/backend/src/execution/operations/operation-worker.ts)                 | 执行可恢复的分配、检查和清理，处理超时与资源完整性。                     |
| [`tickets/read/queries.ts`](../apps/backend/src/tickets/read/queries.ts)                                                   | 从账本生成 Ticket 的列表、详情与消费者状态。                             |
| [`environments/queries/environment-queries.ts`](../packages/environments/src/environment-queries.ts)                       | 读取环境状态、承载关系及访问范围。                                       |
| [`tickets/fulfillment/ticket-ready-inventory.ts`](../apps/backend/src/tickets/fulfillment/ticket-ready-inventory.ts)       | 投影达到 Ready 后已核实的资源与原就绪回执。                              |
| [`tickets/fulfillment/ticket-cleanup-proof.ts`](../apps/backend/src/tickets/fulfillment/ticket-cleanup-proof.ts)           | 从租约和原回收记录投影资源消失、终结与额度释放的证明。                   |
| [`tickets/fulfillment/pre-ready-cleanup-proof.ts`](../apps/backend/src/tickets/fulfillment/pre-ready-cleanup-proof.ts)     | 为未达到 Ready 的分配生成回收证明。                                      |
| [`tickets/fulfillment/group-inventory.ts`](../apps/backend/src/tickets/fulfillment/group-inventory.ts)                     | 生成已确认的容器组成员和资源清单。                                       |
| [`access/issuance/access.ts`](../apps/backend/src/access/issuance/access.ts)                                               | 在租约和所有者约束下签发短期访问材料。                                   |
| [`access/console/console.ts`](../apps/backend/src/access/console/console.ts)                                               | 在有效租约上编排授权控制台会话和控制动作。                               |
| [`access/console/console-credentials.ts`](../apps/backend/src/access/console/console-credentials.ts)                       | 编排一次性控制台凭据的签发、观测和清理。                                 |
| [`tooling/activations/foundation-vscode-tools.ts`](../apps/backend/src/tooling/activations/foundation-vscode-tools.ts)     | 将 VS Code 工具包请求绑定到同一租约和环境代次，并保存执行回执。          |
| [`workflows/manage-platform/inventory-admin.ts`](../apps/backend/src/workflows/manage-platform/inventory-admin.ts)         | 组织后端连接、Machine、Node、镜像和资源管理操作的入口。                  |
| [`execution/connections/provider-connections.ts`](../apps/backend/src/execution/connections/provider-connections.ts)       | 发现并核验 Portainer、Tart、Hyper-V 连接，按连接修订管理。               |
| [`inventory/agents/host-agents.ts`](../apps/backend/src/inventory/agents/host-agents.ts)                                   | 编排物理机代理的配对、登记、会话、心跳、撤销和观测读取。                 |
| [`workflows/manage-infrastructure/hyperv-ubuntu.ts`](../apps/backend/src/workflows/manage-infrastructure/hyperv-ubuntu.ts) | 创建与释放平台自持 Ubuntu 底座，并接入 Docker 子资源池。                 |
| [`inventory/capabilities/hyperv-facts.ts`](../apps/backend/src/inventory/capabilities/hyperv-facts.ts)                     | 核对 Hyper-V Runtime 报告的模板事实是否匹配已登记的资格。                |
| [`inventory/capabilities/tart-facts.ts`](../apps/backend/src/inventory/capabilities/tart-facts.ts)                         | 核对 Tart Runtime 报告的模板事实是否匹配已登记的资格。                   |
| [`images/qualification/image-validation.ts`](../apps/backend/src/images/qualification/image-validation.ts)                 | 编排镜像的独立实机验证、取证和回收。                                     |
| [`images/catalog/image-publishing.ts`](../apps/backend/src/images/catalog/image-publishing.ts)                             | 发布满足资格的不可变镜像版本，并移动镜像别名。                           |
| [`images/cache/image-cache.ts`](../apps/backend/src/images/cache/image-cache.ts)                                           | 安排镜像预热和驱逐，并读取实际缓存与磁盘证据。                           |
| [`workflows/manage-platform/management.ts`](../apps/backend/src/workflows/manage-platform/management.ts)                   | 实施授权范围内的目录、预检、Ticket、原操作、节点准入、消费者和策略管理。 |
| [`audit/admin-actions/admin-command-journal.ts`](../apps/backend/src/audit/admin-actions/admin-command-journal.ts)         | 维护管理命令的原请求、回执、幂等和人工核对。                             |
| [`maintenance/holds/maintenance-holds.ts`](../apps/backend/src/maintenance/holds/maintenance-holds.ts)                     | 申请和释放机器维保占用，保留操作者与原状态。                             |
| [`maintenance/data-maintenance/maintenance.ts`](../apps/backend/src/maintenance/data-maintenance/maintenance.ts)           | 编排磁盘观测、准入状态、备份、保留和凭据维护。                           |
| [`maintenance/power/power.ts`](../apps/backend/src/maintenance/power/power.ts)                                             | 编排电源策略、资格配置和预演。                                           |
| [`maintenance/power/power-execution.ts`](../apps/backend/src/maintenance/power/power-execution.ts)                         | 编排获准的真实关机、唤醒及读回恢复。                                     |
| [`entrypoints/background/controller-lanes.ts`](../apps/backend/src/entrypoints/background/controller-lanes.ts)             | 将节点观测、操作对账、期限处理和运维安排在各自的后台循环。               |
| [`maintenance/recovery/controller-recovery.ts`](../apps/backend/src/maintenance/recovery/controller-recovery.ts)           | 核实旧执行权已撤销，按确认结果恢复账本控制权。                           |
| [`execution/reconciliation/tart-recovery.ts`](../apps/backend/src/execution/reconciliation/tart-recovery.ts)               | 在接收新申请前恢复 Tart 已有分配和原操作。                               |
| [`common/application-error.ts`](../apps/backend/src/common/application-error.ts)                                           | 定义应用与授权错误，以及可以明确判定的申请拒绝结果。                     |

## 持久化与权威记录

| 文件                                                                                                                                                   | 职责                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| [`persistence/index.ts`](../apps/backend/src/persistence/index.ts)                                                                                     | SQLite Worker 的调用入口，负责启动、请求、备份、完整性检查和关闭。    |
| [`persistence/worker.ts`](../packages/sqlite/src/worker.ts)                                                                                            | 单连接串行执行数据库读写、短事务、CAS、迁移和备份。                   |
| [`persistence/protocol.ts`](../apps/backend/src/persistence/protocol.ts)                                                                               | 定义主进程与 SQLite Worker 的请求、回执和错误协议。                   |
| [`workflows/manage-platform/storage/admin-stores.ts`](../apps/backend/src/workflows/manage-platform/storage/admin-stores.ts)                           | 集中导出管理员相关的存储模块。                                        |
| [`persistence/row-values.ts`](../apps/backend/src/persistence/row-values.ts)                                                                           | 处理 SQL 值、稳定 JSON、配置和制品校验及证据字段投影。                |
| [`tickets/storage/ticket-store.ts`](../apps/backend/src/tickets/storage/ticket-store.ts)                                                               | 持久化入队、调度候选、原子容量预留和 Ticket 终止。                    |
| [`tickets/storage/renewal-store.ts`](../apps/backend/src/tickets/storage/renewal-store.ts)                                                             | 持久化首次接用和续租提案，在写锁内裁决时间窗与版本。                  |
| [`tickets/storage/ticket-deadline-store.ts`](../apps/backend/src/tickets/storage/ticket-deadline-store.ts)                                             | 在短事务内登记到期、资源丢失和后续回收操作。                          |
| [`tickets/storage/foundation-lease-window.ts`](../apps/backend/src/tickets/storage/foundation-lease-window.ts)                                         | 用数据库时间核对提案和当前租约的有效窗口。                            |
| [`tickets/storage/foundation-ticket-store.ts`](../apps/backend/src/tickets/storage/foundation-ticket-store.ts)                                         | 读取 Foundation 契约快照，并按账本 revision 校验提交。                |
| [`tickets/storage/foundation-ticket-commit.ts`](../packages/sqlite/src/foundation-ticket-commit.ts)                                                    | 在同一写事务内提交 Foundation 契约快照与 Hitchlet 配套记录。          |
| [`tickets/storage/termination-context.ts`](../apps/backend/src/tickets/storage/termination-context.ts)                                                 | 组织终止条件、幂等完成记录及清理相关的持久化数据。                    |
| [`execution/storage/operation-store.ts`](../apps/backend/src/execution/storage/operation-store.ts)                                                     | 维护持久操作、重试、原生资源、就绪与清理回执及完整性对账。            |
| [`tickets/storage/read-store.ts`](../apps/backend/src/tickets/storage/read-store.ts)                                                                   | 按授权范围读取 Ticket 和关联租约、分配的事实。                        |
| [`identity/storage/identity-store.ts`](../apps/backend/src/identity/storage/identity-store.ts)                                                         | 保存 Bearer 凭据、浏览器会话及签发链路。                              |
| [`inventory/storage/host-agent-store.ts`](../apps/backend/src/inventory/storage/host-agent-store.ts)                                                   | 保存物理机代理配对、登记、启动代次、心跳与观测。                      |
| [`persistence/idempotency-store.ts`](../apps/backend/src/persistence/idempotency-store.ts)                                                             | 保存消费者原请求键、请求身份与已确认结果。                            |
| [`audit/admin-actions/admin-command-store.ts`](../apps/backend/src/audit/admin-actions/admin-command-store.ts)                                         | 保存管理员操作的去重键、未确认或已完成回执及人工核对。                |
| [`identity/secrets/secret-store.ts`](../apps/backend/src/identity/secrets/secret-store.ts)                                                             | 保存版本化加密秘密，并按引用读取。                                    |
| [`access/storage/access-material-store.ts`](../apps/backend/src/access/storage/access-material-store.ts)                                               | 生成、保存、读取分配专属的 SSH 访问材料。                             |
| [`access/storage/console-credential-store.ts`](../apps/backend/src/access/storage/console-credential-store.ts)                                         | 按 Ticket 和环境代次保存控制台凭据的签发与清理记录。                  |
| [`inventory/storage/machine-node-store.ts`](../apps/backend/src/inventory/storage/machine-node-store.ts)                                               | 保存 Machine、Node、容量池、人机共用策略和能力与资源拓扑事实。        |
| [`capacity/host-admission/human-use-guard.ts`](../apps/backend/src/capacity/host-admission/human-use-guard.ts)                                         | 从 Host 观察、策略、Hold 和其他分配读取共享机器准入所需的同一组事实。 |
| [`execution/connections/provider-connection-store.ts`](../apps/backend/src/execution/connections/provider-connection-store.ts)                         | 持久化连接发现记录、修订和启用状态。                                  |
| [`inventory/storage/hyperv-admin-store.ts`](../apps/backend/src/inventory/storage/hyperv-admin-store.ts)                                               | 保存 Hyper-V Runtime 配置、探测与模板证明。                           |
| [`workflows/manage-infrastructure/storage/hyperv-ubuntu-store.ts`](../apps/backend/src/workflows/manage-infrastructure/storage/hyperv-ubuntu-store.ts) | 持久化平台 Ubuntu、子容量池、Docker 接入和排空回收。                  |
| [`maintenance/storage/power-store.ts`](../apps/backend/src/maintenance/storage/power-store.ts)                                                         | 保存电源策略、能力、绑定、计划及预演记录。                            |
| [`maintenance/storage/power-execution-store.ts`](../apps/backend/src/maintenance/storage/power-execution-store.ts)                                     | 保存真实电源动作的资格、执行状态和回执。                              |
| [`images/storage/image-validation-store.ts`](../apps/backend/src/images/storage/image-validation-store.ts)                                             | 保存镜像草稿、制品、缓存计划与验证请求。                              |
| [`images/storage/validation-store.ts`](../apps/backend/src/images/storage/validation-store.ts)                                                         | 保存镜像验证分配的调度、事实、终止与清理。                            |
| [`images/storage/image-publication-store.ts`](../apps/backend/src/images/storage/image-publication-store.ts)                                           | 在写锁内核对资格证据，发布镜像并移动标签。                            |
| [`images/storage/image-cache-store.ts`](../apps/backend/src/images/storage/image-cache-store.ts)                                                       | 保存缓存任务认领、就绪、缺失和驱逐回执。                              |
| [`workflows/manage-platform/storage/profile-store.ts`](../apps/backend/src/workflows/manage-platform/storage/profile-store.ts)                         | 保存网络、存储 Profile 及其修订。                                     |
| [`workflows/manage-platform/storage/profile-revocation-store.ts`](../apps/backend/src/workflows/manage-platform/storage/profile-revocation-store.ts)   | 按冻结授权找出受影响的租约，提交撤销及清理。                          |
| [`images/storage/admin-read-store.ts`](../apps/backend/src/images/storage/admin-read-store.ts)                                                         | 生成管理侧镜像和镜像验证历史的授权读模型。                            |
| [`workflows/manage-platform/storage/management-store.ts`](../apps/backend/src/workflows/manage-platform/storage/management-store.ts)                   | 持久化消费者、配额、策略、准入、授权范围和管理审计。                  |
| [`maintenance/storage/maintenance-store.ts`](../apps/backend/src/maintenance/storage/maintenance-store.ts)                                             | 保存磁盘观测、暂停与恢复准入、备份、诊断和凭据轮换。                  |
| [`maintenance/storage/history-retention.ts`](../apps/backend/src/maintenance/storage/history-retention.ts)                                             | 按保留规则清理满足条件的历史记录。                                    |
| [`maintenance/storage/recovery-store.ts`](../apps/backend/src/maintenance/storage/recovery-store.ts)                                                   | 处理离线账本恢复、更新安装代次及控制权对账。                          |

## 执行适配

| 文件                                                                                                                                     | 职责                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`execution/ports/execution-port.ts`](../apps/backend/src/execution/ports/execution-port.ts)                                             | 定义执行计划、资源身份、可见事实及准备、检查、撤销、销毁的接口与回执。   |
| [`execution/dispatch/execution-registry.ts`](../apps/backend/src/execution/dispatch/execution-registry.ts)                               | 登记运行模式及其支持的环境与执行实现。                                   |
| [`execution/dispatch/execution-dispatcher.ts`](../apps/backend/src/execution/dispatch/execution-dispatcher.ts)                           | 按分配的冻结节点和执行计划选取 Provider。                                |
| [`images/cache/image-cache-port.ts`](../apps/backend/src/images/cache/image-cache-port.ts)                                               | 定义不同 Provider 共用的镜像缓存接口。                                   |
| [`execution/adapters/runtime/recovery-control.ts`](../apps/backend/src/execution/adapters/runtime/recovery-control.ts)                   | 核实恢复过程中旧控制权撤销与原资源归属。                                 |
| [`execution/adapters/runtime/runtime-credentials.ts`](../apps/backend/src/execution/adapters/runtime/runtime-credentials.ts)             | 按已批准的节点和连接修订选取凭据及远端客户端。                           |
| [`execution/adapters/docker/portainer-provider.ts`](../apps/backend/src/execution/adapters/docker/portainer-provider.ts)                 | 经 Portainer 创建、观察、停止和清理容器及网络，并协调 Runtime 本地能力。 |
| [`execution/adapters/docker/container-group.ts`](../apps/backend/src/execution/adapters/docker/container-group.ts)                       | 组织容器组成员、网络地址和创建参数。                                     |
| [`execution/adapters/docker/portainer-cache.ts`](../apps/backend/src/execution/adapters/docker/portainer-cache.ts)                       | 核对 Docker 镜像 digest，拉取、检查使用状态及清除缓存。                  |
| [`execution/adapters/docker/portainer-probe.ts`](../apps/backend/src/execution/adapters/docker/portainer-probe.ts)                       | 只读检查 Portainer 连通性、目标 Engine 和其身份。                        |
| [`execution/adapters/docker/portainer-request-error.ts`](../apps/backend/src/execution/adapters/docker/portainer-request-error.ts)       | 把 Portainer 调用错误映射到阶段及统一错误类别。                          |
| [`execution/adapters/runtime/runtime-network-port.ts`](../apps/backend/src/execution/adapters/runtime/runtime-network-port.ts)           | 定义节点侧网络的确保、检查、撤销和移除接口。                             |
| [`execution/adapters/runtime/runtime-network-client.ts`](../apps/backend/src/execution/adapters/runtime/runtime-network-client.ts)       | 发送已认证的 Runtime 请求并读取网络、存储和工作负载事实。                |
| [`execution/adapters/runtime/runtime-tool-packs.ts`](../apps/backend/src/execution/adapters/runtime/runtime-tool-packs.ts)               | 按原租约和容器身份挂载或卸载节点侧只读工具包。                           |
| [`execution/adapters/ssh/ssh-readiness.ts`](../apps/backend/src/execution/adapters/ssh/ssh-readiness.ts)                                 | 通过实际 SSH 核验容器主机指纹、用户身份和工作目录。                      |
| [`execution/adapters/hyperv/hyperv-provider.ts`](../apps/backend/src/execution/adapters/hyperv/hyperv-provider.ts)                       | 经 Hyper-V Runtime 协调 VM 的预配、就绪、停止和销毁。                    |
| [`execution/adapters/hyperv/hyperv-runtime-client.ts`](../apps/backend/src/execution/adapters/hyperv/hyperv-runtime-client.ts)           | 实现到 Hyper-V Runtime 的认证 HTTP 请求与响应校验。                      |
| [`execution/adapters/hyperv/hyperv-runtime-composition.ts`](../apps/backend/src/execution/adapters/hyperv/hyperv-runtime-composition.ts) | 装配 Hyper-V 执行、回收和来宾就绪检查依赖。                              |
| [`execution/adapters/hyperv/hyperv-runtime-resolver.ts`](../apps/backend/src/execution/adapters/hyperv/hyperv-runtime-resolver.ts)       | 从冻结的分配事实和原操作选择 Hyper-V Runtime 与清理通道。                |
| [`execution/adapters/hyperv/hyperv-ssh-readiness.ts`](../apps/backend/src/execution/adapters/hyperv/hyperv-ssh-readiness.ts)             | 核验 Hyper-V 来宾登录、Ubuntu 身份及需要时的 Docker Engine 事实。        |
| [`execution/adapters/hyperv/hyperv-ssh-relay.ts`](../apps/backend/src/execution/adapters/hyperv/hyperv-ssh-relay.ts)                     | 建立绑定指定 VM 的短期本地 SSH 转发。                                    |
| [`execution/adapters/hyperv/hyperv-console.ts`](../apps/backend/src/execution/adapters/hyperv/hyperv-console.ts)                         | 经同一 Hyper-V Runtime 核对控制台接入或来宾凭据。                        |
| [`execution/adapters/tart/tart-provider.ts`](../apps/backend/src/execution/adapters/tart/tart-provider.ts)                               | 经 Tart Runtime 协调 VM 预配、就绪、网络撤销和删除。                     |
| [`execution/adapters/tart/tart-runtime-client.ts`](../apps/backend/src/execution/adapters/tart/tart-runtime-client.ts)                   | 实现到 Tart Runtime 的认证 HTTP 请求与响应校验。                         |
| [`execution/adapters/tart/tart-runtime-composition.ts`](../apps/backend/src/execution/adapters/tart/tart-runtime-composition.ts)         | 装配 Tart 执行、回收和来宾就绪检查依赖。                                 |
| [`execution/adapters/tart/tart-runtime-resolver.ts`](../apps/backend/src/execution/adapters/tart/tart-runtime-resolver.ts)               | 按分配计划与已确认节点选择 Tart Runtime。                                |
| [`execution/adapters/tart/tart-ssh-readiness.ts`](../apps/backend/src/execution/adapters/tart/tart-ssh-readiness.ts)                     | 通过固定 SSH 检查核验 Tart 来宾就绪。                                    |
| [`execution/adapters/ssh/ssh-readiness-command.ts`](../apps/backend/src/execution/adapters/ssh/ssh-readiness-command.ts)                 | 为固定就绪探针提供有时限和输出上限的 SSH 调用。                          |
| [`execution/adapters/simulator.ts`](../apps/backend/src/execution/adapters/simulator.ts)                                                 | 实现带独立状态和测试故障控制的仿真执行与回执。                           |

## SQL 迁移

| 文件                                                                                                                                  | 职责                                           |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| [`persistence/migrations/001-initial.sql`](../packages/sqlite/src/migrations/001-initial.sql)                                         | 建立最初的 SQLite 账本、租约、容量与执行记录。 |
| [`persistence/migrations/002-session-credential-lineage.sql`](../packages/sqlite/src/migrations/002-session-credential-lineage.sql)   | 让浏览器会话关联其签发凭据。                   |
| [`persistence/migrations/003-validation-evidence.sql`](../packages/sqlite/src/migrations/003-validation-evidence.sql)                 | 建立冻结的执行绑定和验证证据。                 |
| [`persistence/migrations/004-managed-resource-identities.sql`](../packages/sqlite/src/migrations/004-managed-resource-identities.sql) | 在受管资源身份中体现服务对象的标识。           |
| [`persistence/migrations/005-host-observations.sql`](../packages/sqlite/src/migrations/005-host-observations.sql)                     | 加入物理机代理、心跳与观测记录。               |
| [`persistence/migrations/006-power-dry-run.sql`](../packages/sqlite/src/migrations/006-power-dry-run.sql)                             | 加入电源配置、计划约束和预演记录。             |
| [`persistence/migrations/007-operations-maintenance.sql`](../packages/sqlite/src/migrations/007-operations-maintenance.sql)           | 加入运维准入、备份与恢复状态。                 |
| [`persistence/migrations/009-foundation-ticket-ledgers.sql`](../packages/sqlite/src/migrations/009-foundation-ticket-ledgers.sql)     | 加入 Foundation 契约账本。                     |
| [`persistence/migrations/010-ticket-tool-mounts.sql`](../packages/sqlite/src/migrations/010-ticket-tool-mounts.sql)                   | 加入 Ticket 的 VS Code 工具挂载回执。          |
| [`persistence/migrations/011-hyperv-ubuntu-bases.sql`](../packages/sqlite/src/migrations/011-hyperv-ubuntu-bases.sql)                 | 加入平台自持 Ubuntu 底座及 Docker 子池账本。   |

SQL 迁移由 [SQLite Worker](../packages/sqlite/src/worker.ts) 按版本执行，实际应用历史记录在 `schema_migrations`，当前版本为 11。设计目录的 [`schema.sql`](design/schema.sql) 对应 v7。仓库没有单独的 008 迁移文件。

## 构建与开发

| 文件                                                                    | 职责                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------ |
| [`package.json`](../apps/backend/package.json)                          | 编译、测试、启动、初始化和秘密管理等工作区命令。 |
| [`tsconfig.json`](../apps/backend/tsconfig.json)                        | 将 `src` 编译到 `dist`。                         |
| [`scripts/copy-schema.mjs`](../packages/sqlite/scripts/copy-schema.mjs) | 将运行需要的 SQL 迁移复制到发布产物。            |
| [`scripts/dev-watch.mjs`](../apps/backend/scripts/dev-watch.mjs)        | 开发环境下监听编译，启动和重启本地后端子进程。   |
| [根 `Dockerfile`](../Dockerfile)                                        | 构建后端生产包并把 GUI 产物放入同源服务镜像。    |
