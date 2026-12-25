# Hitchlet 后端模块拆分实施计划

2026-12-06。本计划定义 `apps/backend` 的目标边界、迁移顺序和验收。接口与事件名称是实施目标。历史实机报告用于复用夹具与比对行为。本轮 Ticket 与环境资源主线见[首轮验收](HITCHLET-BACKEND-MODULARIZATION-ACCEPTANCE-2026-12-06.md)。

## 1. 交付范围

后端按业务功能独立拆分。每个模块有自己的规则、状态、窄入口和测试。申请、租用环境、扩容、增配、归还由用例组合各模块。第一阶段沿用一个后端进程、现有 SQLite Worker、Foundation 的契约和事件、Runtime Agent 协议及各 Provider 的原生执行方式。GUI 和 SDK 继续通过 `packages/contracts` 与后端交互。

正式消费者入口是 `POST /v1/tickets`、`GET /v1/tickets`、`GET /v1/tickets/{ticketId}`、`PATCH /v1/tickets/{ticketId}`，分别对应 SDK 的 `tickets.acquire/list/get/end`。票内环境访问和工具包只读挂载属于交付后的能力。管理员保留环境工作台、拓扑、票据、原操作和回执。租客从「我的 Ticket」进入自身环境。已有管理、Runtime、诊断和 Hyper-V 控制台能力按各自入口归位。前端取消节点控制页签的决定仍适用于界面。

交付以隔离 Windows → Hyper-V Ubuntu → Docker → TurboCli 实机链路为主，并验证其余现有能力的受影响路径。公有云 Provider、函数服务、Windows VHDX 与其他新工具包格式使用本计划的资源和证据语义扩展，分别完成自身接入与验收。

源码迁移从[当前后端索引](HITCHLET-BACKEND-MAP.md)、[票据模块](../packages/tickets/README.md)和[混合云计划](HITCHLET-HYBRID-IMPLEMENTATION.md)接续。已有 [首次热挂载实机报告](HITCHLET-HYBRID-FIRST-LIVE-2026-12-06.md)、[托管 Ubuntu 与父子额度实机报告](HITCHLET-HYBRID-MANAGED-LIVE-2026-12-06.md)和[双身份前端验收](HITCHLET-FRONTEND-ACCEPTANCE-2026-12-06.md)。

## 2. 目录与依赖

以下是二、三级目标结构。同职责、同状态的动作可以共用实现文件，跨模块经公开入口访问。根部保留进程入口 `server.ts` 和运维命令 `cli/`。当前目录、实际文件与入口见[后端源码语义索引](HITCHLET-BACKEND-MAP.md)。

```text
apps/backend/src/
├── server.ts          兼容现有 dist/server.js 启动路径
├── cli/               运维命令入口
├── tickets/          requests/ · contracts/ledger/ · contracts/terms/ · lifecycle/ · queries/ · events/
├── scheduling/       queue/ · matching/ · placement/
├── inventory/        machines/ · nodes/topology/ · agents/ · capabilities/
├── capacity/         pools/ · claims/ · host-admission/
├── compute/          specs/ · instances/ · groups/
├── network/          profiles/ · attachments/ · endpoints/
├── storage/          sources/ · volumes/ · mounts/ · retention/
├── environments/     specs/ · plans/ · instances/ · components/ · queries/
├── images/           catalog/ · qualification/ · cache/
├── tooling/          catalog/ · delivery/ · activations/
├── execution/        connections/ · operations/ · reconciliation/ · adapters/
├── identity/         principals/ · authentication/ · agent-enrollment/ · secrets/
├── access/           authorization/ · environment-access/ · console/
├── maintenance/      holds/ · power/ · recovery/ · data-maintenance/
├── audit/            admin-actions/ · resource-history/ · evidence/
├── workflows/        rent-environment/ · maintain-lease/ · return-environment/
│                     manage-infrastructure/ · manage-tool/ · qualify-image/ · manage-platform/
├── entrypoints/      consumer-http/ · management-http/ · agent-protocol/ · background/
├── bootstrap/        runtime/ · subscriptions/
└── persistence/      SQLite Worker · 事务协议 · migrations/
```

`entrypoints → workflows → 各业务模块` 是调用方向。`bootstrap` 创建各实例、注入依赖、订阅公开事件并持有释放句柄。占位、准备、接用、回收等后台任务调用同一组用例。业务模块内部的规则只依赖本模块 DTO、稳定值类型和窄端口。跨域引用传 ID、批准后的不可变输入或结构化证据。表结构、SQL 语句、API Request、Provider 客户端和订阅回调留在适配层。对外协议的 DTO 归 `packages/contracts`，运行时校验、HTTP 兼容映射和错误翻译在入口做一次。

环境装配由流程拿到各资源计划后交给 `environments` 固化。Provider 可以用一次原生调用交付多个能力，例如 Docker 创建将 CPU 限额、网络和挂载同时传给 Docker，再按域返回观测证据。执行适配器使用现有 Portainer、Hyper-V、Tart、Simulator 或 Runtime Agent 端口。Agent 继续维护原生端操作与回执，控制端核对操作身份、运行时身份及当前版本。适配器内部保留各平台的原生顺序。

### 状态对象与关系

| 对象                                          | 写入归属和含义                                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `TicketId`、`LeaseId`                         | Ticket。票记申请和履行约定，租约记实际授权、版本和已确认截止时间。Foundation 账本 revision 由契约适配负责。          |
| `AllocationId`、`EnvironmentId`、`generation` | 环境。分配是某次实际安排，环境 ID 是交付对象，generation 区分替换后的实际资源。先沿用当前存储键和投影映射。          |
| `MachineId`、`NodeId`、运行时身份             | 库存。实体机、可调度点、在可调度点上创建的实例有独立身份。Ubuntu VM 在 Engine 身份核验后可以承载新的 Docker 调度点。 |
| `PoolId`、`ClaimId`                           | 容量。子池由上一级已分配预算派生，容器扣子池，根池保持父 VM 预留。调度预算与实际强制的限额能力分别读回。             |
| `OperationId`、`controlVersion`、执行权 epoch | 执行。持久意图固定原请求、目标、代次和绑定版本。原生回执按这些字段关联并写回。                                       |
| 工具绑定与 IDE 运行 ID                        | 工具。只读绑定按环境代次和制品摘要固定。关闭后可复用绑定，重开产生新的 IDE 运行 ID，归还再按实际引用释放。           |

物理承载关系、容量派生、Ticket 委派分别入账。Foundation Tree 用于已知单父承载树的查询与校验。网络连接、共享挂载和工具包引用由各域持有，环境拓扑读模型在树上组合展示。公有云使用已知的账户、区域、配额和实例事实，物理宿主未知时保留未知。

## 3. 模块和子模块接口

表中接口是目标模块入口名称。方法采用显式类型、枚举与结构化结果。读接口按授权或内部用途区分。事件栏列出跨域事件与订阅点，模块内部转换可直接调用。只读子模块按需查询，读缓存和实时页面可订阅事实后刷新。

### 3.1 契约、调度与资源库存

| 模块／子模块                             | 职责与模块接口                                                                                                                          | 写入、发布与订阅                                                                                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tickets/requests`                       | 规范化申请、申请资格、拒绝原因及原请求身份。提供 `evaluateRequest`、`registerRequest`、`findRequestResult`。                            | 接受后写申请与队列事实，发布 `TicketQueued`。硬性不符当场拒绝，可等条件进入调度。                                                                            |
| `tickets/contracts/ledger`               | Foundation 契约命令、参与方、委派、账本快照及写入回执映射。提供 `prepareCommand`、`getLedger`。                                         | 在调用用例的事务内落账本与业务配套数据。原命令重放读原回执，账本 revision 冲突重新读取。Foundation 的本地 Committed 用于本模块观察。                         |
| `tickets/contracts/terms`                | 接用窗口、原租约截止、最大总期限和续租提案。提供 `evaluateClaim`、`proposeRenewal`、`confirmRenewal`。                                  | 裁决使用写锁内数据库时间。确认发布 `LeaseRenewed`，期限任务从持久提案和原租约恢复。                                                                          |
| `tickets/lifecycle`                      | `recordReservation`、`confirmHandoff`、`requestReturn`、`closeFromCleanup`。核对交付与归还证据对应同一分配。                            | `TicketUsable`、`TicketClosing`、`TicketClosed`。接用与归还用例执行这些命令，模块内部持有状态转换规则。                                                      |
| `tickets/queries` 和 `tickets/events`    | `getTicket`、`listMyTickets`、`getOperatorTicket` 和 `subscribe`。                                                                      | 查询读票与受限的交付投影。事件在持久提交后派发，派发与查询共用事件 enum 和已确认版本。                                                                       |
| `scheduling/queue`                       | `listRunnable`、`recordWaitReason`。管理等待顺序、等待原因和唤醒。                                                                      | 订阅 `TicketQueued`、`CapacityAvailable`、`NodeAvailabilityChanged`。启动和周期扫描从原队列状态恢复。                                                        |
| `scheduling/matching` 和 `placement`     | `match`、`rank`、`choosePlacement`。筛 OS、架构、运行时能力、镜像资格、网络及存储可行性。区分拒绝与等待。                               | 以库存和资源域提供的事实为输入。只产生候选和决策原因，真正可用量由容量在写锁内复核。                                                                         |
| `inventory/machines` 和 `nodes/topology` | `registerMachine`、`registerNode`、`getNode`、`getTopology`。持有实体、可调度点、承载父子和登记能力。                                   | 发布 `NodeAvailabilityChanged`，供调度、管理员拓扑与底座对账读回。                                                                                           |
| `inventory/agents` 和 `capabilities`     | `observeAgent`、`getObservation`、`recordCapability`。关联 agent boot、运行时实例、Engine 和探测证据。涵盖 Host、WSL 及 Provider 观测。 | 发布影响调度的 `NodeAvailabilityChanged`。观测过期按现有周期刷新，迟到的旧 boot 观测由现有版本检查拒绝。                                                     |
| `capacity/pools`                         | `createRootPool`、`derivePool`、`setAdmission`、`getBudget`。约束子池额度和来宾保留。                                                   | 父实例与 Engine 已查实后，随节点登记原子发布可用子池。排空时停止子池接收新预留，已分配的环境继续按原租约使用。重新具备可预留额度时发布 `CapacityAvailable`。 |
| `capacity/claims` 和 `host-admission`    | `reserve`、`confirmUse`、`release`、`getClaims`。共享实体机的人工占用、维护 Hold 和余量参与实时裁决。                                   | 仅真实额度增加发布 `CapacityAvailable`。未知资源占用仍计入账本。写锁内检查父状态、机器使用条件和余量。                                                       |

### 3.2 资源绑定与环境

| 模块／子模块                             | 职责与模块接口                                                                                                                       | 写入、发布与订阅                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `compute/specs`、`instances`、`groups`   | `planCompute`、`recordInstance`、`recordGroup`、`getRuntimeIdentity`。区分实体机、VM、容器、运行组的规格、实际身份、限额与就绪条件。 | 用例提交了匹配代次的原生证据才更新，发布影响环境的 `ComputeObserved`。组件观测供环境核验。                           |
| `network/profiles`                       | `resolveNetwork`、`setProfileRevision`、`revokeGrant`。持有网络配置版本、申请/租约授权和受影响绑定。                                 | `NetworkGrantChanged` 供运维/归还用例与管理视图使用。现有影响在用授权的撤销动作由用例协调原子写入。                  |
| `network/attachments` 和 `endpoints`     | `planAttachment`、`recordNetworkObservation`、`getEndpoint`、`recordRevocation`。端点说明地址、协议、用途、访问范围和连通证据。      | 发布 `NetworkBindingChanged`。环境读绑定核验，访问读可用端点，归还按原操作比对撤销证据。                             |
| `storage/sources` 和 `volumes`           | `resolveSource`、`resolveStorageGrants`、`planVolumes`、`getVolume`。管理授权源、工作区、用户目录、拥有卷和临时空间。                | 发布 `StorageGrantChanged` 或将卷观测并入 `StorageBindingChanged`。撤权涉及在用租约走显式事务。                      |
| `storage/mounts` 和 `retention`          | `planMounts`、`recordMounts`、`planRelease`、`verifyRelease`。区分来源、目标、读写模式及 detach、保留、销毁。                        | 发布 `StorageBindingChanged`。归还按计划核实临时卷已移除、工作区数据按授权保留。共享包缓存由工具管理引用。           |
| `environments/specs` 和 `plans`          | `resolveEnvironmentSpec`、`freezePlan`、`getFrozenPlan`。组合镜像与计算、网络及存储计划，固定版本和能力要求。                        | 父底座或租客占位时落不可变计划。重试读原计划，变更由显式替换流程产生新代次。                                         |
| `environments/instances` 和 `components` | `allocate`、`recordComponents`、`markVerified`、`beginCleanup`、`confirmCleanup`。持有期望状态和组合证据。                           | 发布 `EnvironmentAllocated`、`EnvironmentVerified`、`EnvironmentCleaned`。用例收到执行回执或扫描到未完成阶段后推进。 |
| `environments/queries`                   | `getTenantEnvironment`、`getAdminEnvironment`、`getEnvironmentTopology`。组合已确认事实、组件和 Ticket 双向引用。                    | 读取各模块投影。管理员按授权打开节点与票，租客仅见原票所交付的环境。                                                 |

### 3.3 制品、工具与执行

| 模块／子模块                               | 职责与模块接口                                                                                                                             | 写入、发布与订阅                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `images/catalog`                           | `getImageVersion`、`resolveImageAlias`、`registerArtifact`、`moveAlias`。管理 OCI、VM 模板、摘要、OS 和架构。                              | 发布 `ImageCatalogChanged`，供调度与管理目录刷新。固定计划继续引用原制品。                                                                   |
| `images/qualification` 和 `cache`          | `requestQualification`、`recordQualification`、`publishImageVersion`、`requestCache`、`reconcileCache`。                                   | 资格用例复用资源和执行能力，按实机验证、清理证据裁决发布。缓存走独立通道，发布影响调度的 `ImageAvailabilityChanged`。                        |
| `tooling/catalog` 和 `delivery`            | `resolveToolVersion`、`prepareToolPack`、`getToolBinding`。固定 OS/架构/ABI、摘要、目标路径、可写目录和共享缓存引用。                      | 从现有 VS Code 专用包提取通用边界。按实际制品和代次记录绑定。管理目录读取工具制品与安装能力。                                                |
| `tooling/activations`                      | `requestOpen`、`requestClose`、`getActivation`、`recordActivation`。记录工具包绑定的启用、确认与撤回，消费端持有自己的服务运行和入口状态。 | 发布 `ToolActivationChanged`。增配用例处理执行回执。重放按原请求键合并，归还和晚到确认以有效租约与代次裁决。                                 |
| `execution/connections` 和 `adapters`      | `probeConnection`、`getConnectionRevision`、`execute`、`inspect`、`cleanup`。调用 Provider API 并转换原生证据。                            | 发布影响可用性的 `ProviderConnectionChanged`。以原操作、绑定版本和资源身份调用现有 Portainer、Hyper-V、Tart 等端口。                         |
| `execution/operations` 和 `reconciliation` | `enqueue`、`claimWork`、`recordReceipt`、`getOperation`、`reconcilePending`。区分完成、明确失败、结果未知。                                | 发布 `OperationQueued`、`OperationReceiptRecorded`。订阅唤醒创建、清理、缓存或工具通道。启动和周期扫描续办，识别原生存在与归属后再决定重试。 |

### 3.4 平台、权限、入口与装配

| 模块／子模块                                          | 职责与模块接口                                                                                                          | 写入、发布与订阅                                                                                         |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `identity/principals`、`authentication`               | `getPrincipal`、`authenticate`、`issueSession`、`revokeCredential`。统一消费者、管理员和代理标识及会话来源。            | 发布 `IdentityChanged`，入口与已建订阅按当前权限处理。会话 lineage 和凭据轮换沿用原存储约束。            |
| `identity/agent-enrollment`、`secrets`                | `pairAgent`、`verifyAgent`、`resolveSecretRef`、`rotateSecret`。管理配对、登记、会话和密钥引用。                        | 代理归属和撤销可发布 `IdentityChanged`。心跳与 boot 事实交库存。事件与证据只包含必要引用。               |
| `access/authorization`                                | `authorizeAction`、`mayReadTicket`、`mayReadEnvironment`。核角色、范围、对象所有权和权限变化。                          | HTTP、SDK 对应后端入口与工作流显式调用。SSE 复用现有授权和会话撤销语义。旧请求回读按当前权限裁决。       |
| `access/environment-access`、`console`                | `issueEnvironmentAccess`、`revokeEnvironmentAccess`、`openConsoleSession`。管理票内连接材料、租约代次和控制台会话。     | 新签发在写锁内核有效租约与版本。发布 `AccessGrantChanged`。撤权后既有原生端点/会话由归还或撤权流程查实。 |
| `maintenance/holds`、`power`                          | `setHold`、`clearHold`、`planHostPower`、`executeHostPower`。覆盖人机共用、WSL 使用证据、维护排空和已有电源计划及执行。 | `MaintenanceChanged` 供准入和调度刷新。原生电源结果读回，活跃占用或证据未知按既有策略处理。              |
| `maintenance/recovery`、`data-maintenance`            | `recoverControl`、`createBackup`、`verifyRestore`、`applyRetention`。管理控制权恢复、数据库备份/保留、磁盘及维护状态。  | 发布影响准入的 `MaintenanceChanged`。控制切换核原执行权，旧回执按原 epoch 和作用域读回或拒绝。           |
| `audit/admin-actions`、`resource-history`、`evidence` | `recordAdminOutcome`、`listTimeline`、`readEvidence`。管理动作及幂等回执、资源历史和原始证据引用。                      | 关键审计和操作结果随业务事务提交。订阅用于读模型刷新。现有带保留周期的 `events` 支持历史/SSE。           |
| `entrypoints/consumer-http`、`management-http`        | 解析四个租客动作、票内专项能力、管理环境与 Ticket、操作和诊断。通过 SDK 契约映射 HTTP/SSE。                             | 路由不派发业务事实。输出同一用例提交结果。租户和管理员沿现有投影和权限路径。                             |
| `entrypoints/agent-protocol`、`background`、`cli`     | Agent 接收与回执、后台定期扫描和 CLI 工具。输入 actor/agent 上下文和经过校验的请求。                                    | 后台用例通过装配层订阅，CLI、HTTP 和后台共用业务命令。                                                   |
| `bootstrap/runtime`、`subscriptions` 和 `persistence` | 装配 Provider、Worker、模块、事件与 HTTP 生命周期。持久层管理连接、迁移、备份接口、数据化事务协议。                     | 按依赖顺序启动、首次对账后沿现有语义提供服务。进程退出释放订阅与 Worker。业务事件由各事实拥有者发布。    |

### 3.5 外部协议与核心端口约定

| 调用面            | 输入和输出约定                                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 租客申请          | `POST /v1/tickets` 接调用者、`Idempotency-Key` 和现有 `AcquireRequest`。硬性拒绝返回原因，受理返回 `202`、原票及状态地址。TurboCli 正常路径使用 `hitchlet-ticket-contract: consumer`，以当前 SDK 发送的契约为准。 |
| 租客查询与结束    | `GET /v1/tickets` 按当前主体分页，`GET /v1/tickets/{ticketId}` 返回同一张票及授权投影。`PATCH` 接 `desiredState: "closed"` 和幂等键，结果关联原票。消费者以 `pending/ready/closing/closed/failed` 判断进展。      |
| 管理及专项入口    | 管理环境、节点、票据、原操作及维护从现有管理协议进入。票内访问、控制台和通用工具包使用各自的能力路由，按租约与代次核对。                                                                                          |
| Agent 与 Provider | 输入采用现有 Runtime/Host 协议及固定目标。Provider 适配接 `ProvisionIdentity` 与冻结计划，交回结构化创建、观察、就绪、清理回执，明确已确认、明确失败或未知。                                                      |
| 调度 → 容量       | 调度传候选 Node/Pool、要求额度和所用观测版本。流程交付稳定的分配/claim 身份，容量返回预留成功、当前不可用或版本冲突。                                                                                             |
| 环境 → 契约       | 交付或回收证据指向同一分配、代次及相应操作 ID。Ticket 核有效期、授权及所处阶段，返回接受、阶段冲突或原回执。                                                                                                      |
| 执行 → 各资源域   | 使用原 Operation/Allocation、代次和连接修订。资源域接收计算、网络或存储自己的类型化观测，返回已接收、重复或旧代次。环境只组合实际接收的证据。                                                                     |

受理和阶段冲突经现有 API 错误映射返回。业务写入的版本与当前主体由负责模块裁决。接口参考 [消费者契约](../packages/contracts/src/consumer-ticket.ts)、[SDK](../packages/sdk/src/consumer-tickets.ts)及[原生执行契约](../packages/execution-contract/src/index.ts)。

## 4. 用例入口与事件接线

### 4.1 编排用例

| 子模块                            | 公开给入口或后台的用例                                            | 编排责任与恢复入口                                                                                                         |
| --------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `workflows/rent-environment`      | `requestEnvironment`、`scheduleNext`、`continueProvisioning`      | 即时裁决申请并写入队列。选定候选后原子占位及创建意图，按执行回执和环境代次确认组件。启动与定期扫描恢复已受理票和未完分配。 |
| `workflows/maintain-lease`        | `confirmReadyEnvironment`、`reconcileRenewals`、`expireDueLeases` | 把资源已核验推进到自动接用与 Ticket 可用。兼顾普通续租和首次接用窗口。期限通道独立于耗时的原生创建、清理和缓存。           |
| `workflows/return-environment`    | `endTicket`、`continueReturn`                                     | 按排队撤回、准备中终止、租用中归还或到期选取处理路径。终止后撤入口、收工具和原生资源，证据完备时结案。                     |
| `workflows/manage-infrastructure` | `createBase`、`enrollChildRuntime`、`reconcileBases`、`drainBase` | 管理平台自持 Ubuntu 等底座。核验 VM 与 Engine 归属后登记子节点及子池。核验缺失时暂停新分配，排空完成后回收。               |
| `workflows/manage-tool`           | `openTool`、`closeTool`、`reconcileToolOperation`                 | 查租约与代次、解析工具包、完成只读挂载并回执给消费端。归还先使旧入口失效，再按原操作查实工具清理。                         |
| `workflows/qualify-image`         | `startValidation`、`finishValidation`、`publishQualifiedImage`    | 用独立环境执行镜像资格验证，持有验证目标与证据。校验验证环境清理后，再按原规则发布镜像。                                   |
| `workflows/manage-platform`       | `revokeProfile`、`applyMaintenance`、`reconcileControl`           | 组合网络/存储撤权与受影响租用的收尾、维护排空及控制权恢复。管理目录、可行性与概览通过只读用例组合。                        |

通用只读工具包挂载和归还归 Hitchlet，IDE 进程与浏览器代理继续由 TurboCli Worker 和 Center 管理。Hitchlet 确认本次只读挂载后交付绑定回执。TurboCli 确认 IDE 运行和 HTTP/WebSocket 入口后才向用户显示已打开。关闭先撤 TurboCli 入口再停止对应 IDE 运行。重开保留原只读绑定与租约，生成新的 IDE 运行记录。归还由 Hitchlet 查实整个环境的清理，TurboCli 依原票对账自身代理和配套资源。其他消费者可用同一工具绑定能力启动各自的进程。

业务完成的判断由对应的命令和事务表达。比如撤销网络 Profile 时，网络域计算受影响的授权和绑定，工作流关联租用并原子登记撤权、阻止新签发和待清理工作，再广播提交事实。监听器也可推动周期性重查，避免有些入口忘了唤醒。

### 4.2 事件签名与订阅登记

模块用 Foundation 的 `IEventSource` 暴露类型化 `subscribe`。枚举中的每种通知在模块入口定义一个明确业务含义。提交成功后由状态拥有者或其事务适配发布。业务命令只有一个明确接收方，返回接受、等待、拒绝、冲突或结果引用。订阅回调同步唤醒待办或刷新视图，原生 I/O 和持久处理在各自通道执行。

事件含必要的对象 ID、提交版本和时间。跨环境执行同时带分配 ID、代次和原操作 ID。接收者依此重读当前状态。SSE 按租客/管理员投影，保留现有会话撤销语义。凭据、访问材料及控制台数据通过授权请求返回。

| 发布者           | 已确认的事实                                                                                                                 | 装配层订阅                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Ticket           | `TicketQueued` 为已入队。                                                                                                    | 调度唤醒，租客和管理员票据视图刷新。                               |
| 容量             | `CapacityAvailable` 为新的可预留预算。                                                                                       | 调度唤醒，管理容量刷新。                                           |
| 库存             | `NodeAvailabilityChanged` 为可调度事实变化。                                                                                 | 调度与底座核验唤醒，拓扑刷新。                                     |
| 环境             | `EnvironmentAllocated` 为已落分配。                                                                                          | 环境和票据视图刷新。创建通道消费已登记的执行意图。                 |
| 执行             | `OperationQueued`、`OperationReceiptRecorded` 为待执行或原生回执已保存。                                                     | 按操作类型唤醒创建、归还、工具、镜像或底座通道。管理视图刷新。     |
| 计算／网络／存储 | `ComputeObserved`、`NetworkBindingChanged`、`StorageBindingChanged` 为资源事实更新。                                         | 环境核验与漂移对账唤醒，拓扑刷新。                                 |
| 环境             | `EnvironmentVerified` 为交付组件和技术就绪已核对。                                                                           | 租约接用通道唤醒。                                                 |
| Ticket           | `TicketUsable` 为接用和交付授权已确认。 `LeaseRenewed` 为新期限已确认。                                                      | 客户端状态和期限视图刷新。                                         |
| 网络／存储／访问 | `NetworkGrantChanged`、`StorageGrantChanged`、`AccessGrantChanged` 为授权或访问记录变化。                                    | 授权视图刷新，唤醒已经登记的撤权或收尾。                           |
| Ticket／环境     | `TicketClosing` 为终止和清理意图已登记。 `EnvironmentCleaned` 为原生清理证据已查实。 `TicketClosed` 为结案和容量收尾已提交。 | 归还通道按阶段唤醒。底座排空收到子结案后复核子池。视图和审计刷新。 |
| 镜像／工具       | `ImageCatalogChanged`、`ImageAvailabilityChanged`、`ToolActivationChanged`。                                                 | 调度或镜像目录复查，租客工具与管理员视图刷新。                     |
| 执行／身份／运维 | `ProviderConnectionChanged`、`IdentityChanged`、`MaintenanceChanged`。                                                       | 连接对账、身份投影和准入按各自用例重读。                           |

内部状态名与现有外部协议在入口投影中映射。现有 `ticket.ready` 对应技术制备完成阶段，`ticket.terminated` 对应开始归还。迁移时单测区分这两个阶段与用户可用、最终结案，公开事件流保留当前租客/管理员契约。事件重复、晚到或缺失都由持久工作和版本检查收敛。历史事件承担查询和 SSE，原操作承担可靠续办。复用现有 [Foundation 事件接线](../apps/backend/src/bootstrap/server.ts) 和 [后台分通道扫描](../apps/backend/src/entrypoints/background/controller-lanes.ts)。

## 5. 原子事务、重试和回收

先按现有表划归写入权限。`tickets`、`leases`、续期和 Foundation 账本归 Ticket，`allocations` 和冻结计划归环境，`capacity_pools`、`capacity_claims` 归容量，`operations` 及执行回执归执行。共享的 `managed_resources` 由各资源域通过按资源类型区分的持久接口更新。环境读组合结果，执行保留原生证据。沿用现有表和短事务，按命令与字段归属清理旧共享存储入口。

SQLite Worker 继续单写。用例提供类型化输入，各模块在自己的持久适配器生成明确的状态变更，由事务适配器转换为现有数据化批处理。跨线程传数据，原生 I/O、SSH、挂载、探测和异步等待在事务外执行。继续使用当前 schema 11 和现有约束，避免把目录迁移和数据迁移合成一次切换。确需改表时沿用现有编号序列，并验证构建仍复制 SQL 文件。涉及现有数据结构、fence 或备份的改动验证新库、代表性 v11 副本及两种现有 v8 升级夹具。

| 原子点             | 同一事务确认                                                                                                       | 中断或并发处理                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| 受理、排队或撤回   | 按原调用者、幂等键和规范化请求关联票据、队列状态及回执。排队撤回核实当前仍在等待。                                 | 相同请求读回原票。不同内容复用键返回冲突。调度若发现选中的票已结束，转下一候选。                             |
| 选中节点与预留     | 当前票未结束、父池可用、额度有效、节点证据能满足计划。一起写 claim、分配、冻结计划、票据进展与创建意图。           | 竞争在写锁内裁决。失败整体回滚。提交后漏通知由待创建意图恢复。                                               |
| 资源核验与自动接用 | 环境组件和制备回执在当前分配代次下固定。接用事务另核当前租期和前一版本，一起更新授权、租约和 Foundation 契约回执。 | 保留“环境已核验、票仍等待”的可恢复状态。到期或归还抢先提交时，接用按同一票读取结果并接续清理。               |
| 续租与到期         | 普通续期、首次接用均在锁内用数据库时间核对原租约有效期及适用决策截止。首次接用另核 `claim_by`。                    | 保留一次有效决策。到期与续租竞争按已确认的旧期限和赢得事务的版本推进。                                       |
| 底座与子池         | 父 VM 原生身份、当前代次、子 Engine 证明、预算与子节点发布一起核对。排空先关子池准入。                             | 原生观测未知或身份变化时停止新分配，持有预算。父清理只在子占用归零后登记。迟到观测不得重新开放排空中的池。   |
| 工具与访问         | 开关工具、签发访问或提交确认时核对租约、代次、现有资源配置及原操作。入口状态与访问回执一起写入。                   | 归还先到时，晚到挂载或 IDE 启动回执归入原操作清理，不能恢复入口。丢响应重查真实 mount、进程、健康和入口。    |
| 开始归还及结案     | 开始归还时停止新签发并保存撤销、清理意图。查实当前代次的原生清理后，同事务写最终回执、额度释放、契约结案和历史。   | 未知、超时、不可用或待核证继续持有资源与容量。新旧代次资源分别校核。工作区保留与临时卷销毁按原授权计划执行。 |

执行保留原 `OperationId`、请求摘要、分配代次、控制版本、连接修订及执行权 epoch。收到迟到回执时按原操作归档，与当前代次不符的内容不得推动现役状态。回执未知时先按原有标记和 Provider/Agent 账本核对实际对象及归属，再恢复原操作。任意阶段的 HTTP 重试使用原请求身份和当前调用者授权。保留创建、租期、清理、缓存的独立通道，慢 Provider 调用期间按时处理到期。

复用[分配写事务](../packages/sqlite/src/tickets/reservation-store.ts)、[Foundation 契约提交](../packages/sqlite/src/foundation-ticket-commit.ts)、[原操作与清理证据](../packages/sqlite/src/execution/operation-store.ts)及[宿主共享准入](../packages/sqlite/src/tickets/machine-admission.ts)。

## 6. 迁移顺序与开工任务

先在当前工作区确认两仓 revision、未提交的后端目录整理和已有证据。以包含已完成 Ticket 整理的候选为起点，记录源码与锁文件状态。Hitchlet 为主写集，TurboCli 使用现行 Center、SDK 和 Worker。联验若发现契约侧确有变更，再定向改对应调用和测试。Foundation 先复用当前固定版本，通用能力缺失或缺陷单列记录。运行配置、模型绑定和存储参数复用已验证形状，实际资源均指向本次隔离夹具。

| 切片                            | 施工任务与旧入口                                                                                                                                                                                                                                             | 收口条件                                                                                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **0 · 固定现行链路**            | 记录 HTTP/SDK 的四个票据动作、管理员环境定位、经后台进入 Provider 的创建和回收、运行时入口。建立基线测试输出和隔离实机参数表，确认两个历史报告及证据可回读。                                                                                                 | 能从同一原票追到原创建与清理操作，确认当前候选如何启动。                                                                                                                                         |
| **1 · 先抽业务编排与事务**      | 从 `TicketService.reserveNext`、`ConsumerTicketLifecycle`、`TicketDeadlines`、`OperationWorker` 和 `SQLiteOperationStore.finishCleanup` 抽出申请、交付、接用与归还用例。先接现有模块适配器和原 SQL。把 HTTP 与 Worker 的业务广播搬到提交边界，接线移到装配。 | 新用例用同一原生适配器完成申请到归还。原子点、截止时间、并发、丢通知及恢复的定向测试通过。                                                                                                       |
| **2 · Windows 与 Ubuntu 父级**  | 归拢 `machine-node-store`、Host Agent、共享使用与能力证明。拆出 Capacity 的根池、派生池、claim 和主机准入。把 `HyperVUbuntuService` 的父 VM、Engine 验证和排空转给管理底座用例。                                                                             | 普通 Windows 使用策略依然有效。通过管理入口创建一台 Ubuntu，读到同一 VM/Engine 和唯一子池。未知父状态暂停新分配，现有额度和旧操作仍可读。                                                        |
| **3 · Docker 子环境与资源边界** | 从冻结的 `ProvisionPlan`、作业和 Profile 存储拆开计算、网络、存储、环境。为子池添加选择与占位测试，归还统一读各域证据。管理拓扑从这些投影组合，容器创建仍走 Portainer 原生路径。                                                                             | TurboCli 以四动作契约跑完一条无 IDE 云线。子分配只扣 Ubuntu 池，容器拥有实际授权绑定。退出后环境、端点、卷和账户状态可对账。                                                                     |
| **4 · 工具、重试和父子清退**    | 将工具包的授权归到用例，工具目录、按需启用、挂载和 IDE 运行分开管理。接回 TurboCli 现有代理和 Worker。用同一父环境运行两条云线完成实机矩阵。                                                                                                                 | 同租约关开 VS Code，原任务和容器连续，B 不受 A 影响。覆盖一次丢响应或通知并恢复。逐级归还后两层额度回基线。                                                                                      |
| **5 · 整后端收口**              | 归拢身份与访问、镜像资格和缓存、维护和电源、备份恢复、审计、HTTP/Agent/CLI 和装配。逐一划归仍由 `app.ts`、旧 `application`、`domain` 或共享存储暴露的行为。清理迁移期间的转发和反向依赖。                                                                    | 同一候选通过全仓测试和受影响入口验证。管理员／租客视图回归，Portainer、Hyper-V、Tart 及 Agent 的受影响用例和相应凭据、回收路径通过。最终候选复验主链或复用同一输入且相关实现未变的有效实测证据。 |

共用装配、依赖方向和原子事务由一个集成写者负责。资源模块可按所属目录并行迁移，各自验证公开入口，集成按上表顺序接入。每个切片记录已迁移的当前文件和仍在转接的入口。最终用源码检查确认模块外部只有公开入口，SQL 与 Provider 客户端停留在适配层。沿用 Foundation 编码风格，修改后的测试随对应职责归位。各切片按真实流程校准，额外能力缺口只有影响当前验收时才并入本轮。

### 可复用回归

在仓库根目录执行，候选的依赖用锁文件固定。先跑当批定向测试，最终运行全仓检查。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @hitchlet/backend exec vitest run test/foundation-lease.integration.test.ts test/lease-background.test.ts test/operation-store-integrity.test.ts
pnpm --filter @hitchlet/backend exec vitest run test/hyperv-ubuntu-infrastructure.test.ts test/hyperv-provider.test.ts test/management.test.ts test/foundation-ledger-recall.test.ts
pnpm --filter @hitchlet/sqlite exec vitest run test/foundation-ticket-store.test.ts
pnpm --filter @hitchlet/runtime-agent exec vitest run test/tool-packs.test.ts test/runtime-host-egress.test.ts
pnpm --filter @hitchlet/sdk exec vitest run test/client.test.ts
pnpm format:check
pnpm typecheck
pnpm test
```

消费端复用同一候选构建的 SDK 做 TurboCli 相关回归。包括 Cloud Line 申请契约、租期刷新、IDE 通道、Worker 重连和浏览器。访问、SSE 身份切换、管理范围与旧链接走现有 GUI 测试，补做权限独立读回。对新拆分至少补一条真实存储的贯穿用例，模拟提交后漏唤醒、恢复原操作和重复接线。原生创建失响应、未知回收和写锁内期限已有相应用例，沿迁移后的公开入口复用。

## 7. 隔离实机验收

### 7.1 启动准备与真实入口

1. 记录 Hitchlet 与 TurboCli 候选 SHA 或写集摘要、SDK 构建来源、封存 Ubuntu 模板、无 IDE AMD64 镜像及工具包 digest。使用专用后端进程、SQLite、Runtime 和 Center 实例。配置目录、端口、凭据、镜像别名和挂载数据均为本轮独立资源。Windows 侧使用已验证 Hyper-V 模板与既有网络方案，保留正常使用策略。
2. 从[现行运行手册](runbook.md)和[托管实机报告](HITCHLET-HYBRID-MANAGED-LIVE-2026-12-06.md)复用启动、版本核验与配置形状。Windows Runtime 用本轮命名空间和根目录。来宾使用原生 Linux `amd64` Docker 与 Portainer，核实 VM GUID、来宾事实和 Engine 身份的关联。预备独立工作区与用户目录。第一轮用已有验证的 glibc 制品组合和只读 ext4，验证 Linux Runtime 的传播、设备和挂载路径。
3. 管理端用正式管理 SDK 或等价路由。通过 `PUT /v1/infrastructure/hyperv-ubuntu/{allocationId}` 创建，`GET` 查原分配，`PUT .../docker-runtime` 核验并登记子 Runtime，`POST .../release` 发起排空。复用[当前 SDK 管理入口](../packages/sdk/src/admin.ts)。
4. TurboCli 走现有测试 Center 的 HTTPS、SDK 和真实 Worker。启用新版四动作消费者契约，核实 SDK 实际请求、准备命令、原票响应和 Worker 日志。Chrome 通过正常入口打开、关闭和重开 IDE，并在各自工作区读写探针。管理员与租客分别登录测试实例，覆盖环境和 Ticket 双向定位、跨归属拒绝、身份切换后旧订阅关闭。
5. 如果已有 Studio 证据目录，参考同级 `.hitchlet-foundation-artifacts/20261206-hyperv-managed.bdVwvVAL` 的 `controller/managed-flow.mjs`、`child-flow.mjs`、`capacity-proof.mjs` 和 `turbocli/executed-hybrid-live-browser.mjs`。它们是历史实测脚本。先核对旧路径、端口和目标资源，把所需入口明确换成本轮值，浏览器脚本在新隔离工作区运行。也可用现行 UI/SDK 完成同等读回。已有[脱敏证据](HITCHLET-HYBRID-MANAGED-EVIDENCE-2026-12-06.json)提供字段对照。

### 7.2 执行步骤与通过判据

| 步骤                               | 正常入口与操作                                                                                                                            | 必须读回的通过证据                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A · Windows → Ubuntu**           | 先读根池基线。管理端创建专用 Ubuntu，按原分配重放一次。Ubuntu 就绪后登记原生 Docker。                                                     | Windows 原生核对一台测试 VM，只有一份父分配预算。VM GUID、来宾事实和 Engine ID 对应。子池额度受父预算、实际 Engine 可见资源和来宾留量约束。                                                                                                                                                                        |
| **B · Ubuntu → Docker → TurboCli** | 通过 TurboCli 分别创建 A、B 两条云线，使用两个独立工作区和用户目录。真实 SDK 查各自原票及列表。                                           | 两张票各有一个交付环境。记录 `pending → ready`，接用由后端推进。根池仍是父预留，子池有 A、B 两笔占用。两条线运行用户探针，点击前确认无 IDE 挂载和进程。                                                                                                                                                            |
| **C · 同租约开、关、重开**         | A 从浏览器打开 VS Code，编辑保存并用集成终端写文件。B 打开 IDE，验证重复请求。A 关闭后再打开。                                            | 从 Ubuntu 和容器读回只读 ext4、摘要、挂载 ID，写入工具目录失败而工作区正常。关闭后旧 HTTP/WS 失效，旧 IDE 退出；原工作继续。重开是新 IDE 运行 ID，原工具包操作、只读挂载、租约、分配、代次、容器、镜像、创建/启动时间、重启计数和原任务 PID 启动刻度一致，前次文件可读。B 独占自己的绑定并可共享同一只读 backing。 |
| **D · 可恢复接线**                 | 在隔离实例中，一次受控地验证事务提交后丢通知，或原生动作完成后回执未到。用原请求/操作恢复，另在定向测试覆盖另一失效窗口、重复和晚到通知。 | 补扫或重试继续原票与原操作。核实际资源只有一份，无新增 VM、容器、挂载或重复扣账。把故障注入点、恢复入口和前后读回写入证据。                                                                                                                                                                                        |
| **E · 排空与逐级归还**             | 管理端令 Ubuntu 底座排空。在 A、B 仍运行时验证新子分配被拒绝或等待。用四动作契约结束 A，再结束 B，等待父级完成原清理。                    | A 的环境清理后只剩 B 子占用，B 继续工作，根池父预算仍在。B 归还后两容器、各自工具绑定和最后一个共享 loop 设备消失。父 VM 原操作结案后从 Hyper-V、CIM 两边查不到本轮实例，根池和子池均回到起始基线。保留数据按路径读回，旧 IDE 和访问入口实测失效。                                                                 |

预期出现的错误由 fixture 有界控制，记录原始状态和恢复结果。若 Provider 结果未知，等核对实际归属及资源状态后再结案。未核实的环境、占用和操作保留到下一次正常续办，报告中写明卡点和可用回执。

### 7.3 验收证据与收口

每轮使用自己的证据目录，保存候选版本、模板/镜像/工具包摘要、测试与构建退出码、实际 URL 身份范围、原票／租约／分配／代次／操作 ID、Windows/Ubuntu/Docker/浏览器原始观测、父子池时点快照及清理终读。浏览器至少保留开、关、重开与两身份读回。保存原始证据 SHA-256 清单，仓库保留可复验的脱敏报告及相对证据索引。证据中的运行标识和测试路径可以保留，访问材料和秘密值按既有凭证管理方式保存。

验收结束从正常入口停用本轮临时 Runtime、转发、专用服务及入口，保留独立测试账本、证据与已明确保留的封存模板。需要保留用户复核入口时使用授权范围内的隔离读回，记录它指向哪份测试数据。若需要切换回上一候选，先按原操作对账。数据库兼容且未完成生命周期已明确时才换回上一构建。涉及 schema 变更时使用现有备份恢复路径并重新核查已经产生的外部资源。

完成条件同时包括模块依赖核查、全仓格式/类型/测试、涉及入口的定向回归、真实 Hyper-V/Docker/TurboCli 与双身份证据。报告分别列出本次通过、复用的有效历史证据和待核部分。此前报告只作为本次实验的基线。
