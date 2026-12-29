# Hitchlet 内部服务访问与 Docker 镜像交付

第二轮设计评审稿。首期目标是让一台只能与 Hitchlet 单向建立连接的设备，在同一条已认证管理关系上完成原有 Docker 镜像业务。正常路径维持现有操作次数、身份与资源语义。本文中的接口及验收矩阵是设计目标，实测结果另记。

## 1. 版本和事实

MBP 主工作树为 `237c82070858db31ad7d3b8c9b9e206c30fc384d`，也是本次读回的远端 Phase 1 分支头。该提交是下述候选的祖先。MBP 独立工作树 `codex/mbp-device-trust` 为 `b965ba79df1711c7a7a8dd0f0513327c9bdcf81d`，父提交 `9e5fe395462ad87defbb930477a8c5256920896f` 为设备信任候选。本文以 `b965ba7` 为设计基线，在 `codex/mbp-service-relay` 上实现首期。远端 `codex/hitchlet-recursive-domains` 当前为 `b5b3b2f62c0933fc9185fa732428954b6b0f312e`，是 MBP 基线 `9b57492` 的父提交。对比 `b5b3b2f..b965ba7`，Docker Provider、Images、OCI Client、Runtime 工具注册表源码一致，设备链路有实质变化。Studio 交接记录确认 HomeWin 采用 `9e5fe39`。评审范围限于可读源码和已有验收记录，未核实其他机器上未发布的工作树。

| 路径        | 现状及可复用边界                                                                                                                                                                                                                                                                                                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 设备通信    | [控制入口](../apps/backend/src/entrypoints/device-channel/control.ts) 已把首次身份与会话绑定。`DeviceChannels.openStream` 由 Controller 发命令、登记等待项和收回数据流。Go 的 [Client.dial](../apps/device-agent/internal/devicechannel/channel.go) 和 [listener](../apps/device-agent/internal/devicechannel/listener.go) 已处理双向建立。双方目前只有 Controller 先发起业务流这一用法。       |
| Docker 接入 | [DockerSshConnections](../apps/backend/src/bootstrap/providers/runtime/docker-connections.ts) 从冻结修订选择已登记设备、SSH 或已核实来宾。[DeviceDockerChannels](../apps/backend/src/bootstrap/providers/runtime/device-docker-channels.ts) 用 `docker.open` 连接指定 daemon 的 socket 或管道。Daemon 自己发起 Registry 请求，Engine API 已经可达并不代表 Registry 可达。                       |
| 镜像执行    | [DockerEngineProvider](../packages/provider-docker/src/docker-provider.ts) 的 `provisionImage` 先读 distribution、查本地、必要时 pull，再核验。普通容器与[容器组](../packages/provider-docker/src/container-group.ts)均使用冻结引用。恢复、检查与回收也依赖这个引用。                                                                                                                           |
| 缓存        | [ImageCacheWorker](../packages/images/src/cache/image-cache-worker.ts) 负责操作认领、续期、使用判断和逐项回收。[DockerImageCacheProvider](../packages/provider-docker/src/docker-image-cache.ts) 以原仓库完整 RepoDigest、Linux 平台及原生 ID 取证。`image_caches.local_ref` 存内容摘要，不能改成代理地址。                                                                                     |
| 源与工具    | [ArtifactSources](../packages/images/src/source-catalog/artifact-sources.ts) 管理 Registry origin 和凭据引用。[OciRegistrySession](../packages/oci-client/src/index.ts) 已处理仓库级认证、挑战和重定向。[Runtime 工具包](../apps/runtime-agent/src/tool-registry.ts) 自行使用该客户端。[设备工具](../apps/device-agent/internal/devicetools/device_tools.go) 从本地或 HTTP 读入并核实 SHA-256。 |
| 现有制品    | [VM 引擎安装](../apps/backend/src/workflows/manage-platform/vm-engine-setup.ts) 和 Docker Desktop 安装已有 `stageAsset` 与 [Go 缓存](../apps/device-agent/internal/devicechannel/assets.go)，按摘要去重、写临时文件、校验后发布，主动监听设备用本地已暂存制品。                                                                                                                                 |

[MBP 验收](DEVICE-TRUST-MBP-ACCEPTANCE.md)覆盖真实登记、换证、重连及小制品流。下文涉及的新服务请求、Docker 原生拉取、Git 和大层传输均待实施验证。

## 2. 领域边界与 DIW

**业务网络走 NetBird，管理与明确的平台服务走 Relay。** [租约网络](MANAGED-LEASE-NETWORKS.md)由 [ManagedNetworks](../apps/backend/src/workflows/manage-network/managed-networks.ts) 管理，使用 [NetBird 网关](../apps/backend/src/bootstrap/network/netbird.ts)建立 Consumer 与工作负载之间、环境之间的受权业务网络。默认网络沿用原策略。Relay 只服务于管理通道内已经选定的动作，例如镜像拉取、安装与升级、项目预热。平台服务可直达时优先直达。

[现有接线](../apps/backend/src/bootstrap/sqlite/serving.ts)将两者分别装配。Docker 在创建容器之前取得镜像。租约网络由 [OperationWorker](../packages/execution-engine/src/operation-worker.ts) 在租户交付时调用 `attach`，回收时调用 `detach`，以原 Ticket、原生地址和网关回执为依据。要求 Registry 先经该租约网络将造成先后循环。Relay 不依赖 NetBird 网关、网络成员、路由和 ACL，也不创建任何 peer、网段、接口或租户出口。NetBird 继续独立维护业务网络。接入所需的管理访问可以借 Relay，网络挂接失败仍须按原业务恢复。已有设备管理链路使用什么底层网络由部署决定，Relay 不修改它。现行 NetBird 实现范围和实机缺口以原网络文档为准。

按 [仓库规范](../README.md#架构与模块封装规范) 放在现有模块内。下层是 Device 通信的内部能力，上层按具体业务组合。一个 Controller、一个账本、一条既有设备管理关系。消费者看到原有镜像或项目服务。业务域拥有业务许可，通信层拥有会话和流的生命期。

| 责任             | Declaration 声明                                                                                                                                                                                            | Implementation 实现                                                                                                                                               | Wiring 接线                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 通信             | Controller 在 `entrypoints/device-channel` 内部声明有限期服务绑定、双向流及取消。Go 在 `internal/devicechannel` 内部声明按已绑定服务打开流。仅跨语言的帧和验证 schema 进入 `@hitchlet/contracts/internal`。 | `DeviceChannels` 与 Go Client/receiver 管理待配对、活跃、排空及取消，复用握手、已验主体、原有流 ID 和独立数据 WSS。只识别已装配的原操作。                         | `bootstrap/sqlite/application.ts` 使用已有 DeviceChannels。`control.ts` 分发内部帧。Go `agent.go` 组合服务命令与会话退出。  |
| 镜像与源         | `@hitchlet/images` 保持冻结引用、平台匹配、缓存动作和来源语义。源只提供针对已选仓库的只读能力。                                                                                                             | `ArtifactSources` 核实原仓库与既有源的关系，`@hitchlet/oci-client` 管理原站交互。Registry 服务适配器在 backend 处理 Distribution HTTP，只返回这次镜像需要的内容。 | 已选的源与凭据读取器从现有组合注入，服务绑定使用已取得的操作和设备事实。                                                    |
| Docker           | `@hitchlet/provider-docker` 内声明 Docker 专用拉取能力和原生证据，调用方只能请求验证、取得及回收冻结镜像。                                                                                                  | 同一个私有实现服务于交付与预热。Go `internal/docker` 管理 daemon 侧临时入口。Provider 核实原生结果、解释错误并处理恢复。                                          | `docker-runtime.ts` 和 `docker-connections.ts` 为分配及缓存两条路径注入同一实现。首选使用原生镜像记录及现有缓存和操作证据。 |
| 租户业务网络     | 已有 `@hitchlet/resources/managed-network` 与网关端口声明网络和成员关系。                                                                                                                                   | `ManagedNetworks` 持有成员生命周期，由 NetBird 网关和 SQLite 适配器落实原业务效果。                                                                               | 原租约网络组合点独立装配，通过原网关端口或节点管理适配器选择可用传输。                                                      |
| 未来节点网络接入 | 由网络域定义指定节点的接入、同步及撤销动作。                                                                                                                                                                | 网络适配器保持 NetBird 协议、身份、资源和回执。需要时借管理通道承载已选服务。                                                                                     | 节点和网关各自在组合点取得可用的服务访问。Relay 不依赖网络域，网络规则不依赖具体传输。                                      |
| 未来项目服务     | 项目或 Runtime 自己声明具体能力，例如按项目版本取得 Git 预热源。                                                                                                                                            | 项目服务解析目标、授权与协议，Runtime 管理准备任务可用的入口和释放。                                                                                              | 原项目/环境/租约流程向指定 Runtime 装配相应能力。                                                                           |

### 节点网络接入与管理访问

当前源码的 [NetBirdNetworkGateway](../apps/backend/src/bootstrap/network/netbird.ts) 使用配置好的管理 API、已存在的 routing peer 和资源组。Controller 查组和 peer、创建网络及工作负载资源，检查原生结果。当前 [设备服务](../apps/device-agent/internal/agent/agent.go) 和 Runtime 中未发现 NetBird 节点安装、加入、配置下发或经 WSS 转发管理服务的实现。现有 [网络测试](../apps/backend/test/managed-networks.test.ts) 使用 API 替身。

| 动作                 | 归属与可选路径                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网络创建、关联与回收 | 继续由 ManagedNetworks 使用现有网关和原账本管理。Controller 可直达管理 API 时维持现有调用。仅当管理服务位于已登记设备后方且不能直接访问时，才由网关适配器借既有 Controller → 设备数据流访问已选服务。                                                                                                                                                                                                                                           |
| 节点接入和配置下发   | 若需接入新节点，由网络适配器选择该设备、目标网络和所需配置。优先用现有控制命令传递小型动作及回执。需要原生连接时，由指定节点的适配器在管理会话内访问已配置的 NetBird 管理端点。实际发起者与登记方向无关。                                                                                                                                                                                                                                       |
| 节点管理服务         | 管理连接可由设备向 Controller 请求，也可由 Controller 访问设备本地管理服务。借用 Relay 时保留 NetBird 的服务身份与协议。例如 gRPC 需要端到端 HTTP/2、TLS、长连接和双向流，使用原生可验证的连接器或受限字节流，不能套用 Registry 的 HTTP/1.1 请求处理器。管理服务、信令和数据端点即使共用一个地址，也不能把整站流量都交给 Relay。能否在原生端点保留 authority、SNI 和 ALPN 的同时单独装配该连接尚未验，信令与 WireGuard 数据继续使用其原生路径。 |
| 建立后互通           | NetBird 自行维护 peer、路由和访问策略，业务负载通过其原生网络互通。NetBird 自身的数据中继也属于其数据路径。Hitchlet 提供连通性，上层选择业务协议和用途。没有普通业务流量经 Hitchlet Relay 的兜底。                                                                                                                                                                                                                                              |

**依赖与生命周期。** 管理 WSS 必须在目标网络建立前已有可用路径。若只有待建立的网络可达，则存在真实的引导缺口，不能假设 Relay 能凭空连通。网络创建动作结束后释放临时流。需要持续管理同步时，连接归相应管理服务生命周期，不能绑在单次 Ticket 上。撤销成员与关闭网络仍由原网络域裁决。传输退出只报告相应管理连接状态，不能单凭关闭通知认定路由已删除。上述接入扩展仅在出现实际需求后接入，本期不修改 NetBird。

协议依据见 [NetBird 连接机制](https://docs.netbird.io/about-netbird/how-netbird-works) 与 [管理及信令服务](https://docs.netbird.io/selfhosted/maintenance/scaling/high-availability)。

**依赖方向。** GUI → SDK → contracts。Backend 组合 → 业务包与适配器 → 共享契约。业务包不引用 backend、Go、ws、SQLite 或深层实现。声明只依赖所需的业务事实；实现持有状态和错误决策；接线传入依赖并管理启停。已有 `device-session` 继续负责登记与同步，`packages/lease-remote` 继续负责用户远程访问。下层不认识 Ticket、租约、项目、Registry、SSH 或 Git 的规则。无需增加通用代理进程、第二套设备会话、独立信任库、服务发现中心或额外鉴权 RPC。

**最小可见面。** Controller 内只需给已有设备会话关联一次原操作及其服务处理器。设备侧在该操作内向这个处理器开流。操作 ID 和流 ID 都只用于关联，复用现有会话认证和原业务授权。处理器、等待项、socket、超时、取消和拨号方向都留在通信适配器。原 `device-session` 不增加业务裁决。跨语言 schema 只定义需要传输的字段，不导出到公开 contracts 或 SDK。

Provider 只接收通过现有组合注入的镜像动作。Docker 实现内部将 distribution、pull 和本地原生定位用于原有缓存及交付动作。优先复用现有运行时注入对象。如果确实需要跨包声明端口，只在现有 Provider 入口导出必要类型。禁止为一个调用再建 Relay 包、通用服务查找 API 或服务注册表。声明不导入实现。接线只装配身份已明确的设备、原操作和具体处理器，不判断 Registry 策略、缓存或项目权限。

## 3. 逻辑请求与物理连接

**一次准备、逐交换开流。** 仅在业务选定 Relay 后，Registry/Docker 适配器用已有设备命令创建实际 daemon 可达的临时入口。处理器作为原操作的内存关联，持有已经解析的来源和业务取消信号。复用现有请求表、活跃流表和退役处理。无需另建会话、授权状态机、引用计数或每层读取账本。

1. Daemon 发出 HTTP 请求时，设备提议流 ID，将原操作 ID 和流 ID 放在一条内部服务请求中。请求头和正文经独立数据流发送。Controller 用发出消息的已认证控制对象找到该操作的处理器，不接受设备自报身份或目标地址。操作不在该会话上时，只拒绝这一请求。
2. **主动登记**由 Controller 拨数据连接。设备在发服务请求前复用 `receiver.stream` 的等待项，服务请求同时表达已就绪，因此正常路径无需再发送一次 `stream.ready` 或等待第二个确认。**被动登记**由设备拨数据连接。Controller 将同一请求登记到原 `pending` 后确认，设备再拨，以免数据连接先于控制帧到达。错误或取消沿用带原流 ID 的结果，不能关掉其他流。已有 Controller 发命令的请求维持其原路径。
3. 保护现有字节流语义。复用 Go 的 WebSocket 读写、分块与取消和 Controller 的 `ws` 流适配器。HTTP 使用标准解析器和明确的正文边界。当前 Go `Relay` 在本地读结束时关闭双向流，不能直接把它作为通用半关闭实现。首期只需完整的 HTTP 交换、流控及可识别的异常截断。以后实际需要 SSH 半关闭或原生 gRPC 时，扩展流边界即可，当前不增加协议复用器。
4. HTTP 交换结束、退出原操作或进入退役时，使用既有请求、流和取消机制归还。取消传播到本地响应、数据流、上游请求和残余响应体。TLS 热更新不重启控制连接。若原连接仍可用，已建立的流可随现有机制排空。若连接已实际断开，关联流会关闭，原操作检查原生结果后恢复，不重放旧流或伪造续传。相同设备重新连入后，可以从仍有效的原操作重新安装入口，无独立绑定迁移协议。

**保留三条有实际用途的检查。** 当前已验会话与一次性流关联阻止错接及迟到回执。上层已选操作与服务范围阻止访问其他仓库、项目或未授权网络。共享 daemon 网络空间若会暴露私有内容，才用一次原生本地授权限制访问。它只保护本地 HTTP 跳点，不能重复用来认证 WSS。正常路径不加发证、人工确认、全局审批、二次设备挑战、逐请求业务授权或逐层重复哈希。

**并发。** 保持现有消息分块及反压。流建立超时与大层传输分开，长流沿用原操作续期及 I/O 进度。检查 WebSocket 单帧上限分别适配收发端，保持每流有界读写。控制路径不等待业务 HTTP 完成。原生直达无需准备额外入口或运行独立连通性检查。

**运行日志。** 既有轮转日志记录 Registry 操作的原 operationId、设备、Engine、路径、原因、阶段、耗时、累计转发字节和结束结果。设备会话记录实际断开、恢复和替换。监听清理仅依据设备回执标为确认，丢失回执则保留未确认状态。每次操作只汇总，日志不接收凭据、仓库引用或请求正文。

## 4. Docker 拉取与来源

### 4.1 优先直达，失败必须能解释

业务入口仍是管理预热、资格验证和分配交付。缓存命中沿用现有检查；有本地镜像时原有 distribution 核验也可能需要 Relay，不能只改 `images/create`。直接路径先走原生 distribution 与 pull，保留 Engine 身份、冻结摘要、目标平台、执行所有权和操作截止时间的既有检查。已有直达成功时无额外探测。权限由原操作决定，网络方向只影响流的建立。

**私有源的直接路径。** 两处 `images/create` 目前都没有传 `X-Registry-Auth`。配置了源凭据并不表示 daemon 已能使用它。匿名源沿用现有行为。受权私有源优先使用已有的合适原生凭据或该仓库的短期 pull 权限，在原生需要的 distribution 和 pull 请求中直接携带。已核对 [Moby distribution 路由](https://raw.githubusercontent.com/moby/moby/docker-v29.5.2/daemon/server/router/distribution/distribution_routes.go)与拉取路由都读取该认证头。若只有 Controller 持有的长期源凭据，且没有适合交给 daemon 的访问材料，直接选用受管 Registry 服务，让 Controller 负责源认证。这个选择在发出请求前完成，属于凭据归属决策。不能先匿名请求、收到 401 再解释成网络故障。无合法来源权限则原样返回。

- 只有目标 Registry、其受信令牌服务或合法 blob 位置在 daemon 所在网络出现明确的 DNS、无路由、拒连或连接超时，才对本次原操作切换到 Relay。作为前提，Controller 需有同一个来源的可用访问路径。直达和 Relay 使用同一个受权来源，不能用 Controller 的管理员身份替代一个被明确拒绝的凭据。
- 明确的 401/403、错误仓库、404、429、5xx、证书不匹配、内容校验失败、格式不支持、平台不匹配、磁盘写入失败按原业务错误处理。注册源自身故障不能通过换路径掩盖。操作取消、认领丢失、Engine API 断开或回执缺失首先按原操作恢复。
- 现有两个 Docker 调用点把进度错误和 HTTP 状态折叠为通用错误。应在原生响应处保留结构化原因、请求阶段和目标角色，向上仍报告原有错误。通用 500、字符串中的 timeout 或控制层断线均不足以判断源不可达。原生证据不足时只在失败分支通过同一 daemon 的实际网络上下文验证目标连通性，禁止以宿主探测代替。若仍无法区分，保留原错误，禁止盲目改道。
- 拉取已提交后断线时先按原生绑定检查现有结果。只有明确未完成且当前操作仍有权执行时才续接，同一操作只选择一次替代路径。原有调度重试和认领续期负责下一次执行。因不可达而选过 Relay 的 operation 在后续 distribution、inspect、pull 共享同一路径决策。判断不落成节点长期状态。

`ComputeArtifact`、缓存操作和 `image_artifacts` 持有原始 ref 与 digest，当前没有可靠的来源版本字段。不能把任意冻结 ref 变成 Controller 代取 URL。首期限定为已配置或既有受支持的可信来源。由 Images 解析规范仓库名（含端口、Docker Hub 默认命名和明确的源别名），按完整 origin、repository、digest、平台定位允许的来源。遇到相同主机对应不同凭据或源版本时，使用发布时已经确定的关联。缺失关联且无法唯一确定时保留原路径，并在发布/冻结时补足来源事实，禁止猜测凭据。源变更不把在途操作改绑到其他 Registry。缓存源配置本身只能证明配置存在。

### 4.2 Registry 服务的协议边界

首期提供协议等价的只读子集。daemon 使用正常 Engine API，一次实际 pull，对应多次独立 HTTP 交换。Registry 适配器负责协议，Relay 只传递流。

| 请求                                     | 行为                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v2/`                               | 本地提供 Distribution 版本响应。只承接当前已绑定的拉取。若入口处于共享命名空间，必须防止其他本地进程借用本次读取权。优先利用已有进程隔离；否则由 Docker 适配器借原生 `X-Registry-Auth` 自动传递只对该次本地读取有效的凭据。本地授权随原操作释放，只保护本地 HTTP 跳点。不得向 daemon 下发 Controller 上游长期密钥。                          |
| `HEAD/GET /v2/<repo>/manifests/<digest>` | 接受原始冻结 digest 和可验证的子清单。保留 Accept、内容类型、字节、长度、摘要头与实际状态码。多架构索引按原 Engine 平台选择；不能把 index 摘要换成子 manifest 摘要。禁止使用 tag 回退到另一版本。                                                                                                                                            |
| `HEAD/GET /v2/<repo>/blobs/<digest>`     | 限于该清单图中的 config 和 layers。允许并发、重复 HEAD、Range 条件请求。透传 ETag、Content-Range、Accept-Ranges 与 200/206/416。按原站响应处理完整或分段读取，不能合成不真实的 206。                                                                                                                                                         |
| 凭据、重定向                             | Controller 复用现有 `OciRegistrySession` 和来源密钥库，使用仓库 pull scope，处理 Basic/Bearer 挑战和授权续接。上游令牌及签名跳转在 Controller 侧消化。只跟随受原来源规则允许的目标，跨源不转发原 Authorization、Cookie 或本地凭据，不能将不可达的 CDN 地址交回 daemon。                                                                      |
| 内容与错误                               | 按原字节校验冻结根清单和已选子清单，复用同一份解析结果作为读取范围及业务证据。对同一操作的不可变清单，不再为 Relay 添加重复的 distribution 探测。单层及 config 由 daemon 按描述符验证，转发层不重复整层哈希。分段读取以原生完整内容校验为准。源失败保留原始错误语义，截断关闭流，不以正常 EOF 结束。禁止上传、删除、目录枚举或请求无关仓库。 |

本地 HTTP 解析只服务已绑定仓库。复用标准 HTTP 实现和现有 OCI 客户端，不手写通用代理。上游响应必须保留原字节，避免自动解压后沿用旧长度、编码或摘要。对带压缩传输的响应要么使用原始流，要么依据原生 HTTP 客户端的真实解码行为处理头部，始终按 OCI 对象字节校验。若现有会话对大层使用默认短截止时间，在本次读取显式传入原操作信号；保留建立连接和停滞处理，避免限制健康的大层总时长。重定向所需的签名参数仅在当前请求内使用，日志和回执只记录错误类型及业务标识。已受权范围的查找复用根清单和操作级会话，无逐层数据库授权。对于并发请求，只合并同一仓库、同一授权和同一查询条件的在途令牌交换或小型清单请求，避免缓存大层或锁住全部流。

协议依据见 [OCI Distribution](https://github.com/opencontainers/distribution-spec/blob/main/spec.md)、[Moby Engine API](https://raw.githubusercontent.com/moby/moby/docker-v29.5.2/api/docs/v1.54.yaml) 和 [Docker 按摘要拉取](https://docs.docker.com/reference/cli/docker/image/pull/)。

### 4.3 原仓库身份与无映射首选

保留业务冻结引用，例如 `registry.example/team/image@sha256:D`。Relay 地址和原生拉取引用只在 Docker 适配器内使用。对外报价、Ticket、缓存状态和审计仍用原 ref 与 digest。Docker 读回可能采用熟悉形式，例如省略 Docker Hub 的默认前缀。只在 Provider 内以同一标准比较仓库与摘要两部分，禁止只对比摘要后缀。

| 候选                         | 二审证据与取舍                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 原生按 canonical ref 拉取    | Engine API 从 `fromImage` 解析原仓库和摘要，`X-Registry-Auth` 只携带认证，没有已核实的单次请求参数另选 Registry 网络地址。能直接访问原站则沿用此路。全局 mirror、hosts、Docker 代理、证书或自造 Engine 重定向不进入本设计。                                                                                                    |
| 拉取临时地址后改回原仓库 tag | classic inspect 从既有引用存储读取 digest；tag 只加 tag。Moby 29.5.2 的 containerd inspect 可从同仓库 tag 与目标描述符推导 RepoDigest，named digest 查找也能解析同仓库同目标。上一版“一律补不出”不准确。但 containerd 的按仓库摘要删除可涉及该仓库内同目标的其他 tag，且这条路会引入改 tag、中断清理和跨存储分支。首期不采用。 |
| 用 image ID 作为完整身份     | 两个来源可以交付相同内容。classic 的 native ID 与镜像配置有关，Moby 29.5.2 的 containerd inspect 则使用目标描述符的 digest。不能用统一的 `Id === configDigest` 规则，也不能拿 ID 证明仓库归属。已验证原生 ID 可以作为创建和在用检查的定位证据。                                                                                |
| 流式 `images/load`           | 只适合 daemon 无可达 Registry 入口但 Engine API 可用的替代方案。原生 load 支持归档和 tag，但不能据此承诺经典和 containerd 都重建同一 canonical RepoDigest。独立验证归档、选中平台、证据及删除后再决定。                                                                                                                        |
| 可推导的回环地址与私有仓库名 | **首期实现。** 由设备登记身份、Engine 原生身份、冻结引用和目标平台生成回环 IP、端口及 repository。每次临时监听关闭前，在原命令流上确认本机已释放端口。Docker 以完整引用持久保留拉取结果。                                                                                                                                      |

Moby 29.5.2 的 [classic inspect](https://raw.githubusercontent.com/moby/moby/docker-v29.5.2/daemon/images/image_inspect.go)、[containerd inspect](https://raw.githubusercontent.com/moby/moby/docker-v29.5.2/daemon/containerd/image_inspect.go)、[按名称与摘要查找](https://raw.githubusercontent.com/moby/moby/docker-v29.5.2/daemon/containerd/image.go)及[回收实现](https://raw.githubusercontent.com/moby/moby/docker-v29.5.2/daemon/containerd/image_delete.go)支持上述区别。Docker 29 新装与升级的存储选择可能不同，以实际 daemon 读回为准。[Docker Engine containerd 存储](https://docs.docker.com/engine/storage/containerd/)

**完整原生引用可以重算。** 在 Docker 29.5.2 的隔离 Linux 实验中，classic 的列表能找回同摘要的多个地址。containerd 在有外部 tag 或同内容地址时会漏掉旧地址，完整 `repo@digest` 的 inspect、启动和删除仍然成功。因此恢复直接重算完整引用，不依赖列表过滤。用精确引用删除后，原生守护进程仍能读回其他仓库的 tag。

1. 设备登记、Engine、冻结引用和平台共同限定一个 `127.x.y.z:port/hitchlet/<key>@sha256:D`。同一引用的操作串行占用本地入口，其他引用可并发。地址与仓库名只用于定位。源凭据留在 Controller，本机私有读取沿用 Docker 原生认证头。
2. 首次冷直达预热只 inspect 原引用。拉取完成后，同一操作按这次实际用过的完整引用读回。已选择 Relay、缓存重试、回收或已有原生容器的恢复，可以按操作事实读取可重算的完整 Relay 引用。按同一原生仓库和确切摘要比较 RepoDigest，接受 Docker Hub 的熟悉名和完整名。平台和原生 ID 继续核对，缓存账本的 `local_ref` 仍记录内容摘要。
3. 原生容器创建可使用已核验的 Relay 引用。通过该引用创建时，在现有容器所有权标签旁保存原始制品引用，供已核对所有权的界面读取。缓存、发布、Ticket 和审计继续用原始冻结引用。
4. 回收将查实的原生镜像 ID 传给已有在用检查、删除记录及重试。Docker 可在非强制摘要删除时同时移除同仓库的其他名称，因此先读回本次候选引用的实际标签和 ID。发现同仓库受保护名称时返回现有 `image_in_use`，缓存保持就绪。独立仓库的同内容标签由原生删除保留。成功仍需读回缺席。Docker 删除 API 没有条件写入，外部进程在最后读回之后并发改同仓库标签的窗口仍由原生 API 决定。

## 5. 入口在谁的网络里

`docker.open` 证明 Engine API 可达。要判断 Registry 可达，观察发起实际拉取的 daemon。宿主上的 curl、相同 socket 路径、容器里的 DNS 和 OS 名称都不能替 daemon 证明。默认优先直达。现有设备没有调查到新的可用入口时，不能承诺仅凭登记就能在所有平台做本地拉取。

| 场景                           | 可行方案及待验边界                                                                                                                                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 原生 Linux system Docker       | Device 常驻服务与 dockerd 共享网络空间时，在设备上按操作绑定临时 loopback 端口。由原生 distribution/pull 证明它可达。首期实测目标。不同网络命名空间、rootless 和 Linux Desktop 需独立确认。                                                            |
| macOS Colima、OrbStack         | 宿主 socket 是管理路径。受管来宾若已有执行组件，入口可放在 daemon 所在来宾。若已有宿主回连通道，仅使用该 daemon 确实可达且信任的地址。不能通过 host socket 路径推算来宾的 localhost。                                                                  |
| macOS / Windows Docker Desktop | 以 Linux engine 为目标。Desktop 在 VM 内运行，`host.docker.internal` 对容器可用不能证明 daemon 会访问宿主入口，也不能证明非 loopback 的 HTTP Registry 被允许。实际验证 OS、镜像存储、协议和 TLS 信任；若无可用的受信入口，走下述 Engine API 交付方案。 |
| Hyper-V / Tart 来宾中的 Docker | 选择来宾自己的服务及网络，优先使用已有来宾 Runtime 和受管通道。外层宿主、虚拟交换机和来宾是不同访问位置。当前 Docker SSH 修订可达并不能推出该来宾已接入 Device Relay。无绑定时直接路径照常。                                                           |
| Windows 原生 Engine            | 当前 Docker 镜像核验要求 Linux。Windows 容器的 OS、架构和清单验证需要独立支持，不能从 Windows 设备上线或 Linux Desktop 运行推断。                                                                                                                      |

**跨网络空间的备用方案。** 若原生 daemon 能访问已受信的现有 Registry 入口，可直接使用它。若只有 Engine API 通路，设计一个独立的 Docker 交付适配器：在 Controller 同一来源读取已冻结的 OCI 图，并通过已验证的 `docker.open` 或既有 Engine 传输将可验证的归档流送入 `images/load`。其结果必须能按原仓库、选中 manifest、配置、层、平台和实际 image ID 证明归属，不能从 native ID 单独推出。不能只按 tag 认领，不能把 load 当 pull，不能把压缩层直接拼成 tar。归档格式、层及平台映射、读回与清理在每种原生存储上另验。这个备选无需进入 VM，也无需让 daemon 接受新的明文 Registry。首期只在真实 daemon 显示需要时另行评审该写集，暂不引入转换器或额外缓存。

**实际取舍。** 本地端口分配、服务终止和可见范围归 Provider，既有服务组件负责执行。禁止改全局 daemon 代理、hosts、DNS、insecure registry 列表、对外开放管理口或向用户索要证书。若本地 HTTP 受原生策略限制，保持原策略。主动与被动的首期部署都由 Hitchlet 创建临时地址，业务调用方无代理配置、地址填写或证书操作。标准 Docker 对 loopback 的默认行为随版本可能变化，不能把这个特性写成跨平台保证。

依据见 [Docker Desktop 网络](https://docs.docker.com/desktop/features/networking/)、[Desktop 宿主访问](https://docs.docker.com/desktop/features/networking/networking-how-tos/)、[dockerd Registry 配置](https://docs.docker.com/reference/cli/dockerd/#insecure-registries)及 [Docker image load](https://docs.docker.com/reference/cli/docker/image/load/)。

## 6. 第二个真实消费者的反证

腾讯云 VM 上的 TurboCli Agent 需要拉取指定项目的 Git 预热内容。SSH 或 HTTPS 直连目标不通时，若 Controller 可达该项目的源且环境已有到 Hitchlet 的已验通道，可以使用同一个 Relay。若 VM 只接了其他 Runtime API 或经云 Provider 管理，需先核实已有受管通路实际终点在来宾哪里；只有外围宿主在线不能推出 Agent 能访问项目。Hitchlet 不要求 TurboCli 了解登记方式、证书或管理端口。

- **项目语义。** TurboCli 在既有项目流程提供仓库、授权范围和预热版本。Hitchlet 在原环境服务装配点根据项目、工作负载及租约事实绑定具体的只读服务。当前项目盘和远程服务记录不能直接证明某项目有 Git 权限。使用已授权的项目服务描述或由原调用方在其既有授权内提供已选服务。Hitchlet 无需理解 TurboCli 的 SCM 策略。消费者可得到已装配的项目预热入口，或调用 `prepareProjectSource(workspace, revision, signal)` 这类业务动作。入口由 Runtime 自动注入正确的来宾或容器网络空间。用户和 Agent 继续使用原 Git 流程。预热属于平台准备，Agent 后续自行克隆、推送、访问其他服务和环境之间通信沿用原业务网络。仅有项目或租约 ID 不足以把任意 Git 站点变成平台服务。
- **Smart HTTP。** 发现引用的 `GET info/refs?service=git-upload-pack` 与 `POST git-upload-pack` 均要支持。透传 Git 协议版本、内容类型、协商请求和 pack 流。服务适配器绑定指定仓库和读取权限。需要限制到特定版本时由 Git 服务提供相应可见引用，不能靠 URL 过滤宣称只读某次提交。原 Git 校验、版本核对和工作区落地依然在项目域。禁止将写入、未知 LFS 或子模块地址默认为同一授权，已有独立服务照各自语义处理。
- **SSH。** 通过已有可信 SSH 路径或特定项目的 SSH 服务适配器建立双向字节流。使用原有主机身份、权限和 Git 命令语义。Runtime 可为实际支持的客户端装配该次调用的连接器，保持原目标主机验证。把源改成 localhost 会改变 TLS 或 SSH 主机校验，不能通过关闭核验解决。连接器和协议配置由 Runtime 提供。若由项目适配器终止 SSH，则由其执行现有认证并限定项目读取操作。禁止把任意 TCP 隧道或任意 shell 交给 Agent。原始 SSH 字节流包含加密命令，通用 Relay 无法自行判定 `git-upload-pack` 与 `git-receive-pack`。半关闭、交互式流控和中断恢复需单独实测。
- **使用与归还。** 直达使用原配置。不可达时按相同已选项目走内部入口，预热完成即归还；有明确持续平台服务时最多跟随原服务授权，原租约释放或项目服务撤销时只关闭对应流。不能把一次性的预热权限变成长期出口。记录项目版本与原服务结果，不把临时端口写入项目 Git remote、用户凭据或持久配置。

因此底层应提供作用域明确的双向流。仅支持 GET、只允许固定文件名或把服务名写死为 Registry，都会使 Git 协商无法复用。未来 Git 业务只需自己的协议适配器、访问装配和 Runtime 入口。协议依据见 [Git Smart HTTP](https://git-scm.com/docs/gitprotocol-http) 与 [Git pack 传输](https://git-scm.com/docs/gitprotocol-pack)。

### 已有能力复用

| 消费者                            | 处置                                                                                                                                                                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| VM 初始化与 Docker Desktop 安装包 | 保留 `stageAsset`、`device.asset`、原校验和命中路径。一次性已知文件下发仍由原业务执行，避免为同一文件新增 HTTP 请求。后续可复用底层流管理，保留原缓存。                                                                                                                                          |
| Runtime OCI 工具包                | 继续由 `OciRegistrySession`、现有工具缓存和发布校验负责。真实网络缺口出现时在原 fetcher 接口注入服务访问。Runtime 若位于不同来宾，需先有与工作负载对应的通路。                                                                                                                                   |
| 设备工具镜像                      | 复用原下载、临时写入、SHA-256 和安装逻辑。仅在明确的受管工具源上替换底层读取器。独立 CLI 无权借设备服务访问任意 URL。                                                                                                                                                                            |
| Agent 升级及 Engine 制品          | 升级域负责版本选择、校验、原子替换、重启、回执和恢复。已知单制品优先用现有暂存。若后续有按需读取、分段或双向会话，再用同一个内部流。升级会主动重启当前 Agent，先持久化升级意图和验证制品，再重启，重连后由原升级操作读回版本。Relay 无需保活跨重启。当前查到安装与重连，未查到完整自动升级闭环。 |
| 内部 API、设备管理与桌面          | 有明确服务语义的调用可使用同一能力。管理控制、原生 socket 和远程会话继续走各自已验证的入口，不迁移正常路径。                                                                                                                                                                                     |

## 7. 第二轮反向审查

这次从原生 API 和删除实现得出的反例重新核对第一稿，已按以下结论修订。

| 发现                                                                                                | 已采用的简化                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 临时端口无法直接重建原仓库名，但端口变化不代表必须持久记录映射。                                    | 先用可推导的私有 repository 和原生过滤、精确读回。回收以实际完整 native ref 和原账本按 Engine 的引用为准。              |
| containerd 可能推导原仓库 digest，classic 不行。Moby 的按摘要删除还可能匹配同仓库其他 tag。         | 撤回“一律不能补出”的判断。首期不借改 tag 恢复业务引用，不用 image ID 或摘要代替完整来源和平台。                         |
| 先发服务请求再交换两次就绪，与主动方向原有等待项重复。                                              | 主动方向在请求前建同一个等待项，一条请求同时表示就绪。被动方向只保留待配对已登记的确认。复用现有请求表和取消。          |
| 备用路径如果每个 HTTP 交换都查操作、签验证或做全量哈希，正常大层拉取会多出实质开销。                | 原操作装配一次业务授权与处理器。仅核会话归属和流关联。私有目标共享本地网络空间时才限制本地读取，源凭据留在 Controller。 |
| 证书更新、连接替换和实际断线是三种结果。Go `Relay` 会在连接生命周期结束时关流，无法保护已断开的流。 | 正常热更新保留可用流。真实断线取消后读回原生结果，只有原操作允许时才恢复。删除额外重新认证和流迁移流程。                |
| “所有错误都试 Relay”会借 Controller 权限掩盖私有源拒绝。                                            | 优先直达。明确的网络不可达才换路径。源凭据只允许 Controller 持有时从原授权直接装配服务。保留原业务失败和恢复语义。      |
| Git 有协商与权限边界，NetBird Management 可能是长 gRPC，设备升级会主动重启。                        | 这些都可使用原有管理关系和内部字节流，各自处理协议和业务生命周期。当前不建总代理、总权限或第二套业务网络。              |
| 让 Relay 依赖租约 NetBird 会造成先有镜像才能挂网络、先挂网络才能拉镜像的循环。                      | 平台预热和已选管理服务依赖已存在的设备会话。NetBird 独立负责业务数据面和真实互通。                                      |

## 8. 最小施工与自动化验收

**实施顺序。** 第一批只涵盖已有 Device 通道、Docker 原生 Linux、一个可达的 Registry、实际冻结的镜像和现有缓存/交付。使用一个私有 Registry 为主场景，同时验证直达和不可达。现有主动与被动登记都走相同 Provider。实施时先做以下两项短原生实验，用结果裁定最小实现。两项都不改用户 daemon 配置。

1. 真实 daemon 通过临时 loopback 地址按摘要执行 distribution 和 pull，读回 RepoDigests、ID、平台。关闭入口、重启后，对照列表与已知完整引用的 inspect、创建和精确删除。用一个同内容的外部 tag 和第二原仓库验证删除范围。分别记录实际 classic/containerd 与单 manifest/index 行为。能用原生定位就不写额外持久数据，局限见第 4.3 节。
2. 在 daemon 网络中制造限定的源不可达，记录实际 Engine 输出与失败阶段。能可靠判别的使用原错误事实。无法判别时才实施失败分支的同域连通性确认。若无法得到证据，保留失败原义，禁止把字符串误判变成产品行为。

之后按三个内聚写集实施。通信组补两端服务流及生命周期；源组在既有 OCI 客户端和 Registry 适配器完成指定来源只读访问；Docker 组接入两条拉取路径和原生证据。接线只注入所需能力。首期先用原生状态和现有操作恢复，不预先加表。若发现真实持久化缺口，先在对应原操作内验证最小证据写集。GUI、SDK、Ticket、NetBird、公用代理、Git、Agent 升级及 Desktop 归档转换都不在本批写集。

### 验收矩阵

| 环境及入口                  | 操作与故障注入                                                                                                                                   | 验收证据                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内部 TS/Go 契约与设备集成   | 真实 ws 和 gorilla/websocket，主动与被动、请求重复、错误绑定、旧消息、错序、取消、控制连接关闭                                                   | 一次关联一条数据流。两种实际拨号方向均成功。错误请求只影响自身，关闭后等待项、任务、流和 listener 均归零。                                                                    |
| 隔离 Linux VM 与真实 Docker | 从原登记入口接入，使用实际管理预热及原资格/交付路径。直达、仅 Controller 可达、节点仅能入站三种网络组合                                          | 直达路径额外服务、探测、授权请求均为零。两种方向各自实际拉取成功，原始引用与平台一致。记录实际 Engine API 及 Registry 请求，证明未依赖额外节点回连。                          |
| 真实 Registry 与可控上游    | 匿名、私有源原生短期授权、仅 Controller 持有的源凭据、Basic、Bearer、过期令牌、可信跨源跳转、Range 与中断续传、单清单与多平台索引                | 校验响应状态、正文、目标平台与摘要；原始凭据和签名地址不越界。验证匿名请求未被误用来探测私有源，且直接被拒时不会转用 Controller 权限。HEAD 不读正文，206/416 符合源响应。     |
| 错误对照                    | 目标 DNS 失败或拒连，对照 401/403、404、限流、5xx、TLS 错误、平台错误、坏层、磁盘满、原生接口失联                                                | 只有明确网络故障改道；源授权或内容错误原样归因。失联按原操作查证，禁止重复提交或擅自认领。                                                                                    |
| 多个并行大层及慢读          | 记录 RSS、首字节、总字节、并发、控制延迟、连接数、SQL 查询数；传输中执行心跳、管理命令及换证                                                     | 大层吞吐与直达对照。内存随并发与流缓冲增长，不随单层容量线性增长。控制通道持续可用，换证不中断原流。无逐层授权读库。                                                          |
| 操作恢复                    | 在入口准备、清单传输、层中段、原生成功到回执提交之间分别中断。重启 Controller 和 Agent、替换会话、撤销授权、退役、取消                           | 原操作恢复，已完成镜像不重复拉取。拒绝过期回执；未确认资源维持原账本责任；无残留临时端口、流、凭据或失去原操作归属的引用。                                                    |
| 镜像生命周期                | 两个 Registry 同一仓库名及相同内容、不同原生 Engine、命中、重启、容器组、同镜像外部 tag、在用镜像删除                                            | 原仓库、冻结摘要、原生 ID、平台和实际镜像一致，恢复可在端口消失后继续。只回收本次管理对象，未查实缺席前不释放原有资源责任。                                                   |
| 业务网络与平台服务隔离      | 未配置 NetBird 时进行独立预热；已配置时记录网关调用与成员变化。隔离环境中改变业务网络权限，尝试普通业务连接和同一已授权镜像请求                  | 预热不创建网络成员、路由或授权。网络拒绝时普通业务不能经 Relay 访问目标。管理服务失效不能移除正常业务成员；归还时原网络依旧按原 Ticket 查实解除。真实网关与替身结果分别记录。 |
| 真实业务闭环                | 通过现有 GUI/SDK 管理入口和消费者申请、交付、接用、续期与归还；回读账本和原生资源                                                                | 无额外用户输入或确认。业务状态、审计和持久配置不出现临时地址。回收正常，原缓存策略仍有效。                                                                                    |
| 后续 NetBird 节点接入       | 在隔离网关和两个受管节点上分别验证直接管理、仅经 Relay 可达的管理服务和连接中断。确认实际接入回执、网络映射、两端互通、拒绝路径及撤销            | 对照原生管理与数据路径，管理请求可走 Relay。应用数据和 NetBird 自身数据中继不进入 Hitchlet。分别观察管理连接中断与业务网络结果，核实重连恢复及成员清理。                      |
| 后续按平台扩展              | macOS Colima/Desktop、Windows Desktop、Hyper-V/Tart 来宾分别验证 daemon 所在网络和原生结果；腾讯云 Git 另验项目权限、Smart HTTP、SSH、工作区归还 | 各平台各自凭证据声明支持。仅编译、模拟、宿主 curl 或单纯 WSS 在线均不足以标记通过。                                                                                           |

**审查结论。** 认可将 Service Relay 作为内部通信能力扩展。首期范围是 Linux 原生 Docker。两套原生存储的引用实验决定了精确恢复路径，拒绝授权、内容错误与源连接故障由 daemon 的真实结果区分。实施验收分别记录正式登记、真实 Registry、缓存、消费者交付和负载证据。桌面、项目服务与 NetBird 接入各自实测后另定范围。
