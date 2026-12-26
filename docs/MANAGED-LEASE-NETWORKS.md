# 租约网络与 NetBird 网关

消费者从「申请计算环境」的网络选项使用默认网络、新建网络或加入自己的既有网络。默认申请沿用原有授权 Profile。Profile 描述策略，网络 ID 则标识有独立生命周期的资源。SDK 使用现有 Ticket 申请通道，`catalog()` 返回可加入的网络，`closeManagedNetwork(networkId)` 在没有剩余成员时关闭网络。

新建网络可以在最后一个成员归还后关闭，也可以保留给后续申请。两笔申请共享网络时，各有独立成员和上游路由身份。归还一笔按原 Ticket 身份核实该成员的路由缺席，再进入原计算资源回收。最后一个成员退出后，自动关闭的网络进入原清理循环。未曾分配的票同样在原账本里解除成员保留。成员存在时关闭网络返回冲突。

## 接入边界

Controller 持有独立的网关配置。NetBird 的 Network、routing peer 和每个工作负载的 IPv4 资源负责三层接入。每笔工作负载的目的地址来自原生交付读回，按 `/32` 发布。现有镜像和工作负载无需安装 NetBird 客户端。Docker 原有 egress 和 Profile 安全策略继续生效。已存在的 routing peer 必须确实能路由到工作负载，NetBird 中目标资源组的访问策略须事先随隔离网关核对。[NetBird Networks](https://docs.netbird.io/manage/networks) · [Networks API](https://docs.netbird.io/api/resources/networks)

在配置了专用网关的 Controller 上，可用 `HITCHLET_NETBIRD_CONFIG_FILE` 指向本机保护的 JSON，字段如下。

| 字段               | 含义                                                 |
| ------------------ | ---------------------------------------------------- |
| `gatewayId`        | 该网关绑定的不变 UUID                                |
| `managementOrigin` | NetBird 管理 API 的 HTTPS origin                     |
| `tokenFile`        | 现有隔离网关的 API 凭据文件路径                      |
| `routingPeerId`    | 已登记且可达目标地址的专用路由 peer                  |
| `consumers`        | Consumer ID 到预先批准的 NetBird 资源组 ID 的映射    |
| `nodes`            | 可经该网关路由的执行节点 ID 到真实 IPv4 或 CIDR 列表 |

普通申请不依赖这些字段。网关范围仅用于明确选了新建或加入的申请。运行时核对实际地址并禁止默认路由。上游对象创建先记录意图再发送，后续以拥有者、原 ID 和实际内容读回。未知创建回执留在原作用域等待查实，地址身份不明时保留原有归还围栏。

## 当前候选范围

实现接线适用于有稳定原生地址的 Docker 分配。现有 VM DHCP 地址的固定以及 VM 真实路由未接入。控制面验证使用 Simulator 和 NetBird API 替身，不能作为真实 routing peer、ACL 传播、双向数据或 guest 间访问证据。真实验收需要独立管理服务、隔离 routing peer、已核对的目标组和可回收地址范围。

工程母盘差分、保存和恢复属于工作区资源。它需要自己的卷身份、所有权、持久引用和同步回执，与网络成员关系分开。
