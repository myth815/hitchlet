# Hyper-V 管理与 Windows guest 初始化接线

2026-11-04。本批是在已有内部 Hyper-V native/runtime/provider 上接通正常管理、发布和租客生命周期的源码交付。**所有新增 guest/VM 证据均为 Studio 上的受控替身，不是 Windows VM 实测。** Windows 宿主已按单独授权启用 Hyper-V、正常重启，Get-VM 可用；没有创建 guest，也没有发布真实可租 Hyper-V 能力。

## Windows 管理解释器

Windows 设备代理和 Hyper-V Runtime 使用 PowerShell 7.6 LTS。标准安装位于 `%ProgramFiles%\PowerShell\7\pwsh.exe`。由管理员安装到独立目录时，将 `HITCHLET_PWSH_PATH` 设为该服务进程可读的绝对路径。来宾使用标准安装位置，受管 Windows SSH 主机和 Windows 来宾的系统 `PATH` 须可找到 `pwsh.exe`，SSH 保留 Windows 原有的登录 shell。新的最小 Win11 母盘已按此布局制作，旧镜像须先补齐 PowerShell 7 再用于新版 Runtime。 [微软安装说明](https://learn.microsoft.com/en-us/powershell/scripting/install/installing-powershell-on-windows)

PowerShell Direct 通过 Windows 的 VMBus 服务确认本次分配的来宾和管理员身份。Runtime 在该身份下启动来宾的 `pwsh.exe`，首次绑定、预热领取和交互账户配置共用这个入口。租约参数经来宾进程管道传递，现有 PowerShell Direct 会话和凭据生命周期保持适用。 [PowerShell Direct](https://learn.microsoft.com/en-us/virtualization/hyper-v-on-windows/user-guide/powershell-direct)

## 已有通用接口，不要求消费者选择宿主

消费者沿用 `acquire`：`kind=vm`、`guestOs=windows`、`allowedArchitectures=[amd64]`、CPU/内存及已发布镜像版本。宿主 OS 与 guest OS 分开；provider、node、machine 不必由租客指定。内部 `registered` 组合增加 Hyper-V，显式 Docker/Tart 单后端设置不变，仍只匹配已登记、已资格通过的节点。没有新的插件框架。

实际交付继续使用 placement 的 provider/architecture/guestOs、SSH 端点与 API 指纹、现有加密材料存储；claim 和 renew 仍先 pending 再 confirmed。结果不确定复用原 Ticket，不重开票；回收查实前保留 Claim。

本批发现并修复两处真实接线遗漏：

- native VM GUID 是资源 ID，创建意图使用稳定的 allocation 名称。资源回执补 `nativeName` 对应既有 journal 字段，保留 GUID 和 owner；否则创建效果一直 unknown。这里的名称是 journal 关联键，不冒充 Hyper-V 显示名。
- claim/renew 决策与 access 的旧模式筛选未包含 Hyper-V。补齐服务及 renewal 存储筛选，复用既有材料、期限与所有者检查。

## 正常管理接线

- `POST /v1/provider-connections` 接受 `backendKind=hyperv`；SDK `inventory.discoverHyperV`。使用已有 Runtime mTLS/token 的受保护引用读取固定 host facts，不调用 Docker 探针。相同 native namespace 去重。
- 人工库存登记 Windows/amd64 宿主及其独立容量池；注册节点初始 disabled。`PUT /v1/nodes/:id/hyperv-runtime-config` / SDK `configureHyperVRuntime` 绑定原 Runtime 身份和既有 switch 名称。
- 设备安装的 Hyper-V 使用已验真的 `device://` 连接。配置节点时填写交换机和管理网络策略，沿用设备通道读取 Runtime facts，可省略 `runtimeAgent`。HTTP 连接仍需完整的 Runtime 配置和凭据。托管安装默认开启接单，实际分配依赖能力验证及镜像发布。
- 原 capability attestation 入口接受 Hyper-V：精确 namespace、Hyper-V 版本、模板摘要及 resourceLimits/sshBootstrap/cleanupRecovery 三项实际报告。提交时核对节点版本和当前连接修订。正常观察刷新对比当前 host/模板/预算，不延长原资格寿命。
- 草稿、image validation、清理和 publish 沿同一账本执行；新申请要求当前模板可用，清理只要求原精确 Allocation/Operation、身份和有效认证，不因停止新申请或模板消失而丢掉原回收责任。
- 正式 server 已接 `EXECUTION_MODE=hyperv` 和 `registered` 的 Runtime resolver、共享 worker、lease/access、后台观察/恢复与 cleanup lane。源码可用不等于已在 Windows 安装服务。
- 管理 GUI 可读 Hyper-V facts，显示版本/宿主架构/模板数；本批没有新增完整的 Hyper-V 初始化表单，操作入口为正常 API/SDK。

## 模板是完整导出，不只是 vmcx 文件摘要

Runtime `--seal-template descriptor.json` 为一个**停止且自包含的导出**建立本地记录。descriptor 示例（不是已经存在的模板）：

```json
{
  "name": "windows-dev-amd64",
  "exportRoot": "E:\\HitchletTemplates\\windows-dev-amd64",
  "configRelativePath": "Virtual Machines\\template.vmcx",
  "guestOs": "windows",
  "generation": 2
}
```

显式 seal 时流式计算目录内所有普通文件的 SHA/大小，包括 VHDX；逻辑模板名、guest OS/arch/generation 和文件清单共同形成制品摘要。状态落在 Runtime stateDirectory/templates。facts 检查 namespace、根目录身份、清单/文件元数据及配置摘要一致性；文件变化或导出不可用就不报告该模板，不自动重新 seal，不在每次申请时重新读完整虚拟磁盘。

采集 Windows 模板时检查关机状态、快照和每块 VHDX。租赁前再次检查父盘为固定或动态的独立 VHDX。准备者须使用停止、自包含的完整导出，不能把带外部依赖的配置封装当完整镜像。真实 NTFS identity、导出/导入和模板初次 seal 尚未实测。Linux/amd64 模板类型可表达，但下面的内置初始化渠道仅 Windows/amd64，因此不能凭类型登记 Linux 可租能力。

## 跨站复用 Hyper-V 模板

使用同版的 Windows Device 和 Hyper-V Runtime。设备已安装的 Runtime 会沿用原有版本，更新 Device 时需单独核对 Runtime 是否支持 `--inspect-template`。先关机并完成自包含导出，再用上面的 descriptor 指向整个导出目录。跨站导出包只包含一个 VM 配置文件（`.vmcx`），以便在不同宿主上确定同一配置。Ubuntu 的 `guestOs` 填 `linux`，Windows 11 填 `windows`。母盘应预先完成来宾初始化，清理临时密钥，保留每个克隆首次启动生成独立身份的配置。

1. 在源宿主执行 `hitchlet template pack descriptor.json ubuntu-amd64.tar`。需要压缩时将输出名改为 `ubuntu-amd64.tar.gz`。命令输出模板摘要，包内保留相对目录、配置和磁盘。
2. 在「源管理 → 发布制品」选择 VM 模板和 x86-64，填写对应系统、仓库、版本和名称，上传完整包。通过「下载模板」取回同一制品。独立仓库可用原文件和同一发布信息重新发布。
3. 把文件复制到目标宿主，执行 `hitchlet template import ubuntu-amd64.tar`。Runtime 重新计算文件摘要并核对源摘要，再绑定当地命名空间。同名目录或登记已存在时停止，保留原模板。
4. 按当地引擎配置完成来宾能力验证和镜像发布。Windows 租约为各个模板母盘创建独立差分子盘。复制导入使用同虚拟容量的空动态占位盘，保留来宾配置并生成新 VM GUID。VM 处于关机状态时替换原槽位的占位盘，查证每个子盘的父链，再清理占位盘并开机。Linux 模板沿用完整复制导入。目标宿主需具备兼容的 Hyper-V 配置版本、网络和来宾初始化条件。

OCI 清单摘要、文件层摘要和 Runtime 模板摘要各自标识不同内容。跨站复制只需要完整模板包。每个站点分别维护设备身份、运行配置、凭据和租约。

## 发布 Windows 模板与独立工具 VHDX

模板作者选择 AI Build Tools、Visual Studio 或 Rider。将系统、项目工作区和用户资料分别配置在源 VM 的独立 VHDX，例如让租客使用单独数据盘上的 `W:\Workspace`，将用户资料放在另一块数据盘。每块随模板导出的盘在租约中各有独立差分子盘。预留来宾盘符 `U:` 给工具卷。使用差分工具盘时，为它预留 SCSI 控制器 0 的 LUN 63，并保持该 LUN 在来宾中唯一。采集前分离工具 VHDX，弹出安装介质、合并检查点并关闭 VM。

1. 源宿主运行 `hitchlet template capture <VM-GUID> windows-dev windows-dev.tar`。归档所在卷需同时容纳一次源 VM 导出和归档。命令结束后清理临时导出，并输出完整模板摘要。通过「源管理 → 发布制品」或 SDK `artifactSources.publish` 发布为 `vm-template`。目标宿主下载后执行 `hitchlet template import windows-dev.tar`，再按常规验证流程发布租用镜像。导入自动将当地副本封成只读。直接登记手工导出时先将自有导出副本的 VHDX 设为只读。
2. 将已卸载的独立 VHDX 在同一入口发布为 Windows/amd64 的 `tool-pack`，使用固定版本。工具卷使用一个 GPT 基本数据分区及 NTFS。展开目录行的「宿主预热」，在目标宿主运行 `hitchlet tool prewarm <registry-origin> <repository> <manifest-digest> [credential-json-file]`。私有源可使用宿主可读的凭据文件。OCI 读取支持匿名、Basic 和受限 Bearer。命令返回**盘层摘要**，与 GUI 的「租约工具盘摘要」一致。
3. 宿主在 `stateDirectory/tool-disks-state` 私有目录流式下载，核对声明、长度、SHA-256 和原生 VHDX 类型。固定盘和动态盘均须自包含。封存路径为 `stateDirectory/tool-disks/<sha256-hex>/disk.vhdx`。暂存与封存目录位于同一卷。正常热租复核封存文件身份，跳过下载与全盘重算。
4. 在 Windows VM 申请表单的「Windows 工具 VHDX」选择模式、填写盘层摘要。SDK 对应字段为 `resources.toolDisk`。依赖预置 Junction 时可传 `workspaceJunctions`，每项为相对来宾 `U:` 的目录。举例，母盘预置了 `U:\Lyra\Saved` 指向 `W:\Workspace\Lyra\Saved`。

```json
{
  "toolDisk": {
    "digest": "sha256:<盘层的64位小写十六进制摘要>",
    "mode": "read_only",
    "workspaceJunctions": ["Lyra\\Saved"]
  }
}
```

| 模式           | 来宾工具卷 `U:`                                                                                                                   | 写入归属                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `read_only`    | 宿主 SMB 共享提供封存的 VHDX 文件。来宾通过 UNC 执行 `Mount-DiskImage -Access ReadOnly`，再将镜像中的 NTFS 分区挂到来宾本地盘符。 | 普通工具文件保持只读。经预置目录 Junction 写入的内容落在本租约的工作区子盘。 |
| `differencing` | 宿主按同一母盘创建租约目录的 `tool.vhdx`，接到 SCSI 0 的 LUN 63，核对父链后交付。此模式无需 SMB。                                 | 工具卷的普通写入落在本租约的差分子盘。                                       |

严格只读模式使用宿主已有的 `HitchletToolDisks` SMB 共享。共享须指向 `stateDirectory/tool-disks`，共享允许项须为 Read。缓存根的 NTFS 权限须允许预定读取身份访问。来宾须能解析宿主计算机名，并在实际挂载上下文读取该共享。请将同一共享内的制品限定在该身份有权读取的范围。节点观察分别记录封存盘和只读共享，调度按请求模式匹配。热租跳过下载，但应用读取镜像块仍经过 SMB，吞吐和启动时间取决于实际网络。[Microsoft 的 UNC VHDX 只读挂载示例](https://learn.microsoft.com/en-us/azure/virtual-desktop/app-attach-test-msix-packages#mount-a-disk-image)

Junction 的目标在**来宾 NTFS** 中解析。模板提供租客可写的 `W:\Workspace`，Runtime 验证它位于本机独立工作区盘。交付时，普通租客账号逐个检查声明的 Junction 及其目标，补齐工作区子目录，经 `U:` 创建、改名和删除随机小文件，同时经 `W:` 对读。后续巡检只核工具卷与目标可用性。制盘时预置 Junction，租约申请不遍历整个 UE 工程。需要覆盖普通工具文件时可选差分盘。[Microsoft 的 NTFS Junction 说明](https://learn.microsoft.com/en-us/windows/win32/fileio/hard-links-and-junctions)

控制器先将上传字节流落到临时目录，再交给 Registry。按 VHDX 的**实际文件大小**为临时目录、Registry、宿主分别预留空间。Registry 和代理的单层上限仍然适用。Hyper-V 的 Runtime 与 VM 工作进程须能读取所用母盘。

宿主管理员负责保护模板、工具盘及封存记录，租客只可写各自的子盘与工作区。Windows 在附加子盘时可能更新只读 VHDX 的变更时间（ctime）。热租核对只读属性、设备号、文件号、长度和内容修改时间（mtime），仅 ctime 变化时继续共享。模板显式检查会重新计算摘要，工具盘重新预热时会对变更的封存记录复核内容。修改母盘应制备并发布新版本。若宿主直接改写文件又恢复 mtime，热租无法识别这种修改。

来宾自行重启后，如丢失工具卷挂载，原租约完整性记录为未确认。实例的 restart 或已关机时的 wake 可重新核对原 VM、SSH 主机密钥和工具卷。归还只删除所有权已查实的 VM 与租约目录。清理结果未查实时，原租约继续承担回收责任。

### Windows 实机验收

在测试宿主用相同模板和预热摘要同时申请两张票，记录缓存命中后从申请到 SSH 就绪的用时、导入读取量和租约目录新增的实际占用，核对导入只复制空占位盘。对严格只读模式，租客 A 经预置 Junction 写一个随机标记，从 A 的 `W:\Workspace` 对读，在租客 B 中核实缺席。验证普通 `U:` 工具文件拒绝写入。对差分模式，分别写入两个工具卷并确认互不影响。归还后核查 VM GUID、租约子盘和 Claim 均已消失，比较测试前后母盘的 SHA-256。全盘比较只用于这次实机验收。Studio 上的受控测试覆盖 SDK、GUI、缓存和租约路径。原生 Hyper-V、双来宾 SMB、实际 4 TB 传输、UE 编译及 PIE 均须在 Windows 实机验收。

## Windows 首次启动与租客身份

新建 Windows 模板使用完整关机的 Gen2 amd64 导出。封存前运行 Sysprep /generalize /oobe /shutdown，保留 Windows OpenSSH、停止的专用 sshd、入站规则及服务配置路径 `C:\ProgramData\Hitchlet\sshd_config`。移除旧的租客授权、主机密钥及临时安装应答。系统盘封存为只读 VHDX。模板上无需预置账户或密码。

- 默认 Runtime 在 VM 关机状态下先查实系统差分盘归属，再挂载该子盘。使用 Windows Setup 的 [UserAccounts](https://learn.microsoft.com/en-us/windows-hardware/customize/desktop/unattend/microsoft-windows-shell-setup-useraccounts-localaccounts-localaccount) 初始化本机管理员 `HitchletBoot` 及普通用户 `workspace`。首次启动应答只放在对应子盘上。应答文件中的口令编码可逆，宿主应保护租约目录及其备份。
- Runtime 用本机服务身份的 DPAPI 保存该 allocation 的管理员凭据。可通过同一资源归属记录在重启后继续使用。PowerShell Direct 确认 Windows Setup 已建立账户后清理应答，再沿用既有 SSH 初始化、指纹与回执检查。SSH 就绪仅证明远程执行通路已建立。某些 Windows 版本会在首次交互登录时继续显示地区、许可条款等 OOBE 页面。租客只使用 `workspace`，交互密码由现有控制台凭据接口按需签发。
- 归还时按原 VM ID 和工作目录删除该子盘及对应凭据，确认缺席后释放容量。宿主对本地模板或工作目录的访问由宿主管理员负责。

已预置账号的专用模板继续使用运行时的显式 `guestBootstrap` 配置，指定原有 DPAPI 文件。此方式要求镜像已具有 `workspace` 用户，且 Runtime 进程能以该凭据经 PowerShell Direct 连接来宾。该配置仅适用于明确准备的模板。

## 网络、存储和剩余实际条件

本接线仅使用已有 Hyper-V switch 的可信 NAT：不创建 switch、不改宿主防火墙/路由、没有强网络隔离或 IPv6 关闭承诺，也没有 NAT 网络回收回执门槛。Docker 原有行为不变。VM 独立、身份、容量预留、租约与销毁查实保留；共享存储挂载、required scratch/RDP 不在本适配器首批支持范围。

下一次真实验收需要：选定合法、自包含的 Windows/amd64 模板；准备账号/OpenSSH/上述 guest 身份；把本 Runtime 与已有控制面按正常认证配置部署；在原 switch 验证 Studio 到 guest SSH（远端 Default Switch 使用下述内部转接）。模板下载/许可接受、新持久认证和具体 guest 网络准备尚未实施，不能只因 Hyper-V 已启用就自动执行。

只需先走一张专属票：正常资格/发布 → 按需求申请 → 取实际环境与 SSH → 一条固定消费者测试 → confirmed renew → 保存小结果 → release → GUID/目录缺席与 Claim 归零。Tart macOS/Linux ARM 和 Docker 的既有实机证据继续有效，不重复执行。控制面离线不保证租约严格到期强停，恢复后仍按同一资源身份协调回收。

## 本批验证与复审

Controller 受控管理测试从发现/namespace 去重、disabled 注册、正常资格、观察退化/恢复、验证清理、发布证明到普通租客申请全链执行。租客不指定 node/provider，重放同一幂等申请仅返回原票；实际回执为 Windows/amd64，claim/renew confirmed、读取临时 SSH 材料、release/cleanup complete、Claim0。Runtime/SSH 均为明确标注的替身。

相邻回归覆盖 Hyper-V native/runtime/SSH、真实本机 mTLS 传输、Tart 恢复和注册路由兼容。模板测试证明虚拟磁盘字节变化影响摘要、拒绝链接并不报告坏记录；不冒充 Windows 原生 seal 验证。新增 PowerShell 资产没有传到 Windows 执行或解析，没有重试历史被拒的源文件检查。

最终本地检查：Controller 58 项（含共享租约后台）、Runtime 43 项、GUI 管理 10 项、既有状态入口 10 项全部通过；另选跑现有 Tart VM 两模式及环境选择 5 项，其他 62 项未重复运行。contracts/SDK 标准构建与来源记录、controller/runtime TypeScript、guest 资产复制、GUI TypeScript 均通过。有限复审同时订正了资格提交的连接修订 CAS 与 GUI facts 区分；没有新增真实系统动作。

## 远端 Default Switch SSH 端点（2026-11-04 源码增量）

Hyper-V guest 私网地址不等于 Studio 可达地址。operator 的 `runtimeProfile` 可选配置 `sshRelay`，复用 Windows 已有 SSH 通道：`host`、`port`（默认22）、`username`、`hostKeyFingerprint`，以及 `privateKeySecretRef` / `passwordSecretRef` 二选一的既有受保护引用。源码不读取 home-infrastructure 的私有配置，不创建身份或复制维护凭据；实际配置时须明确选择既有身份与有效认证引用。未设置时保留直接 guest IPv4:22 行为。

控制器在本机 `127.0.0.1` 分配临时端口，通过经过宿主指纹验证的 SSH `direct-tcpip` 转发到**该精确 VM 当前 IPv4:22**。租客公共接口不变：拿普通 host/port/账号、guest 指纹及原短期 guest 材料；原始 SSH 字节透传，guest 指纹校验、账号/OS/架构/可写目录探测仍端到端进行，宿主维护凭据不会交付租客。没有远端监听端口、命令执行、Softnet、交换机、DHCP 或防火墙修改。

这一首版端点供**控制器所在 Studio 本机的消费者**使用；127.0.0.1 不能冒充家庭其他机器可达的公共入口。若消费者移至别处，应另选可达部署方式，不把本机转接地址直接复用。

每个 installation/runtime/allocation/generation 只保留一条在途转接。原 VM/IP/认证引用不变则复用；guest IP 或引用变化会关闭旧连接和监听，重新核 SSH 后刷新端点。控制器重启或 SSH 断连后，由既有完整性观测重建转接；临时端口可能变化，健康证据确认后在同一事务中更新 operation 与 allocation 两份回执。消费者重连须重新调用 getAccess 获取当前端点，不能永久缓存端口。短暂断线保持 unknown，不声称已恢复；不会新建 VM 或替换 guest 密钥。

归还在精确 cleanup 授权解析后关闭本 allocation 转接及所有活动流；随后仍需实际 stop/destroy/absent 才能释放资源 Claim。控制器正常关闭及启动失败也清理内部转接。控制面离线严格到期强停依然 unsupported；本改动不是新增离线强停保证。

本增量只进行了假 SSH/假监听器、provider、SQLite 回执 CAS 及相邻 SSH 测试，没有创建真实隧道、部署节点、创建 VM 或重跑既有 Tart/Docker 实机验收。真实前置仍为合法自包含模板、guest 初始化、Runtime/mTLS 部署和一次 native SSH/租约/回收验收。

本增量有限复审核查了：正常/registered 组合的进程关闭路径、精确 owner 的归还、转发流同步销毁、断连时 forwardOut 竞态、身份/凭据引用轮换、端口更新的 release/controlVersion CAS，以及直接 guest:22 的旧路径兼容。最终 controller 50 项定向检查、contracts admin 6 项通过；contracts/controller 标准构建通过。没有重复全仓测试，也没有把该源码接线报告为真实 Windows 可租。

## 2026-11-05 实机状态更新

Windows amd64真实资格、正常验证/发布、唯一Ticket SSH/confirmed续租/结果保存和查实回收已完成。固定Vesta CLI的3项用例实际失败，临时服务和认证已清理；这取代本文前述历史“尚未实机”的状态，不改变其他未验范围。具体修复、运行版本、模板限制及消费者失败证据见 [Windows实机验收](HYPERV-WINDOWS-ACCEPTANCE-2026-11-05.md)。

## 平台托管的 Ubuntu 底座

使用自包含的停止态 Ubuntu amd64 导出包，交给 Hyper-V Runtime 的 `--seal-template`。模板需要按 Hyper-V 网卡驱动取得地址、启用 Hyper-V KVP 集成和本机 Docker 服务，并让克隆重新生成系统与 Docker Engine 身份。镜像配方使用 `hyperv-platform-ubuntu-v1`。操作者在节点 `runtimeProfile.infrastructureGuest` 绑定该模板的 `artifactRef`、管理 `username`、固定 SSH `hostPublicKey` 和 `privateKeySecretRef`。控制器通过同一个 `sshRelay` 访问来宾私网地址。

控制器使用现有 Hyper-V 持久操作创建、限额和启动来宾。就绪检查比对原生 BIOS UUID 与网卡 MAC，通过固定 SSH 探针读取 Ubuntu 本机 Unix socket 上的 Docker Engine ID，并复核当前 VM 和地址。这个 Engine ID 作为建立子池时的后端绑定依据。底座使用平台身份，容器租客通过各自子池与租约操作。
