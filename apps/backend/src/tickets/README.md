# Hitchlet Ticket 业务模块

Ticket 是消费者获得使用计算环境的契约。它把申请人、冻结承诺、实际分配、使用期限和回收证据关联起来。后端的其他模块从 [`index.ts`](./index.ts) 接入 Ticket。

Foundation 负责通用契约、当事人、命令、状态转换、修订和回执。Hitchlet Ticket 模块负责声明什么资源可以承诺、什么时候能交付或接用，以及什么事实足以收回和结算。外部执行仍由现有环境、容量和 Provider 能力承接。

## 1. 从 Foundation 复用什么

现有桥接用 `Ticket<LeaseContractScope, LeaseContractEvidence>` 与 `TicketManager`。Hitchlet 把稳定的消费者 ID 映射为履约方，把控制器映射为签发方，把已认证并核实的执行结果映射为证据提供方。资源范围含 Ticket ID、CPU、内存和临时盘请求。证据绑定原环境分配、租约、代次、控制版本和操作 ID。凭据轮换不会改变契约当事人。[契约桥接与证据政策](../../../../packages/sqlite/src/tickets/hitchlet-ticket-ledger.ts)

| 业务事实 | Foundation 语义 | 当前接入 |
| --- | --- | --- |
| 申请受理并入队 | `Offer` | 同一事务建立根契约、排队票和原申请记录。 |
| 预留容量并登记准备操作 | `BeginFulfillment` | 同一事务绑定原分配、租约、容量预留和准备意图，随后执行器才可创建资源。 |
| 环境达到 `ready` | 已登记履行的契约可以继续等待接用 | `ready` 表示资源达到接用条件。实际资源就绪和契约接收有各自的记录。 |
| 首次接用确认 | `Accept` | 通过写锁下的截止和版本检查后，契约接收与有效租约回执一起提交。 |
| 取消尚未开始履行的排队票 | `Recall`，结算为 `Withdrawn` | 没有分配时可直接撤回。该票没有原生资源回收证明。 |
| 主动归还、管理员撤销、到期或故障后的终止 | `Recall` | 已登记履行的票沿用原分配和清理意图。结果未查实时保持收回中。 |
| 原资源已查实清理并完成归还 | `ConfirmRecall` → `Settle`，结算为 `Recalled` | 先保存实际资源清理和额度释放，再用原回执幂等对账 Foundation。清理证据必须匹配原分配和代次。 |
| 普通续租、冻结授权的实际有效期 | Foundation 提供 `Extend` 和 `Expire` | 目前由 Hitchlet 的实际租约裁决。Foundation 根契约的 `expiresAt` 为 `null`。到期后的契约收回走现有 `Recall` 对账。 |
| 子契约与转授 | Foundation 的 `Offer` 可以签发子契约 | 当前每张普通票为 `parent: null`、`canDelegate: false`。Windows → Ubuntu → Docker 的父子容量关系由资源账本表达。 |
| 提交成果、返工和业务验收 | Foundation 提供 `Submit`、`RequestChanges` 与履约结果的 `Settle` | 当前资源租用流程没有接入这些命令。消费者任务的成果验收属于它自己的业务。 |

[SQLite 适配器](../../../../packages/sqlite/src/tickets/foundation-ticket-store.ts)实现 Foundation 的 `ITicketStore`，校验普通数据、修订和命令追加。[同写锁提交](../../../../packages/sqlite/src/foundation-ticket-commit.ts)核对 revision 和数据库时间，写入契约回执及配套资源事务。历史尚无契约账本的票目前仍可走已经存在的物理事务回退。归类时保留这个现状。

## 2. Hitchlet Ticket 自己负责的语义

| 职责 | 包内负责的决定 |
| --- | --- |
| 申请归属与访问范围 | 谁可以申请、查看、接用、续租、取消、归还或管理收回。消费者读取自己的票。管理读取和操作经过授权范围校验。停用准入后，现有票保留原白名单允许的生命周期和重放，新申请仍受准入拦截。 |
| 预检和冻结申请 | 规范化平台、站点、镜像和资源需求，检查配额、Profile 授权、执行能力。预检返回限制与匹配事实，实际预留时重新检查。受理后保存不可变镜像版本、网络和存储修订、额度、访问方式、租期策略及原输入。 |
| 排队与容量承诺 | 确定选哪个已授权节点、为什么排队，以及何时结束等待。正式预留在同一原子事务内确认容量和配额，绑定分配、初始租约及准备操作。容量池、节点和 Host 策略由各自模块提供事实。 |
| 履行与 Ready | 将票的履行意图交给共享执行，关联原分配和 Provider 回执。核实资源归属和就绪条件后才推进到 `ready`，输出可供后续验收的就绪清单。 |
| 首次接用 | 已就绪且尚未接用的有效租约可以首次接用。SDK 的 `claim` 走现有 `/renew`，由 `is_initial_claim` 区分。首次接用截止和实际租期截止在最终写锁内重验。 |
| 普通续租 | 保存原提案、决策截止、候选版本与候选到期。只有 `confirmed` 才推进租约版本和实际期限，待裁决时沿用最后已确认的期限。执行时使用当前代次、租约版本、Profile 授权与总租期上限。 |
| 取消、归还和撤销 | 消费者取消、已承诺可回收的主动归还、管理员撤销、授权版本撤销、资源丢失及各类超时都归入同一终止语义。保留首次终止原因。终止后撤掉使用权，沿原分配安排清理。 |
| 清理和解占 | 持久记录清理意图、任务与取证。已预留的票即使从未就绪或接用，也要查实原资源。创建或清理结果未知、归属不清或证据不足时保留占用。资源消失后才提交额度释放、租约撤销及票据收口。 |
| 到期和恢复 | 处理排队、准备、首次接用、租约和续租提案的时间边界。短事务内裁决期限，使用原操作和原幂等键恢复，不受 Provider 调用、镜像缓存或清理阻塞拖延。 |
| 原请求和回执 | 保留申请、续租、取消、归还和能力操作的原请求身份。识别同键不同输入与已确认回执。未确认结果按原请求对账，已确认结果可重读。恢复继续检查所有者、版本和代次。 |
| 票据的环境能力 | 同一个生效且已接用的租约支撑访问材料、控制台、一次性控制台凭据和 VS Code。Ticket 给出受授权的原租约和分配身份，各能力负责密钥、会话或挂载的具体实现及回执。 |
| 查询、事件与证据 | 输出租客和授权管理者的列表、详情与时间线。保留环境与票的精确关联和历史链接。区分已就绪清单、已就绪后回收证明和从未就绪的回收证明。按票读取持久事件，通用事件流负责投递。 |
| 历史保留 | 决定何时可以清理 Ticket 历史。仍占资源、未结算契约、未确认操作和引用中的证据继续保留。统一维护任务负责调度清理。 |

### 同一张票上的独立状态

- **Foundation 契约**记录签发、接收、开始履行、收回和结算。当前资源流程主要使用 `Offered`、`Active`、`Recalling`、`Settled`。
- **现行 Hitchlet HTTP 阶段**为 `queued`、`reserved`、`provisioning`、`ready`、`releasing`、`released`。首次终止原因独立保留。
- **租约与续租提案**各有自己的状态。租约是 `pending/active/revoking/revoked`，是否首次接用另查 `claimedAt`。续租提案是 `pending/confirmed/rejected/cancelled`。
- **分配、操作、清理与容量**分别记录原生环境的期望和观测、操作是否查实、清理进展、额度是否仍占用。容量的 `reserved`、`committed`、`quarantined` 都占额度，`released` 才结束占用。

[公共阶段与终止原因](../../../../packages/contracts/src/common.ts) · [SQLite 初始记录](../../../../packages/sqlite/src/migrations/001-initial.sql)

## 3. 现有代码归属清单

| 实现位置 | 职责 |
| --- | --- |
| [申请规则](../../../../packages/tickets/src/policy/admission.ts)、[阶段和期限](../../../../packages/tickets/src/policy/lifecycle.ts) | Ticket 的申请规范、阶段、终止和期限规则。通用容量计算由 [资源域](../capacity/claims/capacity.ts) 提供。 |
| [`TicketService`](./lifecycle/tickets.ts) | 预检、申请、调度匹配、预留、冻结执行绑定、取消和撤销。Simulator 启动装配通过原服务刷新测试观测。 |
| [`TicketCommandService`](../../../../packages/tickets/src/lifecycle/commands.ts)、[`LeaseService`](../../../../packages/leases/src/renewals.ts) | 既有票写命令和幂等、首次接用、续租与原提案对账。 |
| [期限裁决](../../../../packages/tickets/src/lifecycle/ticket-deadlines.ts)、[到期与终止写入](../../../../packages/sqlite/src/tickets/deadline-store.ts) | 读取到期票，裁决终止原因并写入原清理意图。共享执行器通过同一入口提交资源丢失的终止证据。 |
| [Foundation 桥接](../../../../packages/sqlite/src/tickets/hitchlet-ticket-ledger.ts)、[账本适配器](../../../../packages/sqlite/src/tickets/foundation-ticket-store.ts)、[账本提交](../../../../packages/sqlite/src/foundation-ticket-commit.ts)、[租约提交窗口](../../../../packages/sqlite/src/tickets/foundation-lease-window.ts) | Hitchlet 对 Foundation 工具的接线，包括当事人、证据规则、命令与 SQLite 写入。 |
| [`SQLiteTicketStore`](../../../../packages/sqlite/src/tickets/reservation-store.ts)、[续租存储](../../../../packages/sqlite/src/tickets/renewal-store.ts)、[终止上下文](../../../../packages/tickets/src/lifecycle/termination-store.ts) | Ticket 和租约的持久化入口，预留与续租所需的短事务。终止事务在 [SQLite 适配包](../../../../packages/sqlite/src/tickets/termination-store.ts)。 |
| [`TicketQueries`](../../../../packages/tickets/src/lifecycle/ticket-queries.ts)、[票据读取存储](../../../../packages/sqlite/src/tickets/read-store.ts) | 读取 Ticket 列表、详情、冻结授权和关联环境引用。环境与镜像用各自的查询服务，按票事件复用 [资源事件读取](../../../../packages/audit/src/resource-events.ts)。管理查票经过原授权链。 |
| [就绪清单](../../../../packages/tickets/src/fulfillment/ticket-ready-inventory.ts)、[容器组清单](../../../../packages/tickets/src/fulfillment/group-inventory.ts)、[回收证明](../../../../packages/tickets/src/fulfillment/ticket-cleanup-proof.ts)、[未就绪回收证明](../../../../packages/tickets/src/fulfillment/pre-ready-cleanup-proof.ts) | Ticket 校验并呈现已查实的证据。查询走[共享接口](../../../../packages/contracts/src/ticket-proof.ts)和 [SQLite 适配器](../../../../packages/sqlite/src/tickets/proof-store.ts)。未就绪分支核对原分配和创建记录，当前覆盖 Portainer 证据。 |
| [共享执行器](../execution/operations/operation-worker.ts)、[操作存储](../../../../packages/sqlite/src/execution/operation-store.ts)、[后台循环](../entrypoints/background/controller-lanes.ts) | 按持久操作认领、检查、重试及清理，服务租客分配、镜像验证和平台环境。执行器通过 Ticket 入口写回对应契约事实，沿用原子清理事务。 |
| [访问材料](../access/issuance/access.ts)、[控制台](../access/console/console.ts)、[一次性凭据](../access/console/console-credentials.ts)、[VS Code](../tooling/activations/foundation-vscode-tools.ts) | 由各能力服务处理，并读取当前租约和分配事实以验证授权。 |
| [管理用例](../workflows/manage-platform/management.ts)、[管理路由](../entrypoints/management-http/management-routes.ts) | 管理侧的授权预检、列表、详情、撤销、时间线和按票诊断复用 Ticket。管理总览、节点、镜像和通用操作入口保留原主管模块。 |
| [Profile 撤销](../workflows/manage-platform/storage/profile-revocation-store.ts)、[历史留存](../maintenance/storage/history-retention.ts) | Profile 撤销通过 Ticket 入口组合终止写入，与 Profile 更新同事务提交。历史留存由共享维护服务调度。 |
| [Ticket 路由注册](./http/ticket-routes.ts)、[就绪清单路由](./http/ready-inventory-route.ts)、[回收证明路由](./http/cleanup-proof-route.ts) | 注册消费者动作、按票事件、证明和旧票对账入口。共用后端认证和 HTTP 错误协议。 |

### 原有 Ticket HTTP 与 SDK 对照

下面按现有 HTTP 和 SDK 列出动作。表中的 `T` 表示 `/v1/tickets/:ticketId`。租客接口核对调用方与票据的归属，管理接口核对角色、授予范围和动作所需权限。

#### 租客命令

| 动作 | 现有 HTTP | 行为 |
| --- | --- | --- |
| 申请 `acquire` | `POST /v1/tickets` | 用幂等键登记申请。`202` 表示已受理，返回票据及查询位置。环境就绪以之后的票据状态为准。 |
| 首次接用 `claim` | `POST T/renew` | SDK 对就绪且尚未接用的票发起首次租约确认。提交分配代次、预期租约版本和可选的期望 TTL。 |
| 续租 `renew` | `POST T/renew` | 与首次接用共享入口，由服务端依据当前租约判断本次动作。`200` 表示已确认，`202` 可到返回的 `Location` 查原提案。裁决期间沿用原到期时间。 |
| 取消 `cancel` | `POST T/cancel` | 终止申请。已经分配资源的票进入清理流程，可继续查同一张票。 |
| 归还 `release` | `POST T/release` | 对当前代次确认资源可回收，撤销使用并安排清理。以 `Released` 和适用的回收证明确认收尾。 |

#### 查询、证据与订阅

| 动作 | 现有 HTTP | 行为 |
| --- | --- | --- |
| 浏览申请目录 | `GET /v1/catalog` | 共享目录入口，查看有权使用的镜像、节点和申请条件。 |
| 预检申请 | `POST /v1/catalog/preview` | 查询当前能否受理及阻碍。容量在后续调度裁决时预留。 |
| 查我的票 `list` / `get` | `GET /v1/tickets`、`GET T` | 分页查看本人票据，读取一张票的阶段、租约、分配代次、关联环境与清理状态。详情支持 ETag。 |
| 查续租结果 | `GET T/renewals/:renewalId` | 读取原提案的裁决状态和对应租约。 |
| 查就绪清单 `readyInventory` | `GET T/ready-inventory` | 核对该租约和代次对应的就绪资源证据。 |
| 查回收证明 `cleanupProof` | `GET T/cleanup-proof` | 核对原分配已有的回收证据。 |
| 查按票事件、订阅事件流 | `GET T/events`、`GET /v1/events`、`GET /v1/events/stream` | 按票读持久事件历史。共享事件入口支持按票筛选，实时更新经共享 SSE 按权限和游标读取。 |

SDK 的 `resume` 用同一请求、标识和幂等键接续受支持的原命令。`waitUntilReady`、`waitUntilReleased` 复用票据查询，`watchEvents` 复用事件流。

#### 管理动作

| 动作 | 现有 HTTP | 行为 |
| --- | --- | --- |
| 管理查票 | `GET /v1/admin/tickets`、`GET /v1/admin/tickets/:ticketId`、`GET /v1/admin/tickets/:ticketId/timeline` | 在授予范围内查看列表、详情和时间线。 |
| 撤销 `revoke` | `POST T/revoke` | 授权的管理员或运维提交理由、预期票版本和适用的分配代次，终止使用并按当前阶段安排清理。 |
| 查执行操作、重试原操作 | `GET /v1/admin/operations`、`POST /v1/admin/operations/:operationId/retry` | 通过共享执行入口查看操作。有权调用方可提交预期操作版本和理由，让可重试的原操作重新进入对账。最终结果继续从原操作读回。 |

跨模块的管理命令回执仍可经 `GET /v1/admin/commands` 查询。

#### 随票提供的能力

| 动作 | 现有 HTTP | 行为 |
| --- | --- | --- |
| 获取访问材料 `getAccess` | `POST T/access` | 按有效租约签发短期连接材料。 |
| 使用控制台 `console` | `POST T/console` | 通过有权使用的原生控制台能力执行操作。 |
| 准备、读取控制台凭据 | `POST T/console-credentials`、`GET T/console-credentials` | 凭据按当前代次和租约读取。两种动作均要求 `tickets:write`，凭据经受控响应返回。 |
| 挂载 VS Code `mountVsCode` | `POST T/tools/vscode` | 在支持的运行时上，按当前已接用租约、分配代次和工具包摘要执行挂载，按原操作确认结果。 |

应用的 `src/tickets` 装配 `@hitchlet/tickets` 的具名命令与授权查询，以及 `@hitchlet/leases` 的接用和续租。连接、控制台和工具模块使用同一个租约校验。后端模块用 Foundation 的 `IEventSource.subscribe` 订阅提交后的 Ticket 事实。预留、期限对账、原生结果收口和数据库事务由后台装配调用专用入口。环境服务按 Ticket 提供的环境引用定位拓扑。

[当前 HTTP 装配](../bootstrap/app.ts) · [管理 HTTP](../entrypoints/management-http/management-routes.ts) · [公共 DTO](../../../../packages/contracts/src/consumer.ts) · [SDK 的命令与查询](../../../../packages/sdk/src/tickets.ts)

### 消费者接口只围绕 Ticket

消费者提出要什么环境、准备用多久，然后按同一张票看进度和结果。Hitchlet 负责履行、交付和回收。新版服务默认启用这套契约，SDK 的 `tickets` 提供 `acquire`、`get`、`end`、`list`。

| 消费者意图 | 建议接口 | 消费者得到的结果 |
| --- | --- | --- |
| 提交申请 | `POST /v1/tickets` | 条件明确不符时直接返回拒绝原因。受理后返回 `202`、票号和状态地址。按策略可等待的容量不足进入等待队列。请求重放返回同一张票。 |
| 查进度 | `GET /v1/tickets/{ticketId}` | 等待时可看到排队或准备进度，以及有用的等待原因。可用时读回环境入口和确认的到期时间。失败或关闭时读回结果及原因。 |
| 提前结束 | `PATCH /v1/tickets/{ticketId}`，例如 `{"desiredState":"closed"}` | 同一动作处理排队时撤回和用毕归还。归还表示消费者结束使用并授权回收。Hitchlet 根据实际履行阶段收尾，重复提交沿用原终止结果。 |
| 找回我的票 | `GET /v1/tickets` | 给「我的 Ticket」和丢失本地票号的场景使用。已持有票号的消费者直接查原票。 |

单票用 `pending`、`ready`、`closing`、`closed`、`failed` 表达消费者看得到的结果。`ready` 表示已完成 Hitchlet 的交付和使用授权，可以使用本次承诺的环境。需要回收时，先反映 `closing`，核实释放后再给最终状态。交付失败若伴随清理，在 `closing` 中也能读到失败原因。外部消费者据此决定何时可以回收自己管理的配套资源。

接用、续期和收尾由后端推进。公开 OpenAPI 用消费者 Ticket 的同一组接口处理申请、查票、提前结束和列表。低层租约命令仅用于进程内回归夹具。能力与证据接口继续按原票身份处理访问、交付清单和归还证明。

#### Hitchlet 内部处理

- **交付**由 Hitchlet 检查申请、排队、预留、创建资源、验证交付并提交 Foundation 回执。申请本身约定符合承诺的交付可自动启用，Hitchlet 据此完成接用，查票保持只读。内部的“资源已准备”可以先于对消费者的 `ready`。
- **租期**在申请中用 `requestedSeconds` 约定基础租期。显式提供 `maximumLifetimeSeconds` 时，Hitchlet 在核准总期限内自动续期。仅申请基础租期时，使用在该期限结束。消费者读取已确认的截止时间，需要提前退出时结束原票。
- **收尾**由 Hitchlet 裁决取消、归还、到期或管理员撤销，处理执行重试、清理取证和容量释放。租客通过原票看结果。完整证据、操作记录和拓扑供管理员和内部对账使用。
- **通知**沿用 Foundation 提交后广播，视图也可复用已有事件流做刷新提示。申请、推进和恢复以原票的持久状态为准。

#### 消费者确实需要的交接

TurboCli 现行云线在启动自己的 worker 前会核对实际交付的网关与卷，并在 Hitchlet 回收查实后清理自己负责的配套资源。单票应提供这类交接确实依赖的环境身份、交付结果和回收结果，确有需要时提供相关证据引用。访问凭据、控制台与按需挂载 VS Code 各由对应能力提供，Ticket 提供已授权的环境入口。预检是申请界面的辅助能力，提交直接完成当场能做的裁决。

[现行接用与续租裁决](./lifecycle/leases.ts) · [终止上下文](../../../../packages/tickets/src/lifecycle/termination-store.ts) · [执行与清理记录](../../../../packages/sqlite/src/execution/operation-store.ts)

## 4. 包结构

[`@hitchlet/tickets`](../../../../packages/tickets/src/index.ts) 是业务入口。其 `admission/` 管申请、截止和预留意图，`contract/` 管单票契约，`lifecycle/` 管查询、命令、到期与收回，`fulfillment/` 校验交付和回收证据。环境健康的原始观察由读取端口提供，消费侧状态由 Ticket 解释。

[`@hitchlet/leases`](../../../../packages/leases/src/index.ts) 处理首用、续租和自动对账。[`@hitchlet/environment-lifecycle`](../../../../packages/environment-lifecycle/src/index.ts) 处理物理交付与清理。执行侧通过 Contract 将已核实的资源丢失报告给 [Ticket 归还入口](../../../../packages/tickets/src/lifecycle/ticket-returns.ts)。候选镜像的访问配方由已装配的 Provider 能力接口判定。

Backend 的 [Ticket 入口](./index.ts) 装配服务、订阅和 HTTP 路由，按已认证身份调用业务接口。[SQLite 适配器](../../../../packages/sqlite/src/tickets/index.ts) 解码事实、持有写锁，并在同一事务提交 Foundation 账本、业务写入及回执。共享表继续服务租客分配、镜像验证与平台自持环境。

## 5. Ticket 提交后广播，业务监听器接续

Ticket 模块按自己的规则裁决命令。同一个短事务保存 Ticket 或租约状态、原操作意图与现有 `events` 记录。提交后用模块级 Foundation `EventDispatcher` 广播类型化事实，外部通过 `IEventSource.subscribe` 订阅，事件名用枚举。调度、准备环境、清理、租约推进和视图各有自己的监听者。

Foundation 已有 `TicketManager.subscribe(TicketEvent.Committed, ...)`，收到的是当前管理器刚提交的契约回执。原命令重放、其他管理器写入和进程重启都不会补发这条本地通知。Hitchlet 的 Ready、普通续租和原生清理有自己的持久事实。因此契约回执可以作为提交信号，业务广播从已提交的 Hitchlet 事实产生。

| 广播的已确认事实 | 监听方及处理 |
| --- | --- |
| `ticket.queued` | 调度监听器唤醒队列。按现有授权、额度、能力和节点事实裁决预留。 |
| `ticket.reserved` | 执行监听器唤醒已经带原 ID 入账的 `allocation.provision`，由 Provider 准备环境。 |
| `ticket.ready` | 视图和通知监听器展示可接用。真正接用以首次租约确认和契约 `Accept` 为准。 |
| `lease.renewal_pending` 与 `lease.renewed` | 租约监听器推进原提案，视图监听器读取确认后的版本和到期时间。待裁决时按原期限执行。 |
| `ticket.terminated` | 清理监听器唤醒原 `allocation.cleanup`。终止事务已经封住后续访问并安排清理。 |
| `ticket.released` | 视图和审计监听器读取最终状态。已分配的票此时已有资源清理证据、额度释放和原票关联。 |

监听器同步标记现有任务通道需要推进。Provider 调用在通道中执行，继续按原操作 ID、分配代次和控制版本认领及读回。重复广播只重复唤醒。漏通知、监听器抛错或重启时，由现有操作扫描和期限对账接续。沿用已有 SQLite `events` 和 `operations`，事件载荷只含已确认事实和引用。浏览器仍通过带授权游标的 SSE 和快照刷新。

容量预留、撤销访问和期限裁决保留原事务。比如 Profile 撤权需要一起禁止访问、登记终止和清理意图，清理监听器接续的是提交后的执行。清理、镜像缓存和慢 Provider 调用继续走各自通道，租约裁决可以独立推进。

按票申请 VS Code 挂载也可沿用这条路径。先核对当前租约并持久保存原挂载意图，再由工具监听器处理和写回原回执。现有 HTTP 成功响应仍以原挂载已查实为条件。交互式控制台、短期访问材料和一次性凭据保持请求方与对应能力模块之间的返回路径。广播只携带状态或操作引用，凭据与画面继续经受授权的专用请求返回。

[现有预留和事件写入](../../../../packages/sqlite/src/tickets/reservation-store.ts) · [续租提案与事件](../../../../packages/sqlite/src/tickets/renewal-store.ts) · [执行、清理和事件记录](../../../../packages/sqlite/src/execution/operation-store.ts) · [独立任务通道](../entrypoints/background/controller-lanes.ts)

## 6. 环境节点与承载森林

环境域用同一节点模型表示实体机、虚拟机和 Docker 环境。**树的父子边表示直接承载关系。** Foundation `Tree<EnvironmentNodeId, EnvironmentNode>` 提供多根森林、唯一节点、单父节点和子树遍历。环境模块从现有 SQLite 事实构建可查阅的森林。

| 节点类型 | 身份及父节点 |
| --- | --- |
| 实体机 | 使用登记的 Machine ID，作为物理根。例如 Windows、Mac 和 Linux。 |
| 虚拟机 | 使用原 VM 分配 ID。Hyper-V 与 Tart 来宾的父节点是实际承载它的实体机。以后接入公有云时，供应商未暴露物理宿主的云 VM 可以作为可见根。 |
| Docker 环境 | 使用原容器环境分配 ID。直接挂在实际运行 Docker 的实体机或 VM 下。一个分配若交付一组容器，环境节点定位该分配，成员从资源清单读取。 |

例如当前的 Hyper-V 组合可以表达为：

```text
Windows 实体机
└── Ubuntu 虚拟机
    ├── Docker 环境 A（Ticket A）
    └── Docker 环境 B（Ticket B）
```

当前 `dependencyTree` 把 `machine`、`pool`、`node` 和 `allocation` 画在同一张图。其中 `nodes` 表的 Node 是调度与执行入口，池是额度账本对象。新承载树从它们读取关系，把执行端点和额度作为环境节点的关联信息。VM 的父级来自原分配的 Machine。Docker 环境通过选定资源池的 `parentAllocationId` 找到承载 VM。原生 Docker 环境通过根池定位到承载实体机。

| 关系 | 权威来源 |
| --- | --- |
| 实际承载 | 环境树提供当前节点的父级、子树和祖先路径。节点关联原机器或原分配身份，控制操作继续核对代次与版本。 |
| 容量来源 | 根池、子池和各级实际占用继续决定能否分配。VM 的宿主预留与容器对子池的占用分别记账。 |
| Ticket 与转授 | Ticket 引用它获授权使用的环境。将来接入的子契约由 Foundation 表达。目前普通根契约禁止转授。 |
| Runtime、共享工具、网络与存储 | 作为节点关联信息，允许多个环境引用同一对象。 |

树是读模型。构建时检查唯一 ID、父级存在和循环依赖。缺失父级要呈现为待查实的拓扑关系。Foundation 删除节点的行为会提升子节点，真实的父环境回收仍须按既有排空和子分配释放流程。已归还环境的深链继续引用原分配和原承载关系。

[当前拓扑投影](../inventory/storage/machine-node-store.ts) · [平台 Ubuntu 与 Docker 子池](../workflows/manage-infrastructure/hyperv-ubuntu.ts) · [排空时禁止新增容量占用](../../../../packages/sqlite/src/migrations/011-hyperv-ubuntu-bases.sql)

## 7. 迁移时核对的行为

- 申请受理和首次接用过程中，契约、物理记录与回执仍按现有事务边界提交。抢占末份容量、原请求重放和期限竞态保留现有结果。
- 分别覆盖纯排队撤回、已经预留但从未 Ready 的回收、已接用归还、授权撤销、清理结果未知和重启对账。已释放后的原环境深链继续定位原分配。
- 保留同票、同租约代次的访问和工具绑定。验证管理员与租客读范围，以及普通续租和首次接用的不同裁决。
- 租客收口与平台、镜像验证的公共执行继续组合。在分开的截止处理、清理和缓存任务中，慢 Provider 不能拖延租约裁决。

[Foundation 租约集成](../../test/foundation-lease.integration.test.ts) · [Provider 与公开证明集成](../../test/ticket-proof-provider-integration.test.ts) · [租约后台任务](../../test/lease-background.test.ts) · [平台父子容量](../../test/hyperv-ubuntu-infrastructure.test.ts)

落地时先归集 Ticket 专属代码并接已有任务通道，再用真实分配和父池构建环境森林。验收覆盖监听异常、重复或漏通知后的原任务恢复，以及 Windows → Ubuntu → Docker 的父链、父子容量和历史深链。续租接 `Extend`、契约到期接 `Expire` 及父子契约转授可分别裁决。
