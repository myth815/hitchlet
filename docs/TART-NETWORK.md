# Tart 网络模式与验证边界

本批实现冻结网络合同到 Softnet 的执行计划、可信 Runtime 策略读回、归还前网络回收，以及现有 Controller worker/Ticket/Lease/Claim 的 composition。用户已明确批准移除无条件 Tart server 启动拒绝；默认执行模式仍为 disabled，Runtime 的可选 Softnet `networkEnabled` 默认 false。源码与受控测试不代表已安装、已具备管理员权限、真实网络合格或可供消费者租用。

## 默认受信任 NAT（2026-11-03）

用户明确选择家庭受信任任务默认 NAT：网络 Profile 的 `policy.tartMode` 省略或为 `trusted_nat` 时，新 Tart 票据/镜像验证冻结 `trusted_nat/tart_nat`、`verificationRequired=false`、`ipv6=not_enforced`。允许使用宿主可达的互联网和家庭网络；没有来源/出口白名单、管理面或租客间网络隔离保证，Profile 的 Docker/Softnet 规则不会在 NAT 下执行。SSH 身份、独立 VM、资源额度、幂等、租约和查实回收保持。

默认共享 NAT 用普通 `tart run --no-graphics`，不启动 Softnet，不申请其 root/SUID，不改宿主 DHCP。观察明确返回 `backend=nat/status=not_enforced`，不是伪造 policy_match；同票 bootstrap 保留模式/身份引用。归还按精确 manifest/native VM 身份停止，再查实停止、删除和不存在；不需要 Softnet 控制 FD 或网络回收回执，Runtime 重建后仍可观察并回收原 VM。停止失败、错误归属或不完整盘点不释放 Claim。

基本 Node 资格只需真实 resourceLimits、sshBootstrap、cleanupRecovery 三项；`networkPolicyEnforcement=unsupported`，不以免检冒充强隔离已验证。网络 Profile 仍是授权和固定模式的目录，不需逐个 Profile 的强隔离资格。`policy.tartMode=isolated` 显式选择下文 Softnet 路径，仍要求六项证据；旧冻结票据不迁移，Docker 行为不变。

**无条件 Tart server 启动拒绝已移除**：此前拒绝的操作在用户直接确认后单次重试完成，未添加替代总闸。具体资源、身份、SSH 和查实回收检查保持。Studio Tahoe macOS ARM 与 Ubuntu Linux ARM 的真实 Tart / NAT / SSH / 续租 / 回收已分别通过，见 [macOS](TART-STUDIO-CLI-ACCEPTANCE-2026-11-03.md) / [Linux](TART-LINUX-ARM-ACCEPTANCE-2026-11-03.md) 验收；临时栈已关闭，Softnet 强隔离未实机验证。本节之后的默认拒绝、控制 FD 与 Softnet 回执要求只适用于可选强隔离模式。

## 本机可选的用户态 NAT

当共享 NAT 无法连接宿主解析出的公网地址时，可在同机直连的 Tart Runtime 内部选用另一条受信任 NAT 路径。仅当 mTLS Runtime 监听 `127.0.0.1` 且内部配置 `trustedNatBackend` 为 `user` 时，新克隆才采用该实现。省略时仍为 `shared`。远端、设备通道、已冻结票、执行态恢复和显式隔离沿用原路径。租户申请、镜像、项目和公开 SDK 均无新增选项。

实现使用 Tart 2.43 的 `--net-fd`、本机已有的系统 Python 3 和 Lima 2.1.2 的 `limactl usernet`。每次运行独占 UNIX 套接字、DHCP 租约和回环 SSH 转发。没有系统服务、宿主 DHCP 或权限变更。内部预置条件缺失时不把启动失败记成就绪。此模式仅覆盖 IPv4。各来宾可以具有相同的内部 IP，各自的项目身份与服务地址仍由项目网络管理。受管域及客户私有域仍遵循来宾分域设置，公网名称由该网络的默认解析器处理。该实现不提供强隔离或指定出口。

SSH 复用现有的认证及主机指纹验证。只有同机直连的 Provider 可使用回环端口，远端访问应复用 Controller 的租约 SSH 会话。端口变化后须再次认证并复查原 VM。Runtime 重建后按原运行标识、VM 和网卡核对转发。回收必须查实本次 Tart 与网络子进程均已退出，旧运行的退出记录不能放行新运行。

## macOS 项目网络

受信任 NAT 下，管理员通过可选的 `tartMacosEndpoints` 按执行节点 UUID 配置来宾可达的项目管理服务来源。该来源与 Linux 配置独立。申请和加入项目继续使用现有 SDK。启用 `projectDirectory` 后，项目成员可通过目录发现服务，使用成员名与服务别名。未配置的节点、指定出口和 Softnet 隔离组合不接收此类申请。

精确 VM 申请省略 `guestOs` 时，按获准镜像版本和可用节点确定操作系统。环境申请和精确申请均可通过 `project.macosVm` 及 `macosVmNetworkNodes` 判定项目能力。`project.macosVm.services` 开启后可声明服务并保留 SSH。仅声明服务时自动创建随票回收的项目。普通 VM 沿用原有 NAT 路径。项目域的否定答复见[分域解析](MANAGED-LEASE-NETWORKS.md#项目目录与分域解析)。

模板沿用 GuestAgent、SSH 准备标记和 `/opt/homebrew/bin/node` 24，预置 `/usr/local/bin/netbird` 和项目管理服务所需的受信任证书。封存前须保持无客户端身份和未安装守护服务的状态。首次登记使用来宾的 launchd 启动服务，单次凭据留在来宾短期文件内。Runtime 核查来宾的 NetBird 地址、分域 DNS 和解析器的实际隧道路由。服务中断时只允许原授权、原 VM 和原项目身份恢复。

在 macOS 26.6.2、Tart 2.43.0 和 NetBird 0.86.1 上，默认目录的未知名称曾回落到宿主 DNS 并得到合成地址，未得到其他项目的真实地址。原身份重连已在该配置下验证。

合流复验使用已配置的专用分域解析器。普通 VM 和声明项目服务的 VM 均通过 SDK 省略 `guestOs` 申请。首票仍在交付时第二票可加入，同项目双向解析、TCP 和 UDP 均成功。跨项目的服务别名、成员名均未找到，两个方向的直连 TCP 和 UDP 均超时。未知记录的 A 和 AAAA 查询收到 NXDOMAIN，同一来宾中的独立测试私域仍正常解析。两台普通 VM 和三台项目 VM 均已归还。

两种模式的公网对照使用相同的 NAT 主解析器。五个公网名称在普通票和项目票上均返回相同的合成地址，HTTPS 都无法连接。本次只证实公网查询沿用原解析路径。受信任 NAT 不保证原生网络隔离，管理通道使用直连。

## Linux 项目网络

管理员在已有项目网络配置的 `tartLinuxEndpoints` 中，按执行节点 UUID 指定来宾可达的项目管理服务来源。使用独立的项目实例，按原授权配置消费者和同一管理端。受管 Linux ARM64 模板沿用 GuestAgent、Node 24 和原 SSH 准备标记，预装 NetBird 服务和 systemd-resolved。封存前清空机器身份，确保没有已有的客户端身份或注册凭据，并将首次登记留给分配操作。

可信 NAT 下，申请人可以用现有项目网络选项创建临时项目或通过链接加入。普通 VM 保持原路径。受管 VM 在 SSH 交付前查实来宾地址、项目 DNS 和原生 Peer 归属，回收单次凭据。NetBird 禁用客户端和服务器路由，保留原 NAT 可达性。此模式的范围不包括纯项目隔离、指定出口、Softnet 或 Hyper-V。

申请中的项目 ID 和票号随原分配计划交给 Provider。登记和交付分别核对当前成员、VM 和代次。检测到登记入口缺失时不创建项目 VM，缺少成员或端点回执时不交付。同一 NAT 地址不能证明项目网络健康。

受管模板使用 NetBird 0.86.1 默认 Linux 服务和默认配置目录。首次登记前检查旧客户端、既有配置和套接字，避免在一次性登记前恢复模板身份。已运行的服务仅查验状态。服务停止后，来宾先在本地核对原配置的管理地址、身份材料和两向禁用路由设置，恢复后仍须比对原端点证明。配置内容留在来宾内。

仅在原租约、代次和 VM 运行状态仍有效时恢复来宾的原有服务。过期、归还或撤销后停止恢复。停机和销毁按原 VM 身份查实。管理服务离线时保留账本中的远端撤销记录，恢复连接后再确认清理。

### 隔离项目的内部计划

Linux ARM64 的内部网络计划可表达纯项目网及项目内指定出口。两者都沿用隔离 Profile 的 SSH 来源、平台拒绝规则和禁用 IPv6 的约束。Softnet 原生出站为空，SSH 仅允许 Profile 和访问配方来源的交集。项目身份、网关授权、可选节点和选定出口的原始指纹随授权冻结并参与合同摘要。更换出口不能复用旧计划。出口权限不增加原生 IP 放行规则。

Softnet 控制文件描述符只管理本 VM 的原生策略，GuestAgent 执行有时限的单次请求。现有 Docker 服务转接监听器绑定 Linux 容器进程和私有网络空间，无法交给 Tart 来宾。隔离项目仍需具有原 VM、分配代次和撤销归属的持久专用通道。

当前平台未提供与租客原生出口分离的受管项目通道。申请入口继续拒绝这些组合，Provider 和 Runtime 也不会据此启动工作区。启用前需实证专用管理、信令和中继可达，核对项目 DNS 和业务路径，以及出口中断时 IPv4、DNS、IPv6 均无宿主回落。普通 VM、可信 NAT 项目和已交付票保留原合同。

## 合同与执行

`TartNetworkPlan` 由既有 `resolved.network` 加入口来源和 SSH 端口组成，以专用 canonical SHA256 绑定。既有账本/ReadyReceipt 的网络 hash 布局保持不变，专用 plan hash 不混作通用 network hash。允许来源是字面 IPv4 CIDR 的交集，不猜 `@host` 或 127.0.0.1；当前只支持 guest SSH 22 和 `ipv6: disabled`，不支持的合同明确拒绝。

这里的“宿主 SSH 22”指 Studio 租客客户端/Controller 主动连接 guest:22，不允许 guest 主动访问宿主:22；Runtime 管理通道是 localhost HTTPS。DHCP/ARP 是原生网络层基础设施，`allowedEgress=[]` 只表示不允许租客主动 IP 出口，SSH 对应返回流量仍受状态规则管理。首轮无 egress 的真实方案不能证明允许 egress 的正例已实测。

Softnet 0.25.0 使用服务端口优先的规则匹配，不能靠一条宽泛管理 deny 保证优先于更具体 allow。编译器对每个 egress 协议/端口从 allow CIDR 减去匹配的管理 deny，并生成默认拒绝规则；支持明确许可的 `/0` 服务，不额外收窄合同。规则数量和命令参数有界，非法/无法支持的计划失败。源码参考固定 [Softnet 规则实现](https://github.com/openai/softnet/blob/0.25.0/lib/proxy/rules.rs)。在本轮宿主上，Softnet 0.25.0 启动时报告需要 root 且未提供免密 sudo。未调整宿主权限，未验收强隔离。

本机驱动只有在有 adapter、计划合法且持久归属匹配时才调用 `tart run`。启动参数直接携带完整限制与控制 FD，成功读回前不提供租客 ready；不会先用普通 NAT 暴露 VM 再补规则。Tart 从限定的专用目录解析已配置的 Softnet，不改宿主 PATH，不以 `sudo` 预检或自动配置权限。

## 每票取证

Tart 2.41.1 的 [`--net-softnet-control-fd`](https://github.com/openai/tart/blob/2.41.1/Sources/tart/Network/Softnet.swift) 使用已连接 Unix stream。Runtime 持有本次 child 的 fd3，调用固定 JSON-RPC `softnet.policy.get/set`；不扫描或接管任意进程。短请求最多 5 秒并受外层 action 剩余 deadline 约束。通道断联、响应无效、读回不匹配均保持 unknown。

`policy_match` 绑定 allocation/generation/operation/controlVersion、plan/revision/hash，以及实际 VM 名称、目录 dev/inode、MAC、受管 Tart child PID/start time 和本进程仍持有的控制通道。PID 或 UUID 单独不能证明归属；不要求 VM 存在 Linux network namespace。策略完整读回与 hash 是本票安装证据，**不是流量隔离实测**；网络效果资格继续由既有真实 Node 验收报告和准入承担，不新增每票全网探针平台。Softnet `ruleCount` 为编译后诊断数，不强制等于输入数组长度。

Controller 对新鲜观察时间检查，bootstrap 的 network expiry 仍绑定原冻结 operation deadline。不同观察时间不会生成不同初始化请求；同票恢复复用原 nonce/公钥/回执。源码的 SSH probe 未因网络接线改成任意端口或任意远程命令。

## 归还、恢复与已知限制

正常归还先读回 deny-all，再停止自有 VM，保存 `removed`。通道调用失败时，若仍持有与 manifest 的 PID/start、策略 hash、VM dev/inode/MAC 匹配的原受管 child，可正常停止本 VM；只有该 child 正常退出、完整盘点明确为 stopped、停止后 native VM 身份仍匹配，才保存独立 `process_exited` 回执。后者没有 deny-policy hash/readback，不声称规则已经读回。两条路径均须再查实删除才能释放 Claim。未尝试启动的对象可记录 `not_started`；目录消失本身不证明网络进程消失。强杀、异常退出、未跟踪 child、停止失败或不完整观察保留 unknown/Claim。

Softnet 控制 EOF 只会关闭管理通道，不能单凭 EOF 宣称后端已退出；正常 Tart 停止的子进程等待行为仍须实机验证。同一 cleanup fence 的持久 `removed/process_exited` 回执须核对网络合同、VM/进程身份和完整停止盘点后才能幂等重放；`not_started` 与 tombstone 也保留归属检查。整个 Runtime 重启后若没有原 child 句柄或持久退出回执，仍保持 unknown/Claim，不凭 PID 接管。没有新增持久控制 broker、系统服务或 native 进程接管权限。

新增的清理权限仅适用于已登记 Allocation 且有持久 cleanup Operation 的路径：

- Worker 传递原创建 OperationId 和当前 cleanup OperationId/token/version；专用 resolver 核对正在执行的清理任务、lease、installation、owner、generation/controlVersion、同一 Runtime 与 revision、desired_state=absent。清理计划保留原创建 OperationId，但权限由新 controlVersion 的 cleanup Operation 证明，不能套用原创建版本等式。
- 只有这条清理路径允许 provider connection 停用或模板发布证明失效；仍用有效秘密引用和原 mTLS 通道读取可信 facts，核对实际 native namespace/宿主身份。凭据撤回、身份不匹配或跨 owner 仍拒绝。它返回仅绑定本票身份的 inspect/revokeNetwork/destroy 包装，没有创建、启动或 bootstrap 方法。
- 清理测试可在内部注入合成 RuntimeAgentJsonTransport；生产 composition 不暴露该覆盖配置，仍默认使用现有 RuntimeAgentHttpTransport、秘密加载与 mTLS。缺失凭据和通信认证错误继续向上失败，不回退到匿名通道。
- 新建与 readiness 继续使用原 enabled/current connection、模板证明及网络资格要求，并拒绝清理授权。Node admission 停用、provider connection 停用、模板发布资格和运行时身份变化分别处理；没有开放任意 observe 路径。

仍有明确的启用前边界：

- server composition 已接入有界 Tart Node 观察和既有 ready 完整性巡检。匹配的认证 facts 只刷新健康时间，不延长人工资格或证明 Host 压力、人员 presence。资格失效、模板/身份变化与观察不可达按实际状态处理。这些持续运行和故障路径仍未实机验证，不承诺长期生产接单。

Controller 离线严格到期硬停仍不支持。以上 Softnet 入口与清理机制尚未通过真实隔离 VM 验收。可信 NAT 的实测范围见上文，未覆盖动态网络修订、隔离后端故障、媒体/Vesta 作业或长期生产运行。

## 受控验证入口

```sh
pnpm --filter @hitchlet/contracts test
pnpm --filter @hitchlet/runtime-agent exec vitest run test/tart-network.test.ts test/tart-driver.test.ts test/tart-main.test.ts test/tart-server.test.ts test/tart-guest-bootstrap.test.ts test/tart-guest-project.test.ts
pnpm --filter @hitchlet/provider-tart exec vitest run test/tart-runtime-client.test.ts
pnpm --filter @hitchlet/ticket-admission exec vitest run test/tart-network.test.ts test/project-network.test.ts
pnpm --filter @hitchlet/backend exec vitest run test/tart-provider.test.ts test/tart-project-plan.test.ts test/managed-networks.test.ts test/project-dns.test.ts test/config.test.ts
pnpm --filter @hitchlet/backend exec vitest run test/tickets.test.ts test/validation-lifecycle.test.ts -t Tart
```

使用假 CLI、受管临时子进程/Unix stream、loopback HTTPS、合成端口与临时 SQLite。Controller composition 默认是正常 resolver/mTLS/SSH，测试只替换 Runtime 与 SSH 窄端口，仍走真实 Tart provider 和 worker。实机步骤、许可、单票预算与 owned DHCP 回滚见 [Studio 方案](TART-STUDIO-ACCEPTANCE-PLAN.md)。
