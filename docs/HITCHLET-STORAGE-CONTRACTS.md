# Hitchlet 多盘存储施工契约

施工基线为 `b80c012510aeab76d07274a51a659a3aca279ace`。本页定义包之间的接缝，字段以 `packages/contracts/src` 的 schema 为准。以磁盘闭环作为首个联合验收，其余能力按各自的现场证据开放。

## 消费者入口

| 入口                                                                            | 请求与结果                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client.catalog()` · `GET /v1/catalog`                                          | 授权的已发布系统模板、`workspaceTemplates` 和现有授权选项。用户保存的版本通过 `storage` 读取。                                                                                                                                                                                                                                                           |
| `client.preview(request)` · `POST /v1/catalog/preview`                          | 同 `AcquireRequest`。返回 `executionPlan`、原因和有证据时的 `estimatedReadyInSeconds`。只读，不预留容量或创建 Workspace。                                                                                                                                                                                                                                |
| `client.tickets.acquire(request)`                                               | `checkout?: CheckoutSelection` 缺省为新建。`new` 从现有 `environment` 或精确 `image` 引导，接收 `workspaces?: [{name, templateVersionId?}]`。`checkout` 只精确解析 `checkoutId`。`compose` 接收 `systemVersionId` 和 `workspaces: [{slotId, versionId}]`。后两种可省略 `environment`，由保存的系统版本解析基础镜像。显式镜像或 OS 条件必须与该版本相容。 |
| `client.tickets.end(ticketId, options)`                                         | `retention?: RetentionIntent` 可覆盖申请时的默认策略。缺省策略丢弃。本次决定支持 `{mode: 'discard'}`、`{mode: 'versions', system, workspaceSlotIds}`、`{mode: 'checkout'}`。`retainExecution?: boolean` 单独请求，要求有效保留策略为完整 Checkout。仍以原 key 和请求体重试。                                                                             |
| `client.tickets.get(ticketId)` 和既有写入的 Ticket 响应                         | 存储盘组投影 `checkoutDisks`，执行结果 `executionRestore`，操作引用 `saveOperationId`，以及 Storage 提交后的 `saveReceipt`。票关闭和归档成功分别有自己的证据。                                                                                                                                                                                           |
| `client.storage.versions` · `GET /v1/storage/versions[/:versionId]`             | `list(query?)` 和 `get(versionId)`。`StorageVersionView` 区分 `system` 与 `workspace`，含精确 `versionId` 与 `parentVersionIds`。Workspace 版本携带 `slotId` 和 `name`。                                                                                                                                                                                 |
| `client.storage.checkouts` · `GET /v1/storage/checkouts[/:checkoutId]`          | `list(query?)` 和 `get(checkoutId)`。`CheckoutView` 给出 `checkoutId`、`stopPointId`、`systemVersionId`、全部 `{slotId, name, versionId}` 和 `savedAt`。                                                                                                                                                                                                 |
| `client.storage.operations.get(id)` · `GET /v1/storage/operations/:operationId` | 读取原保存或后台操作。保存以 `completed` 和相同 `operationId` 的 `saveReceipt` 同时出现为完成条件。`partial` 和 `unknown` 保留原操作和现场证据，恢复后可续做。                                                                                                                                                                                           |
| `client.storage.usage()` · `GET /v1/storage/usage`                              | 当前授权主体的 `retainedBytes`、`reservedBytes`、`limitBytes`。                                                                                                                                                                                                                                                                                          |

系统版本包含用户目录。`slotId` 由 Storage 分配并贯穿版本分叉和来宾逻辑挂载，名称只用于识别。组合时 `versionId` 必须属于该 `slotId`，结果槽位不能重复。续开以原 Checkout 的盘组为准，新生写入落到分支副本。保存的系统版本固定 `imageVersionId`。`retention` 与 `restoreExecution` 都进入接受请求和原幂等请求。现有 `storage` profile 挂载仍是借用资源授权，独立于 Checkout。

`restoreExecution` 仅用于申请并缺省 `off`。`require` 要求精确 `checkoutId`，不可安全恢复时拒绝或明确失败，通过 `execution_restore_unavailable` 和 `executionReason` 持久化拒绝。`prefer` 可冷启，冷启候选同样满足最终 GPU、网络和完整盘组要求，并带 `fallbackReason`。`executionPlan` 表示预览，`executionRestore` 表示实际结果。

现有单盘 `request.workspace`、`end.workspace`、`acceptedRequest.workspace`、`catalog.workspaces` 在统一合流切换为上述字段。已有内部工作盘适配类型从 `@hitchlet/contracts/internal` 引用。GUI 和 SDK 共用 schema。读取保存资源按当前 owner 授权，路径、凭据、原生标识和归档位置留在内部。

## 保存成果的读取与保留操作

`StorageResourceRef` 为 `{kind:"version",versionId}` 或 `{kind:"checkout",checkoutId}`。下表的 `{resource}` 分别对应 `/v1/storage/versions/:versionId` 和 `/v1/storage/checkouts/:checkoutId`。现有详情接口继续提供版本和盘组元数据。

| SDK                                                                      | HTTP                                                   | 返回                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage.read(request: StorageReadRequest)`                              | `GET {resource}/files?kind=directory\|file`            | 目录返回 `200 StorageDirectoryRead`，含 `items` 和 `nextCursor`。文件返回 `200` 字节流或支持范围时的 `206`。                                                                                     |
| `storage.export(resource, options?: StorageExportOptions)`               | `GET {resource}/export`                                | 完整资源的 `application/x-tar` 字节流，支持范围时返回 `206`。                                                                                                                                    |
| `storage.derive(resource, options?: StorageWriteOptions)`                | `POST {resource}/derive`                               | `201 StorageReferenceView`。创建一条独立保留引用，继续指向同一个不可变版本或 Checkout。实际 Ticket 开盘时才产生独立可写分支。                                                                    |
| `storage.archive(resource, options?: StorageWriteOptions)`               | `POST {resource}/archive`                              | `202 StorageOperationView`，完成的原操作重放可返回 `200`。`kind` 为 `archive`，接收方验证闭包后才完成。                                                                                          |
| `storage.operations.retry(operationId, options?: StorageWriteOptions)`   | `POST /v1/storage/operations/:operationId/retry`       | `202` 或 `200 StorageOperationView`，继续同一个 `id`。`partial` 和 `unknown` 从原证据对账，已进行或完成的操作返回原状态。已进入 `failed` 的操作必须先完成对账，当前直接重试返回 `409 conflict`。 |
| `storage.operations.saveReceipt(operationId)`                            | `GET /v1/storage/operations/:operationId/save-receipt` | `200 SaveReceipt` 或 `200 null`。后者表示已授权的保存操作尚无提交回执。其他类型或不可见操作返回 `404`。                                                                                          |
| `storage.references.list(query?: StorageReferenceListQuery)`             | `GET /v1/storage/references`                           | `200 CursorPage<StorageReferenceView>`。支持 `cursor`、`limit` 及单个 `versionId` 或 `checkoutId` 过滤。保存与派生的保留引用均可查询。                                                           |
| `storage.references.release(referenceId, options?: StorageWriteOptions)` | `DELETE /v1/storage/references/:referenceId`           | `202 StorageOperationView` 或完成时的 `200`。`kind` 为 `release`，结算该条 owner 引用并保护现有强引用、在用盘和仍需保留的最后可恢复副本。                                                        |

`StorageReadRequest` 接受 `resource`、`kind`、`path` 和可选 `slot`。目录可省略 `path` 读取根，并支持 `cursor`、`limit`。文件必填 `path`，可带 `range`。`path` 为保存盘中的规范相对路径。Checkout 读取必须指定 `slot:{kind:"system"}` 或 `slot:{kind:"workspace",slotId}`，HTTP 通过 `slotKind` 和对应 `slotId` 传入。版本读取以精确 `versionId` 直接定位。只打开可核实属于该盘的普通文件或目录，目录项只给 `kind`、`name` 及普通文件的 `sizeBytes`。

读取需要已验证副本及其父链能提供只读文件视图。Registry-only Native Archive 并不等于已挂载的文件系统，不能据此保证目录或文件读取。导出必须具备已验证的完整资源，并通过 `X-Hitchlet-Storage-Representation` 声明 TAR 的实际语义：

| Representation   | 内容                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `filesystem`     | 逻辑文件归档；Checkout 的逻辑根为 `system/` 与 `workspaces/<slotId>/`。                                                          |
| `native-closure` | 便携原生制品闭包：精确成员、内容摘要、父引用及源类别，面向后续原生恢复；不能直接视作逻辑文件目录，也不宣称每种 VM 可跨宿主恢复。 |

未脱敏的 Hyper-V VHDX 原生差分可能包含宿主路径，只用于系统内部恢复，不提供消费者 `native-closure` 下载；已有本地只读文件系统导出不受影响。Registry-only VHDX 恢复后可通过已支持的文件系统读取；安全便携磁盘导出尚未提供。
| `raw-disks` | 页式磁盘归档可导出的便携原始磁盘集合；不是文件系统级目录树。 |

运行内存快照、借用挂载和内部管理材料留在原权威域；不返回 Registry 物理地址或凭据。能力未验证时返回 `422 storage_content_unsupported`，而非授权错误；已支持但当前缺可读完整副本时返回可重试的 `503 storage_unavailable`。

SDK 通过 `ReadableStream<Uint8Array>` 交付文件或归档，消费端必须支持流式保存和取消，不应全量缓冲巨型内容。`StorageStreamMetadata` 来自 `Content-Type`、`Content-Disposition`、`Accept-Ranges`、`Content-Length`、`Content-Range`，字段为 `contentType`、`fileName`、`representation?`、`acceptRanges`、`contentLength?`、`contentRange?`。当 `contentType=application/x-tar`（HTTP 200 或 206）时，`X-Hitchlet-Storage-Representation` 与 SDK 的 `representation: StorageExportRepresentation` 必填；普通 `application/octet-stream` 文件响应不得带此字段或 header。客户端须拒绝不符合约定的流并取消读取。只有可随机读取、长度已知且重试字节一致的表示启用范围。文件读和导出都接受一个 `Range: bytes=start-end`、`bytes=start-` 或 `bytes=-suffixLength`。`206` 必须返回确切 `Content-Range` 和片段长度。范围不可用或越界分别返回 `416 storage_range_unsupported` 或 `416 storage_range_not_satisfiable`，已知总长度时带 `Content-Range: bytes */total`。不合语法或多个范围返回 `400 invalid_request`。

各读取复用 `tickets:read` 与现有授权主体，写入复用 `tickets:write`、非 viewer 和现有浏览器 CSRF。资源、引用和操作均按已鉴权 owner 过滤，沿用现有停用消费者、凭据撤销和会话规则。写入使用 `Idempotency-Key`，同 key 同动作及目标返回同一引用或操作 ID。`retry` 在原操作进行恢复，`release` 以原 `referenceId` 找回已记录的释放决定。`StorageReferenceView` 字段为 `referenceId`、`resource`、`createdAt`。

### 当前交付边界

- `templateVersionId` 是预留请求契约；当前未安装并验收 Workspace 模板的原生分发时，准入明确返回 `environment_system_unavailable`，不会偷偷把它降级为空白盘。
- `retainExecution: true` 仅可随完整 Checkout 请求，不是已交付的通用内存/执行态快照能力。未获验证的运行态不能标记为已保留；保存回执以 `execution.state` 区分实际保留、未请求和不可用（含原因）。`restoreExecution: require` 不允许伪造恢复或悄悄冷启；其他 fallback 按既有显式策略记录。磁盘闭环不等于执行态恢复，更不等于跨 Hyper-V / Tart / Docker 恢复已经验收。
- 公共 HTTP 路由与状态/响应结构由 `/v1/openapi.json` 说明。资源是 owner 隔离的：外来或不可见 ID 统一 404；未经鉴权 401、作用域或写角色/CSRF 拒绝 403。归档、释放、恢复操作的 202 仅表示已接收或待对账，不能视为完成或实际数据可读。

## 分线接缝与写集

| 分线                       | 输入和输出                                                                                                                                                                                                                                | 写集与交接                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 共享契约                   | 公共 `CheckoutSelection`、`RetentionIntent`、`SaveReceipt`、`StorageClient`。内部 Runtime、Network、Registry 握手类型。                                                                                                                   | 本线独占 `packages/contracts/src` 与本页。其他施工线通过字段申请更新共享类型。                                                                    |
| Ticket、Lease 与调度       | 以原申请 key、接受意图、Storage 的精确盘组和 `FrozenNetworkIntent` 匹配注册能力。返回原 Ticket 和 `saveOperationId`，读取 Storage 投影 `saveReceipt`。                                                                                    | Ticket 准入、归还及计算账本领域。已接收的盘/网络授权和租约世代进入原分配事务。`"image" in request` 判别精确分支，保存续开允许没有 `environment`。 |
| Storage 磁盘               | 接收 `CheckoutSelection` 和 owner，解析为 `CheckoutDiskSet`。归还接收有效 `RetentionIntent`、原 `CheckoutOperationFence`、`StoppedCheckoutProof`，验证后提交 `SaveReceipt`。                                                              | Storage 域与其专属持久化文件。拥有不可变 Version DAG、Checkout、逐槽 Receipt、保留 Reference、Replica 和 Operation，及保存容量。                  |
| Runtime、Provider 与执行态 | 输入同一 `CheckoutDiskSet`、`FrozenNetworkIntent`、计算/GPU 要求及操作 fence。输出匹配的 `ProviderRegistration` / `VerifiedProviderCapability`、逐槽 `CapturedDiskReceipt`、可选 `NativeCheckpointRef`、清理 `ResourceDispositionProof`。 | 执行引擎与负责的 Provider/Agent 文件。注册接原有执行策略装配。磁盘分线提供盘组捕获，执行态分线负责原生引用、写入隔离和恢复 fence。                |
| Network                    | 输入授权的 `FrozenNetworkIntent`、选定注册及原租约。输出项目接入和网络归还证据。具体 NIC、交换及来宾接入计划由选定适配器生成。                                                                                                            | Network 域与接入适配，复用 NetBird 业务网络和 Relay 管理。先按下节登记 `f8275ff` 的接缝。                                                         |
| Registry 归档与分发        | 输入不可变 `RegistryObjectRef`、源/目标与原操作引用，返回目标接收方验证的 `RegistryClosureProof`。                                                                                                                                        | Registry、Relay 数据桥接、站点缓存各自实现。由 Storage 在确认闭包后登记可用副本、强引用和计量。                                                   |
| HTTP、SDK 与 GUI           | 沿既有 `catalog/preview`、`tickets.acquire/end/get` 和上述 `storage` 读资源，消费 `saveReceipt` 与失败/待定状态。                                                                                                                         | 各自入口或界面文件。消费 `workspaceTemplates` 与 `checkoutDisks`；`cleanupProof` 仍读原 Ticket 的关闭证据。                                       |

共享装配与事务由父方指定的合流负责人独写，包括 SQLite 公共 DDL 注册、事务入口、bootstrap 和相同 HTTP 路由装配点。现有 `packages/tickets/src/fulfillment/pre-ready-cleanup-proof.ts` 的销毁专用投影改引 `DestroyedCleanupReceiptSchema`，已交付的归还使用完整 `CleanupProofReceiptSchema`。合流应用域内改动，再核对共享接缝和统一编译。

## 持久化与发布

1. **申请与预留。** Preview 只读。在原 Ticket 事务中检查 owner、版本与底层引用，固定申请意图和候选组合。预留精确输入引用和算力后再执行副作用。绑定合格的本地完整副本优先，未取到必要副本时保持可重试状态。
2. **归还意图。** 校验选定槽位都属于原盘组，并计算保留配额。原 end key、请求 hash、有效保留决定、Storage 操作引用和租约撤销意图同事务写入。保留原操作 lease/allocation/generation/controlVersion fence。自动事件只能执行已授权且适用的策略。
3. **停写和发布。** Runtime 在统一停写点取得各选定盘的保护凭据。Storage 比对 fence、父版本、精确盘集合、每盘 `stopPointId` 和受保护本地副本。一个 SQLite 事务提交新 Version、父边、强引用、接管的 Replica、计量和最终 Receipt。完整保存同一事务提交 Checkout 及 `checkoutId`。缺盘、未证实保护或停写点不同则记录 `partial` 或 `unknown`，等原操作对账。提交即可以精确 `checkoutId` 本地续开，归档另排。
4. **资源结算。** Runtime、Network、Storage 各自提供绑定原操作和资源的凭证。`ResourceDispositionProof` 区分 `owned/destroyed`、`owned/transferred`、`borrowed/detached`。移交须读到正确接收权威记录，原宿主查无机器不足以证明集群级销毁。现有已交付 `cleanupProof` 通过 `objects[].ownership` 和 `receipts[].presence` 投影这三种情况，分别为 `absent`、`transferred`、`detached`。原租约已撤销且对应资源结算后释放计算 CPU/内存/GPU；临时盘 claim 按 Storage 凭证结算，保留字节继续单独计量。`close` 由查实的释放或移交决定。
5. **执行态。** `NativeCheckpointRef` 绑定精确 Checkout、停写点、能力组合、原生身份权威及兼容范围。按 `identityAuthorityId + nativeIdentityId` 原子独占。先撤销旧票/接入、隔离旧写入，取得 `ExecutionRestoreFenceProof`，然后给新票发新的独立可写分支和接入。保留版本和父链保持只读。仅实际验证过的 `same_instance` 或 `same_host` 组合可使用。注册修订、硬件/网络/磁盘组合、快照兼容性或隔离不符时走 `require` 失败或 `prefer` 合格冷启。
6. **归档。** `artifact`、`delta`、`snapshot` 分别用作制品、差分、快照源，物理部署可共用。以 digest 固定内容，强引用覆盖可恢复闭包。接收位置验证内容、根及祖先/数据层后才发布副本。未知或中断的传输继续保留最后一份查实副本和父链。站点按授权源与 digest 合并并发回源，节点经现有 Registry/Relay 数据路径取得内容。

B 与 D 在归还事务内固定内部 `CapturePlan`。字段为 `fence`、`targets: [{slot,parentVersionId,replicaId}]`、`checkoutId?`、`retainExecution`。`fence.operationId` 为原 `saveOperationId`，每个槽和副本 ID 唯一。完整归还先核全量盘组，再预分配 `checkoutId`，目标集必须含系统盘。`retainExecution` 要求该 `checkoutId`。E/F/G 消费原计划并产生 `StoppedCheckoutProof`。B 使用 `matchesCapturePlan` 对比操作 fence、精确逐槽父版本和副本及可选 native 归属。Runtime 负责观察统一停写点。仅存盘成功也可以提交完整磁盘 Checkout，执行态结果如实进入回执。

## 网络候选与验收顺序

`f8275ff` 已在独立联合验收工作树中映射为精确原 commit；正式基线及部署尚未更新。合流保持前轮实际验证过的普通网络、同项目互通、跨项目隔离、严格项目 DNS 和归还动作。原记录覆盖 Docker 6 票、Tart macOS 5 票及 545 项定向测试。Tart Softnet 强隔离与宿主环境的公网 DNS 问题仍待现场验证。

| `b80c012` 已见接缝                                                                                                                                      | 合流映射                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/resources/src/network.ts` 和 `packages/execution-engine/src/frozen-provision-planner.ts` 将普通 VM NAT 默认及 Hyper-V 转换耦合在冻结/解码处。 | 公共冻结事实采用 `FrozenNetworkIntent`，适配器输出原生计划。把候选的实际策略和验证保留到对应接入实现。                               |
| `packages/ticket-admission/src/admission/matching.ts` 核对来宾项目和执行模式。                                                                          | 准入核对注册适配器同一条已验证组合，拒绝用品牌、VM ID 或不同组合的单项能力合成可用性。                                               |
| 既有 NetBird 项目目录、联通恢复、租约解绑和 Relay。                                                                                                     | 网络线保留业务授权及管理通道，按 exact lease/gen/provider proof 变更原生接入和清理。共享合同由本线处理，事务和接线由合流负责人处理。 |

先跑普通多盘 `新建 → 写系统与两个 Workspace → 完整归还 → 按同一个 checkoutId 续开`。反证用少一盘、混停写点、归还重放、借用盘误删和旧租约仍可写。随后分别验收原生互斥与冷启保底、归档中断与保最后副本、双节点同 digest 合并回源。现场验收保留精确运行时与能力证据；现役环境、实际部署、旧数据迁移和新增厂商 Provider 留在本轮写集之外。

## 设备即接单与渐进启用

设备既有注册或实际运行时/连接修订、存储配置、原生能力组合发生变化时，在现有健康观察完成后触发该 Provider 的真实、一次性 Checkout 资格验证。每台设备在同一时刻仅执行一个资格验证；仍适用的已验证记录（含原生确认不支持的空组合）不会重复做。设备断连、结果不明或修订变化保留未确认状态，在原观察通道恢复后重新对账，不把它误判为永久不支持。

这是额外能力的实际举证，不是普通 Ticket 的启动门。原普通镜像申请、网络与归还按现有规则继续；只有明确申请多盘、保存、冷启或执行态的消费者请求才匹配同一原生已验证组合。安装后消费者不需要提供 Provider 名称、管理通道、文件路径或手动选择能力。正式启用前，分别核真实 Docker、Hyper-V、Tart 的原生验证器与独立归还/回收适配器；仅静态编译、mock、旧普通网络测试不能替代该能力的实跑。

保存后的物理回收归 Storage：原 Ticket 真正释放、旧租约撤销且原计算资源查实归还后，永久记录该保存操作的终态授权。消费者释放最后一条引用或现有维护恢复时，只有不再被引用或依赖的版本进入回收。物理删除凭 Storage 独立、稳定、精确的 owner/原生副本授权；不再依赖已结束租约的命令凭据。未收到准确原生不存在回执不得扣减用量。共享母盘、其他版本及 Registry 仍有强引用的数据不随原 Ticket 退出删除。

## Registry 扩容与多站点

三个逻辑源必须明确区分：`artifact`（基础制品）、`delta`（用户持久化差分）、`snapshot`（可选执行态快照）。它们使用同一 content-addressed Registry 接口和 digest、父链、owner、闭包管理，不在公共制品目录暴露用户的保存差分/快照。逻辑源由内部配置映射到同一 Registry 的独立 repository，或分拆到独立物理实例、不同盘组、站点/近端副本；消费者 API 和 Ticket 形状不随部署变化。不同类别的保留策略、容量和带宽可以各自扩展。

正常写入留在节点的临时可写盘；保留时先原生停止、取得本地可恢复版本和持久回执，归档/跨站复制另线推进。目标按逻辑源与 digest 查实完整闭包和根清单；远端节点只能使用已经验证的本地/近端副本，缺失时由内部存储调度准备。独立源或站点并发复制，重合的内容回源在同一授权域内合并，优先走已授权业务数据链，节点无法访问 Registry 时使用现有 Relay 管理路径承载必要传输。不把 Relay 强制变为所有题票的单一高吞吐数据面；不要求节点拥有公网权限。归档成功、跨站可用和本地续开分别观察，未验证接收位置不得对消费者宣称已就绪。

接收 VM 原生归档前按已验证成员大小预留节点物理存储容量，实际接收回执更新占用。若后续保存的 Hyper-V 子盘仍引用接收父盘，父盘的物理占用从 Ticket 移交给 Storage，Ticket 可以正常归还；只有子盘原生副本的确切不存在回执及父盘实际回收确认后，才释放父盘容量。该物理占用不重复计入消费者的逻辑保留版本。

部署配置由 Controller 的 `HITCHLET_STORAGE_REGISTRY_TARGETS_FILE` 指定，每个逻辑目标拥有稳定 ID、站点列表（可用默认目标）以及三类私有源。归档线使用 `HITCHLET_STORAGE_ARCHIVE_CONCURRENCY`（默认 4，可按实际站点吞吐提高）；它不限制 Ticket 计算并发、不改变消费者契约。

配置目标的保存资源默认在原票确切释放之后自动排入同一 Archive 操作队列，按目标的 `autoArchive.checkout/system/workspace` 可分别关闭；未配置目标或原生归档源未支持时，保留本地保存，不阻断归还或续开。显式归档接口仍用于手动请求及原操作重试。
