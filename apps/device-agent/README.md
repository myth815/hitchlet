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
