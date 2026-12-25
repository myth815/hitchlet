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

通常在设备上运行 `hitchlet install --controller https://controller.example`（Unix 使用 sudo）。设备向 Controller 发起控制和数据 WebSocket，适用于 DHCP、NAT 和没有入站端口的设备。安装生成的 `device.json` 保存稳定的 `identity` 和 `credential`，地址变更后沿用同一登记。

对 Controller 能直接访问的设备，在设备上使用以下安装入口。证书应覆盖 Controller 访问的设备域名，证书和私钥由本机服务账户读取。

```sh
hitchlet install --controller https://controller.example \
  --listen 0.0.0.0:9443 --tls-cert /etc/hitchlet/device.crt --tls-key /etc/hitchlet/device.key
```

`--listen` 声明由 Controller 拨号。Controller 从 `HITCHLET_DEVICE_TARGETS_FILE` 指定的受保护 JSON 文件读取目标。在可读写该文件的管理环境中，把节点受保护的 `device.json` 中的 `identity` 和 `credential` 原样填入。每台监听节点一项，`origin` 填 Controller 实际可达的设备地址。限制配置文件读取权限。设备端的 `--controller` 仍指定原有制品下载来源。

```json
[
  {
    "identity": "<device.json 中的 identity>",
    "credential": "<device.json 中的 credential>",
    "origin": "https://device.example:9443"
  }
]
```

保存目标文件后重启 Controller。安装输出给出身份文件路径；同目录的 `listener.json` 保存绑定到该身份的监听选项。首次有效 hello 完成登记，管理端的设备清单、心跳与命令回执随后使用该登记。可达地址可以来自局域网、已有 NetBird/WireGuard 网络或反向代理。使用已有 TLS 代理时，可让设备以 `--listen 127.0.0.1:9443` 监听代理后端，代理转发 `/v1/devices/connect` 和 `/v1/devices/streams/*` 的 WebSocket 以及双向 Authorization 头。若显式选择 HTTP，承载网络负责传输保护。

每台节点的监听选项独立于宿主、VM 和资源父子关系。DNS 变更后重连会重新解析；使用新域名或端口时，更新对应 `origin` 并重启 Controller。地址不可达、凭据不匹配或证书无效时，该设备无法提供命令通道，Controller 每三秒重试。修正目标、证书信任或路由后使用同一身份恢复。切回节点拨号时，删除对应目标并重启 Controller，再用同一个 `--controller` 重跑安装并省略 `--listen`；安装保留设备身份。

### 本地验收

构建 `@hitchlet/backend` 及依赖，并在本目录执行 `go build -o /tmp/hitchlet-direction-agent .`。仓库根目录运行 `node apps/backend/test/device-direction.acceptance.mjs /tmp/hitchlet-direction-agent`。验收使用 Node 24、OpenSSL、临时证书与 SQLite，在回环地址启动实际的 `hitchlet agent --state` 进程，并执行只读桌面状态查询。
