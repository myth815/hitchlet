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

## 每台设备选择管理连接方向

主动部署优先使用已有 SSH 主机绑定。受信管理网络的部署可设置 `HITCHLET_DEVICE_SSH_TRUST_ON_FIRST_USE=true`，使首次连接在同一次登录中完成登记。Simulator 默认使用此方式。其他部署由部署侧提供已核验的主机记录。已知主机密钥变更时停止本次登录。被动登记由常驻服务首次上报，安装程序只读取本机登记结果。

「私有云 → 登记」的被动登记由节点下载程序并主动连接 Controller。主动登记由 Controller 通过 SSH 核对主机指纹，用 SFTP 上传程序并安装服务。节点需要可持续寻址的 IP 或域名，动态 IP 可配合 DDNS。默认 SSH 端口为 22，设备 WSS 端口为 9443。

主动登记使用 `install --installation-id <Controller 安装 ID> --listen <绑定地址:端口> --origin https://<节点地址:端口>`。节点在服务目录生成证书和私钥，Controller 经 SSH 读回设备声明并仅为该设备信任证书。SSH 结束后，Controller 直接建立 WSS 控制连接和按需数据流。引擎制品通过同一设备通道下发，节点校验大小和 SHA-256 后缓存。此方式无需节点访问 Controller 的下载地址。重复登记沿用同一安装 ID 和设备身份，证书或主机地址变更时重新通过 SSH 登记。

以下命令适用于在设备上直接安装或手工配置监听的场景。

通常在设备上运行 `hitchlet install --controller https://controller.example`（Unix 使用 sudo）。设备向 Controller 发起控制和数据 WebSocket，适用于 DHCP、NAT 和没有入站端口的设备。安装生成的 `device.json` 保存稳定的 `identity` 和 `credential`，地址变更后沿用同一登记。

对 Controller 能直接访问的设备，在设备上使用以下安装入口。证书应覆盖 Controller 访问的设备域名，证书和私钥由本机服务账户读取。

```sh
hitchlet install --controller https://controller.example \
  --listen 0.0.0.0:9443 --tls-cert /etc/hitchlet/device.crt --tls-key /etc/hitchlet/device.key
```

`--listen` 让该设备等待 Controller 连接。`--controller` 仍是原有制品源。安装保留 `device.json` 中的 Device ID 和凭据，并将本节点的监听选项写入同目录的 `listener.json`。在节点上导出声明时，填写 **Controller 看到的地址**。例如，端口经代理转发时使用代理的 HTTPS 地址。

```sh
umask 077
sudo /usr/local/lib/hitchlet/hitchlet connection --origin https://device.example:9443 > device-connection.json
```

Windows 使用管理员 PowerShell，在当前用户的私有目录中导出 UTF-8 JSON。

```powershell
& "$env:ProgramFiles\Hitchlet\hitchlet.exe" connection --origin https://device.example:9443 | Set-Content -Encoding UTF8 device-connection.json
```

在 Hitchlet 打开「私有云 → 登记 → 节点管理连接」，导入这份 JSON。文件含该设备的配对凭据，使用受保护的位置传递。首次认证握手完成后，设备清单会显示库存和最后上报时间。该面板也可只修改可达地址，保存后立即对同一 Device ID 重新连接。SDK 对应 `client.admin.inventory.saveDeviceConnection(declaration)` 和 `deviceConnections()`，读回及保存回执只显示方向、Device ID 和地址。

每个节点单独选择方向。可达地址可以来自局域网、现有 NetBird/WireGuard 网络或反向代理。已有 TLS 代理可以将 `/v1/devices/connect` 和 `/v1/devices/streams/*` 转发到设备的 `--listen 127.0.0.1:9443`，并保留请求和升级响应中的 `Authorization`。显式使用 HTTP 时，承载网络负责传输保护。

DNS 变更后，下一次拨号会重新解析。固定 IP 或端口变化时，在登记面板更新该节点的地址。地址、凭据或证书有误时，Controller 保留配置并退避重试，日志用 Device ID 标识目标。凭据填错时重新导入节点声明；证书或路由修复后自动重连。切回节点拨号时，用相同 `--controller` 和原状态目录重新运行 `install`，省略 `--listen`。常驻服务用登记凭据拨入后，Controller 自动撤销该 ID 的旧目标。管理员也可在面板中停止向指定节点拨号。目标存储暂时不可写时，入站服务先接管通道，之后的正常同步会重试撤销原地址。

首次由未知节点主动登记沿用配置了设备制品目录或显式目标文件的安装。已经登记或持有已配置节点配对凭据的设备也能拨入使用默认存储的 Controller。

默认目标文件为 `$DATA_DIR/.device-targets.json`。可用 `HITCHLET_DEVICE_TARGETS_FILE` 指定已有的 `[{ "identity": "...", "origin": "https://...", "credential": "..." }]` 文件。Controller 启动时读取它；管理入口原子替换同一路径，运行账户需要对所在私有目录有写权限。手工编辑该文件时先停 Controller，再启动使新配置生效。

### 本地验收

构建 `@hitchlet/backend` 及依赖，并在本目录执行 `go build -o /tmp/hitchlet-direction-agent .`。仓库根目录运行 `node apps/backend/test/device-direction.acceptance.mjs /tmp/hitchlet-direction-agent`。验收使用 Node 24、OpenSSL、临时证书与 SQLite，在回环地址启动实际的 `hitchlet agent --state` 进程，并执行只读桌面状态查询。
