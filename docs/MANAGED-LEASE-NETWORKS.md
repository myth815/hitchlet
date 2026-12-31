# 租约网络与 NetBird 网关

环境申请和精确申请可同时使用顶层 `networkProfileId` 与 `network: { mode: "join", networkId }`。精确申请必选 Profile，环境申请省略时采用获准的默认值。旧环境申请仍可用 `network: { profileId }`，不能重复声明。预览仅读取，受理在原 Ticket 事务中冻结策略版本并预留成员，同键重试保留原票和网络。

自动建网适用于已启用该能力的网关、获准的消费者和覆盖范围内的容器。未覆盖时普通申请保留原放置范围，明确新建或加入失败时不会降级。分享链接预填完整网络 ID，另一位获得相同网关与资源组授权的消费者可以凭此申请自己的票。目录仅列出本人有效票所在的项目及本人旧网络。分享不转移票权。请将链接只发给协作对象。

从 schema 4 升级的已有网络及持久网仍由原主使用。新建 while_in_use 网络在最后有效票开始退出时停止受理，所有成员脱离后再由清理流程关闭。先提交的加入保留原网，停收后的新申请不能重开旧网。归还只撤销本票路由。项目网不提供手动关闭。旧的 `closeManagedNetwork` 仍适用于本人空闲的旧网络和持久网络。

## 接入边界

Controller 持有独立的网关配置。NetBird 的 Network、routing peer 和每个工作负载的 IPv4 资源负责三层接入。每笔工作负载的目的地址来自原生交付读回，按 `/32` 发布。现有镜像和工作负载无需安装 NetBird 客户端。Docker 原有 egress 和 Profile 安全策略继续生效。已存在的 routing peer 必须确实能路由到工作负载，NetBird 中目标资源组的访问策略须事先随隔离网关核对。[NetBird Networks](https://docs.netbird.io/manage/networks) · [Networks API](https://docs.netbird.io/api/resources/networks)

在配置了专用网关的 Controller 上，可用 `HITCHLET_NETBIRD_CONFIG_FILE` 指向本机保护的 JSON，字段如下。

| 字段                      | 含义                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `gatewayId`               | 该网关绑定的不变 UUID                                                                                |
| `managementOrigin`        | NetBird 管理 API 的 HTTPS origin                                                                     |
| `tokenFile`               | 现有隔离网关的 API 凭据文件路径                                                                      |
| `routingPeerId`           | 已登记且可达目标地址的专用路由 peer                                                                  |
| `automaticProjects`       | 可选布尔值。仅在确认普通容器也允许向该资源组发布后启用。省略时保留仅显式申请的旧行为                 |
| `dockerRoutingInterfaces` | 可选。专属 Linux 节点 UUID 到同机 NetBird 路由接口名的映射，例如 `wt0`，仅用于新项目的普通单容器桥。 |
| `consumers`               | Consumer ID 到预先批准的 NetBird 资源组 ID 的映射                                                    |
| `nodes`                   | 可经该网关路由的执行节点 ID 到真实 IPv4 或 CIDR 列表                                                 |

授权映射沿用现有资源组。不同网络 ID 只隔离管理归属和生命周期，同一资源组的有效策略可能使同组其他客户端也可达。链接不是数据面 ACL，不应将不同信任范围配置在同一资源组。运行时核对实际地址并禁止默认路由。上游对象创建先记录意图再发送，后续以拥有者、原 ID 和实际内容读回。未知创建回执留在原作用域等待查实，地址身份不明时保留原有归还围栏。

## Linux Docker 独立项目端点

节点可经授权网络访问 NetBird 时，使用该节点 `dockerEndpoints` 的可达 `origin`，省略 `deviceRelay`。Hitchlet 的设备通道负责管理。业务使用 NetBird 直连或其中继，断开设备管理通道不会主动拆除已有数据连接。

仅能访问 Hitchlet 管理入口的节点可显式配置 `deviceRelay: true`，通过独立的 WSS 流转接固定的 NetBird 服务。若这也是业务中继的唯一通路，停止 Agent 会同时切断该通路。已有独立直连或独立中继可用时，业务才有独立的物理路径。消费者无需选择传输方式。

开发机目录按对端身份、地址和本机 DNS 确认访问。NetBird 提供握手时间时，首次 WireGuard 握手完成前目录会自动保持待确认。该状态不检查应用是否监听。工作区端点被删除后，原租约允许的置换会复用已有身份，期间可能中断通信或丢失 UDP 报文。主动归还优先于重连。

## 专属 Linux Docker 桥接

Docker 29 默认可能在 raw PREROUTING 丢弃转发至未发布端口的请求。路由已创建、票已 ready 均不足以证明端到端可达。仅在运维方确认同机独立 routing peer、接口归属、窄授权及无覆盖该地址段的其他策略后，才应为该节点配置 `dockerRoutingInterfaces`。接口名只能是 wt 加数字，名称本身无法证明归属。切勿把共享的全通账号用于此配置。该选项让指定接口访问整个原生桥，并不限定服务端口。

普通用户无需填写接口。单容器 `docker_bridge` 新项目成员创建独占桥时，Provider 将接口写入本代桥标签和 Docker 的 `com.docker.network.bridge.trusted_host_interfaces`，不发布宿主端口。启动前复核实际值和申请人授权，发布路由前核对本代标签、实际值和当前授权。原桥不追补选项，变更后不能将旧信任转移给另一接口。持久网、旧 owner-only 网、未加入项目的票、多容器和过滤型 Profile 不采用本选项。无需修改 Docker 全局配置。

实测 NetBird 0.86.1 可在 DOCKER-USER 之前接受来自 wt0 的包，不能将该接口直接用于依赖原生过滤的服务。过滤型 Profile 的出口按原有目的地址、协议和端口执行。允许访问不同目的地址不保证独立公网出口。桥接路由的验收不覆盖独立项目端点的服务域名、工作区双向互访、过滤型入站和纯项目网。当前网关不可达时先保留待撤销成员、原生资源与容量，避免地址提前复用。网络关闭与客户端撤路存在传播间隔。

工程母盘差分、保存和恢复属于工作区资源。它需要自己的卷身份、所有权、持久引用和同步回执，与网络成员关系分开。
