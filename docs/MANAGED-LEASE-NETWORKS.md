# 租约网络与 NetBird 网关

环境申请和精确申请可同时使用顶层 `networkProfileId` 与 `network: { mode: "join", networkId }`。精确申请必选 Profile，环境申请省略时采用获准的默认值。旧环境申请仍可用 `network: { profileId }`，不能重复声明。预览仅读取，受理在原 Ticket 事务中冻结策略版本并预留成员，同键重试保留原票和网络。

自动建网适用于已启用该能力的网关、获准的消费者和覆盖范围内的容器。未覆盖时普通申请保留原放置范围，明确新建或加入失败时不会降级。分享链接预填完整网络 ID，另一位获得相同网关与资源组授权的消费者可以凭此申请自己的票。目录仅列出本人有效票所在的项目及本人旧网络。分享不转移票权。请将链接只发给协作对象。

从 schema 4 升级的已有网络及持久网仍由原主使用。新建 while_in_use 网络在最后有效票开始退出时停止受理，所有成员脱离后再由清理流程关闭。先提交的加入保留原网，停收后的新申请不能重开旧网。归还只撤销本票路由。项目网不提供手动关闭。旧的 `closeManagedNetwork` 仍适用于本人空闲的旧网络和持久网络。

## 接入边界

Controller 持有独立的网关配置。NetBird 的 Network、routing peer 和每个工作负载的 IPv4 资源负责三层接入。每笔工作负载的目的地址来自原生交付读回，按 `/32` 发布。现有镜像和工作负载无需安装 NetBird 客户端。Docker 原有 egress 和 Profile 安全策略继续生效。已存在的 routing peer 必须确实能路由到工作负载，NetBird 中目标资源组的访问策略须事先随隔离网关核对。[NetBird Networks](https://docs.netbird.io/manage/networks) · [Networks API](https://docs.netbird.io/api/resources/networks)

在配置了专用网关的 Controller 上，可用 `HITCHLET_NETBIRD_CONFIG_FILE` 指向本机保护的 JSON，字段如下。

| 字段                | 含义                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------ |
| `gatewayId`         | 该网关绑定的不变 UUID                                                                |
| `managementOrigin`  | NetBird 管理 API 的 HTTPS origin                                                     |
| `tokenFile`         | 现有隔离网关的 API 凭据文件路径                                                      |
| `routingPeerId`     | 已登记且可达目标地址的专用路由 peer                                                  |
| `automaticProjects` | 可选布尔值。仅在确认普通容器也允许向该资源组发布后启用。省略时保留仅显式申请的旧行为 |
| `consumers`         | Consumer ID 到预先批准的 NetBird 资源组 ID 的映射                                    |
| `nodes`             | 可经该网关路由的执行节点 ID 到真实 IPv4 或 CIDR 列表                                 |

授权映射沿用现有资源组。不同网络 ID 只隔离管理归属和生命周期，同一资源组的有效策略可能使同组其他客户端也可达。链接不是数据面 ACL，不应将不同信任范围配置在同一资源组。运行时核对实际地址并禁止默认路由。上游对象创建先记录意图再发送，后续以拥有者、原 ID 和实际内容读回。未知创建回执留在原作用域等待查实，地址身份不明时保留原有归还围栏。

## 当前候选范围

实现接线适用于有稳定原生地址的 Docker 分配。现有 VM DHCP 地址的固定以及 VM 真实路由未接入。自动化回归使用 Simulator 和 NetBird API 替身。独立联调用真实 NetBird 0.86.1 routing peer 和预建 Linux 容器验证了两条路由的访问、逐票撤销和末票清理，分配证据来自测试夹具，不能推断正式 Provider 自动交付或双向 guest 互访。真实验收需要独立管理服务、隔离 routing peer、已核对的目标组和可回收地址范围。

工程母盘差分、保存和恢复属于工作区资源。它需要自己的卷身份、所有权、持久引用和同步回执，与网络成员关系分开。
