# Hitchlet 设备与租客 CLI

`main.go` 组合命令和平台实现。设备在 `install` 时登记，`agent` 负责常驻服务。租客在当前租约内使用 `init` 和 `tool` 命令。

| 模块 | 运行职责 |
| --- | --- |
| [service](internal/service) | 安装、运行、清退和服务本地状态 |
| [agent](internal/agent)、[devicechannel](internal/devicechannel) | 登记与重连、设备状态上报、命令分派和控制流 |
| [host](internal/host)、[power](internal/power)、[desktop](internal/desktop) | 主机事实、登录及电源动作、桌面开通与撤权 |
| [docker](internal/docker)、[vm](internal/vm) | 平台引擎发现、安装、管理及退役 |
| [devicetools](internal/devicetools) | 设备侧工具制品安装和移除 |
| [tenant](internal/tenant) | 租客工作负载启动、工具挂载、执行和释放 |

在本目录执行 `go test ./...`。变更某个平台的引擎时，可先运行 `go test ./internal/agent ./internal/vm`，再使用对应平台的 `GOOS` 与 `GOARCH` 编译主入口。跨平台构建只能确认编译和链接，服务运行需在目标平台核实。

## 设备登记

在「私有云 → 登记」设置机器名并选择连接方向。两个入口都由同一个常驻服务上报库存、执行命令和接收内部信任更新。

- 被动登记适用于节点能访问 Hitchlet 的网络。复制目标平台的一条命令，在目标机以管理员权限运行。安装程序下载制品并启动服务，读取服务首次登记的结果。节点通过根入口取得内部信任材料，随后自行连接管理通道。
- 主动登记适用于 Hitchlet 能访问节点的网络。填写节点地址、SSH 登录信息和设备端口，点击「通过 SSH 登记」。同一会话完成平台识别、SFTP 上传、服务安装及签发材料交换。节点由固定 IP 或 DDNS 寻址，后续由 Hitchlet 建立 WSS 连接。引擎制品也经设备通道传输。已登记节点可在「节点管理连接」调整地址或停止拨号。

## 部署配置

Windows 登记自动复用 `HITCHLET_PWSH_PATH` 指定的解释器或标准目录中的 PowerShell 7。缺失时，安装程序按架构取得 PowerShell 7.6.11，校验微软发布的 SHA-256 后在设备私有工具目录解包。主动登记通过已有 SFTP 会话按需上传，被动登记从现有根地址下载。服务和子进程共享该解释器，反注册时清理设备自带的副本。

使用独立制品目录时，将对应的官方 ZIP 与 Windows 设备程序放在一起。AMD64 和 ARM64 的文件名分别为 `hitchlet-windows-amd64.exe.pwsh.zip` 和 `hitchlet-windows-arm64.exe.pwsh.zip`。Docker 构建自动包含两者。

根入口用于下载和首次被动登记。管理通道采用本次安装的内部 CA，Node 控制端沿用本地加密密钥库，Go 常驻服务在自身私有目录维护密钥和信任材料。证书提前续期，现有连接继续工作，新连接加载更新后的材料。退役时清理本机材料。

- 部署侧提供 HITCHLET_DEVICE_BIN_DIR。Hitchlet 默认自动创建安装级 CA。已有 HITCHLET_SECRET_KEY_FILE 时沿用原密钥库，否则在自己的私有数据目录初始化设备专用密钥库。
- 在根节点设置一次访问地址。被动登记使用这个地址下载及申请身份，由 Controller 用相同主机名和默认设备端口 9443 自动提供双向 WSS。主动登记由 Hitchlet 连接目标设备的同一默认端口，受信管理网络可启用 HITCHLET_DEVICE_SSH_TRUST_ON_FIRST_USE=true。Simulator 默认启用。已知主机身份变化时停止本次登录。
- 仅显式指定 HITCHLET_DEVICE_INSECURE_WS=true 时，被动登记才使用开发环境的直接 WS。设备管理默认启用 WSS，外部 HTTPS 入口继续提供下载和首次身份申请。

- 主动目标由 Controller 保存到 DATA_DIR/.device-targets.json，可通过 HITCHLET_DEVICE_TARGETS_FILE 指定位置。各目标保存可达地址、设备公钥绑定和 SSH 主机绑定。SDK 的 deviceConnections() 只返回地址及在线状态，saveDeviceConnection() 调整已登记节点的地址或停止拨号。

## 本机验收

构建 @hitchlet/backend、@hitchlet/sdk 及依赖。以下命令在 macOS ARM64 上构建 Go 常驻程序和隔离安装测试入口，并运行回环验收。SSH 服务、Logto 和 SQLite 使用本机夹具，安装测试回调代替系统服务管理器。

```sh
cd apps/device-agent
go build -o /tmp/hitchlet-direction-agent .
go test -c -o /tmp/hitchlet-direction-installer ./internal/service
cd ../..
HITCHLET_DEVICE_TEST_AGENT=/tmp/hitchlet-direction-agent HITCHLET_DEVICE_TEST_INSTALLER=/tmp/hitchlet-direction-installer pnpm --filter @hitchlet/backend exec vitest run test/device-direction.test.mjs
```
