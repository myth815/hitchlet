# Hitchlet 资源环境工作台

1. 复用 TurboCli 工作台的布局和视觉规格。左侧保留应用导航，资源图从上到下展开，占据可用页面。选中节点时在右侧浮动面板显示其属性与操作，面板可关闭、调整宽度，窄屏由底部打开。
2. 图以 Hitchlet 为根，依次显示实体主机及服务端依赖树中的容量池、运行节点和环境分配。卡片负责选择，独立的展开按钮负责显示直接子节点。资源链接能还原选择及它的上级路径。
3. Hitchlet 根节点的右栏接入全局管理分区。根卡片的「添加主机」按主机接入流程设计。实体主机显示容量和主机策略，运行节点显示接单状态和维护操作，环境分配提供原环境与 Ticket 链接。
4. 用隔离 Simulator 验证管理员登录后进入满页画布、展开与收起、根设置、现有库存登记和刷新后的定位。回归既有资源链接、窄屏、租客权限和管理请求恢复。

## 主机接入的两种入口

旧版登记入口仅创建禁用的主机和容量池。工作台的「添加主机」以 SSH 纳管为目标，管理员在右栏选择由 Controller 代执行，或到目标机执行一行命令。两种入口共用一次接入记录和同一套主机初始化步骤。显示名称可选，默认使用目标机的主机名。系统和架构由目标机识别。

- **Controller 代执行。** 用户提供目标地址、SSH 用户名及密码或密钥。Controller 校验现有 SSH 主机身份，用所提供的账户登录，在该账户获准的管理员权限内执行同一份注册命令。这组凭据只用于首次连接和初始化。
- **在目标机执行。** Controller 生成短期、一次性邀请，提供 Windows 命令提示符和 Linux／macOS shell 两种一行命令。脚本使用本机管理员权限启动，通过 HTTPS 兑换邀请并向 Controller 报到。全新主机即使还没有开放 SSH，也可以通过这次临时的出站连接开始初始化。

## Controller 统一初始化

1. **下达初始化配置。** 首次连接建立后，Controller 为这台主机发出专用管理账户和公钥配置，私钥保存在 Controller。接入脚本在首次连接的可用权限下执行固定步骤。Windows 检查并复用现有 SSH，缺失时启用系统 OpenSSH Server。Linux 用发行版包管理器，macOS 启用系统「远程登录」。脚本创建 Hitchlet 专用管理账户、配置公钥，并按实际通路处理需要的防火墙放行。若系统需要本地授权，接入状态显示具体缺项。
2. **建立正式 SSH 管理连接。** 脚本回传本机持久身份、可达地址、端口和 SSH 主机公钥。Controller 用专用身份重新连一次 SSH，验证服务端主机公钥和账户的实际管理权限。正式身份验证成功后，首次连接凭据退出接入流程。
3. **采集并固化。** Controller 通过固定的系统探测读取 OS 版本、CPU 和架构、逻辑核心数、内存、磁盘、网络地址及已安装的虚拟化或容器后端。在 Inventory 固化带采集时间的首份快照。UI 依次显示「等待首次连接」「初始化 SSH」「验证与采集」「已纳管」。失败显示对应阶段，重试继续同一条记录。后端资格和可分配容量继续走已有流程。

生成的脚本自带登记地址和一次性凭证，执行时只接收可选主机名。下载不会消耗邀请。脚本可在未安装 Hitchlet 或 Node 的主机运行，完成后退出。

命令示意，地址和邀请由 Controller 填充。

```sh
curl -fsS "https://hitchlet.example/join/<invite>/RegisterMachine.sh" -o RegisterMachine.sh && sudo sh ./RegisterMachine.sh "MachineName"
```

```bat
curl.exe -fsS "https://hitchlet.example/join/<invite>/RegisterMachine.cmd" -o RegisterMachine.cmd && RegisterMachine.cmd "MachineName"
```

接入明确验证两个方向。目标机能经 HTTPS 到 Controller，Controller 也要能从实际执行 SSH 的网络位置到目标机。优先使用同内网或已有 VPN 的管理地址。仅有目标机到 Controller 的出站路径时，记录已关联与 SSH 不可达两项事实。

Controller 首次 SSH 登录、权限验证和库存采集成功后，主机即已纳管。注册脚本完成后退出，后续管理和事实刷新复用系统 SSH 服务。目标机无需安装 Hitchlet Agent、运行额外的常驻进程或上报心跳。「已纳管」表示接入已经完成，当前可达性根据最近一次实际 SSH 检查显示。

Inventory 维护主机关联与事实，SSH 适配器校验并采集，Controller 装配现有能力及登记流程。邀请凭证与长期 SSH 身份各走各自的生命周期。邀请兑换、网络超时重试和刷新均应定位同一主机，不重复建记录。

用两台隔离主机验收两个入口。没有 OpenSSH Server 的 Windows 走目标机一行命令，已配置 SSH 的测试主机走 Controller 代执行。两条路径都验证专用账户登录和实际权限、库存固化、原身份下的重试，以及脚本退出后仍可重新采集。之后补 Linux 和 macOS 的系统接入实测，并验证出站成功但回连失败时的进度，以及纳管与可分配的状态独立。库存登记的 Simulator 结果只验证现有表单。参照[Windows OpenSSH 安装](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse)、[Ubuntu OpenSSH 安装](https://ubuntu.com/os/docs/latest/how-to/security/ssh/openssh-server/)和[macOS 远程登录](https://support.apple.com/guide/mac-help/allow-a-remote-computer-to-access-your-mac-mchlp1066/mac)。

## 候选启用与虚拟机验收

隔离 Controller 使用独立 SQLite 和三项配置。目标机通过信任的 HTTPS 地址下载脚本，Controller 使用通过目标机 SSH 白名单的来源地址回连。

- \`HITCHLET_ENROLLMENT_ORIGIN\` 为目标机可访问的 Controller HTTPS origin。
- \`HITCHLET_ENROLLMENT_SSH_SOURCE\` 为目标机所见的 Controller SSH 来源 IPv4 地址。
- \`HITCHLET_SECRET_KEY_FILE\` 使用已有的 Controller 加密秘密存储接入方式。

Controller 代执行需要现有 SSH 地址和端口、主机指纹，以及拥有目标机管理员权限的密码或密钥。目标机执行需要本地管理员权限，若尚无 SSH 服务，还需要可用的系统组件源。邀请过期后从原记录重发，已写入的专用 SSH 身份保持一致。设备纳管后打开拓扑中该主机的右栏可查看库存，并通过「重新采集」按需验证 SSH 与刷新事实。

## 私有云从 OS 节点部署引擎与创建环境

### 用户入口和拓扑

管理员在「私有云」里选中目标设备或已纳管的基础设施虚拟机。右栏显示当前 OS、架构、管理连接、已验真的引擎和可用容量。当前节点就是部署目标。右栏用「添加运行引擎」部署或接管引擎，用「创建 Docker 容器」「创建虚拟机」选择 Provider、镜像、网络和容量。在创建环境时缺少引擎，可以一次提交，由控制器先部署或接管引擎，再创建环境。用户在原面板看进度，刷新后能回到同一操作。可选 Provider 来自控制器的已装配能力和目标主机事实。

拓扑按照以下可见关系呈现。

```text
私有云
└─ Ubuntu · AMD64
   ├─ Docker Engine
   │  └─ Docker 容器
   └─ Virtual Machine · Linux / AMD64
      └─ Docker Engine（该虚拟机单独纳管且验真后）
```

上图是节点类型示意。实际虚拟机架构由所选 Provider 与镜像共同约束。OS 展开后直接显示已经验真的 Docker Engine，以及实际创建并验证的 Virtual Machine。虚拟机卡片显示自己的 OS、架构和供给它的虚拟化 Provider。只部署虚拟化引擎时，右栏先显示引擎就绪和「创建虚拟机」。创建操作的计划、安装中和失败状态在右栏查看。展示用的父子边来自后端的宿主、运行节点、容量池和分配关联。完整容量及执行依赖仍可从右栏查看，原资源链接继续定位各自的详情。

「后端与节点」保留全局状态、连接修订和排障。接管既有引擎与部署新引擎统一走目标 OS 右栏的同一个用例。公有云暂缓。

### 领域语言

- **DockerEngine** 是 OS 上承载容器分配的引擎。Docker Engine 的原生身份和已验证管理连接由 Inventory 持有。同一个 Docker Engine 可通过主机纳管 SSH 直连或通过 Portainer 管理。
- **VirtualMachineEngine** 是 OS 上承载 VM 分配的虚拟化引擎。Hyper-V、Tart 与未来的 KVM Provider 分别提供同一领域能力的实现。**VirtualMachine** 是通过引擎交付的环境，有自己的代次、OS、架构和容量，可以进一步成为独立管理目标。
- **引擎部署**是针对已纳管 OS 目标的可恢复操作。引擎当前绑定、连接验真和可接单分别从 Inventory 与 Capacity 读取。容器或 VM 的交付和归还仍归 Environment 与 Ticket。领域以这些状态裁决动作，数据库适配器保存事实，Provider 提供原生证据。
- 已接通现有绑定投影、Ubuntu Docker 部署与接管、原操作读回、按原生身份登记，以及 OS 下的目标节点申请入口。KVM 和其他虚拟化引擎的自动安装由各自的 Provider 后续接入。

### 模块职责和依赖

| 模块                                                                                    | 持有的状态、规则和公开协作边界                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@hitchlet/contracts`                                                                   | 定义物理 OS 与基础设施 VM 的目标身份、Provider 选项、部署命令、进度回执及拓扑字段。管理员命令以目标 ID 发起，使用共享 schema 和 OpenAPI。跨模块引擎接口只交换目标、能力、部署意图和原生证据。                                                                                       |
| `@hitchlet/inventory`                                                                   | 增加主机引擎部署用例。负责目标匹配、部署状态、结果验真后的引擎绑定和已有引擎复用。沿用 Inventory 的运行时身份、连接修订、节点登记与资格规则。用例依赖自己的持久化端口和通过构造注入的 Provider。                                                                                    |
| 各 `provider-*` 包                                                                      | 各 Provider 实现兼容性和只读探测、部署或接管、原生读回。安装步骤、支持的系统、实际管理通路及平台差异由提供方持有。Linux Docker 的部署实现优先使用登记后的 SSH 直连，复用现有资格和容器驱动。Portainer 仍可接入同一个原生引擎。Hyper-V、Tart 和 Linux 虚拟化各自实现自己的部署能力。 |
| `@hitchlet/provider-ssh`                                                                | 复用纳管后专用 SSH 身份、已绑定的地址和主机公钥，提供针对目标的传输。命令来自对应 Provider 的固定实现，由控制器传递经校验的参数。凭据通过现有加密存储的引用取得。                                                                                                                   |
| `@hitchlet/capacity`、`@hitchlet/environments`、`@hitchlet/tickets`、`@hitchlet/leases` | Capacity 决定共享预算与父子额度。Environment 持有环境技术交付和归还证据。Ticket 持有现有申请契约，Lease 持有使用权。容器和可租 VM 复用这些生命周期与现有 `ExecutionPort`。基础设施 VM 复用受控基础设施环境交付路径及其父子容量规则。                                                |
| `@hitchlet/sqlite`                                                                      | 实现部署用例的持久化端口、锁内身份及版本复核、原子提交和拓扑查询。复用主机、引擎原生身份、连接修订、节点、容量池与操作账本。                                                                                                                                                        |
| `@hitchlet/backend`、SDK、GUI                                                           | Backend 在装配处注册实际可用的 Provider，并协调部署完成后的环境申请。HTTP 沿用管理员鉴权及恢复协议。SDK 暴露部署选项、发起、查询和原操作恢复。GUI 通过 SDK 提交选定的目标与 Provider，显示进度和已提交的拓扑事实。                                                                  |

引擎部署与环境交付有不同接口。引擎接口按实际用例提供三项能力。

1. **检查目标**。根据 OS、架构、发行版、管理权限和需要的硬件能力返回能部署、能接管或不可用的具体原因。发现已装包或存在 `/dev/kvm` 只作为候选事实。
2. **部署或接管引擎**。执行冻结的目标和部署意图，返回可恢复的运行时标识，以及是否还需等待连通或重启。不同 Provider 可以通过各自的固定步骤完成。
3. **查实引擎与连接**。读回同一目标的引擎原生 ID、版本、管理通路和能力证据，供 Inventory 绑定并准入。日后的容器或 VM 创建继续调用现有 `ExecutionPort`。

Provider 只提供原生事实，库之间只用包的公开导出，业务包可使用存储替身独立测试。计划沿用当前的 Foundation 事件和恢复机制。前端不做厂商判断，SQLite 不做业务裁决。实现遵循 README 的模块边界及 AGENTS.md 的 Foundation TypeScript、JSDoc 和定向测试规范。

### 目标绑定、事务和恢复

- 物理目标解析到已验证的主机关联。基础设施虚拟机目标解析到自己的分配、代次、访客身份和独立管理连接。宿主的 SSH 身份不可回退为访客连接。访客缺少已绑定管理通路时，右栏明确显示缺项。当前任意租客工作负载的内部安装仍由其使用方管理。
- 操作先入账，记录目标、代次或主机身份、Provider、所选配置摘要与原操作 ID。并发提交命中同一部署时返回原操作。外部安装在事务外进行。断线或控制器重启后先探测并找回已有引擎，再继续必要步骤。引擎原生身份已属于别的宿主时报告冲突。
- 原生验真后，用一次短事务重新核对目标和版本，提交运行时绑定、连接修订、节点及容量归属，再发出已提交的库存变化。先区分「引擎已绑定」和「具备接单资格」。现有资格规则决定何时允许环境申请。适配器和模拟结果只写各自被核实的事实。
- 物理机上的引擎引用同一个物理根池。基础设施 VM 上的引擎走该 VM 的子池，受已记账的父额度约束。新引擎接管流程复用登记校验，需要扩展现有人工登记限定时，由 Inventory 定义支持纳管主机的合法动作，SQLite 执行版本复核。
- 「同时创建环境」保存下一步的原命令身份。引擎就绪后，在锁定的机器和运行节点上提交同一环境申请。同一提交重放时返回原 Ticket，新的环境申请复用引擎并创建自己的 Ticket。租用路径复用 `allowedMachineIds` 和 `allowedNodeIds`，原 Ticket 的申请、首用、归还和 Foundation 结算继续沿用现有事务。环境失败可从原操作重试，已就绪的共享引擎仍可用于后续工作。归还容器或 VM 释放该分配的容量。引擎退役是独立运维动作，需按现有依赖检查处理仍在使用的环境。

### 实施顺序与验收

1. **契约、右栏和恢复。** 先锁定目标引用、Provider 能力和操作回执，把发起及恢复接入真实的 GUI、SDK 和控制器入口。使用两个不同的纳管目标验证部署作用于选中的主机，验证平台不匹配、合并并发操作、刷新读回原操作、断线后检查原生结果以及冲突时的原子回滚。验证展开树、详情和旧链接。
2. **Ubuntu 与 Docker 实机。** 用一台获准的隔离 Ubuntu 主机，初始无 Docker。登记主机后在该 OS 右栏提交一次，使用 Provider 安装 Docker 并通过已登记的 SSH 身份读取本机 Engine，自动建立已验证管理连接。通过现有资格和容量路径创建实际容器，验证容器运行、可用与归还后容量恢复。再用同一目标重复提交及重启控制器，验证引擎和原申请均无重复。用一台已有 Docker 的隔离目标验证接管且原有容器继续运行。保留操作 ID、原生引擎 ID、拓扑截图、环境与 Ticket 回执及容量前后读回。
3. **虚拟化与嵌套链路。** 先把已有 Windows Hyper-V 连到相同右栏，验证接管现有 Hyper-V，完成实际创建 Ubuntu VM、OS 节点展开显示 Virtual Machine、访客绑定以及访客 Docker Engine 部署或接管。对确实需要重启的 Hyper-V 安装用获准的隔离目标验证，重启后恢复原操作并重新收集能力证据。沿用已有「Windows → Hyper-V Ubuntu → Docker → TurboCli」隔离联验，检查同一条父子容量链与逐级归还。随后接入 macOS Tart；Ubuntu 上的 VM 路径须补 Linux 虚拟化 Provider 并用有虚拟化能力的隔离主机验证。各平台根据自己的真实验收状态在选项中展示。
4. **边界复审。** 核对工作区包的 exports、自动接入时的真实调用链、数据库事务和角色权限。按模块跑定向测试，再跑受影响的 GUI、SDK 和真实 Provider 场景。实机输出只公开脱敏结果，安装、就绪、部署环境和归还以各自证据验收。

### 当前支持的部署方式

Ubuntu 的 Docker 部署复用主机纳管的专用 SSH 身份，使用系统包源安装 `docker.io`，并从本机 Docker Unix socket 查实 Engine。已经运行的 Engine 直接接管。部署回执保存在现有操作账本。控制器重启后，可从同一主机右栏继续原操作，重新观察实际 Engine。

若 Controller 已有对应 Engine 的验证连接，会按原生 ID 关联。新登记优先通过主机纳管的 SSH 会话连接 Docker Unix socket，无需开启 Docker TCP 监听。可选的共享 Portainer 由 `HITCHLET_ENGINE_PORTAINER_ORIGIN` 与 `HITCHLET_ENGINE_PORTAINER_SECRET_REF` 提供已有管理通路。它须读回同一个原生 Engine ID，才可作为直连失败时的备选。

容器、镜像缓存、镜像发布验证和节点巡检复用同一原生 Docker 接口。Inventory 复用原生 Engine 身份、节点和容量池。当前持久化的 Docker 执行族仍沿用 `portainer` 标识，SSH 作为连接修订的一种实现。切换连接类型时，旧分配仍按其冻结修订执行和清理。同一类型的凭据轮换仍沿用当前已激活修订。引擎登记和运行资格分别处理，能力报告继续绑定当前连接修订，宿主机 Runtime Agent 仍提供存储、工具包和网络能力。

`IVirtualMachine` 表达一个已分配的虚拟机、原生身份和最近观察状态，由 Environment 包的 `VirtualMachine` 实现。`IVirtualMachineProvider` 沿用 `ExecutionPort`。已接入的 Hyper-V 与 Tart 在回收时使用同一虚拟机所有权检查，并继续通过各自的原生 Runtime 取证。已登记的虚拟化引擎可以打开锁定到该节点的 VM 申请。新装 Hyper-V、Tart 和 KVM/libvirt 接入各有独立的后续范围。
