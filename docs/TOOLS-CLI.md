# Hitchlet 工具命令与租约交付

## 启动程序

`hitchlet` 是随 Runtime 交付的 Go 可执行文件，源码和制品配方位于 [hitchlet-toolpacks](https://github.com/myth815/hitchlet-toolpacks/tree/main/tools/hitchlet)。Linux Docker 在启动容器前从受信任制品只读注入 CLI。macOS 和 Windows 受管模板通过各自的初始化入口交付对应的原生程序。CLI 在工作负载用户权限下运行，通过分配专用的本地端点请求 Runtime 执行操作。端点在服务侧绑定分配、代次和实际工作负载，调用方只传工具名和动作。

运行环境按工具实际执行的 OS、架构和 ABI 解析制品。Linux 复用只读 ext4，macOS 的只读 DMG 和 Windows 的只读 VHDX 使用各自的 Runtime 适配。制品解析使用配置的 Registry，分别冻结 OCI 清单摘要和磁盘层摘要。首轮 Linux Docker 验收可使用管理员预置且按磁盘摘要校验的制品。

OCI Image Index 的 `manifests[].platform.os` 与 `platform.architecture` 描述实际组合。标准镜像配置也提供 `os` 与 `architecture`。单独发布的 Hitchlet 工具包在自己的声明中沿用这两个字段。历史 ext4 工具包可识别为 Linux。Docker 与 VM 由部署选择挂载适配器。目录按发布版本聚合，并展示每个实际平台组合。 [OCI Image Index](https://github.com/opencontainers/image-spec/blob/main/image-index.md)

## 动作和状态

| 动作         | 成功时的状态       | 回执条件                                                                                 |
| ------------ | ------------------ | ---------------------------------------------------------------------------------------- |
| `prepare`    | `prepared`         | Registry 的目标制品已定位，磁盘层按摘要校验并入本机缓存。                                |
| `mount`      | `mounted`          | 当前代次的挂载命名空间读回只读绑定，命令入口按租约发布。调用时自动完成 `prepare`。       |
| 执行工具     | 工具退出或服务就绪 | 普通命令沿用退出码。VS Code 以连接和应用就绪为准，由 TurboCLI 管理进程。                 |
| `deactivate` | `inactive`         | 撤下受管命令入口。磁盘可以继续挂载，使用者由其启动方停止。再次 `mount` 可以恢复入口。    |
| `unmount`    | `unmounted`        | 先停用，再确认使用者退出，执行正常卸载并从原命名空间读回挂载已消失。缓存由节点独立管理。 |

创建容器时把租约的命令目录加入 Docker 配置的 PATH，使工作负载及后续 `docker exec` 都能取到同一个目录。`init` 同样给它启动的进程设置此路径。动态挂载更新该目录。每个版本单独拥有挂载记录，默认别名由租约选择。同名多版本可以通过各自的别名运行。改变默认版本时显式更新入口。挂载记录、可执行入口和进程状态分别观察。

从工具包启动的 Node 子进程应沿用工具入口，以加载包内共享库。TurboCLI 的 IDE 桥接通过 `HITCHLET_NODE_EXECUTABLE` 接收本次分配的 Node 入口。常规内置 Node 镜像仍可使用默认的 Node 进程路径。

## 失败、忙碌与恢复

| 发生问题                                            | 可见结果与处理                                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Registry 不可读、给定平台无制品、下载中断或摘要错误 | 返回下载或制品错误。清理本次临时文件，已校验的旧缓存继续可用。                                                 |
| 挂载系统调用失败或只读状态读回失败                  | 本次挂载保持待确认，入口尚未发布。重试使用原分配、代次和制品摘要重新读回；回滚只撤销本次操作已确认创建的绑定。 |
| 别名已由其他包占用或入口发布失败                    | 返回冲突或发布失败，保留原所有者。已经确认的挂载按停用状态管理，可以修复入口后继续。                           |
| 应用停止失败或工具仍有使用者                        | 返回 `tool_busy` 或停用进行中的证据。入口已撤下，绑定仍可读回，调用方停止对应进程后可用原参数重试。            |
| 普通卸载失败或结果丢失                              | 返回 `unmount_unconfirmed`，重试先读原命名空间。仅在读回消失时确认卸载。                                       |

Linux 忙碌检查限定在同一分配代次的原容器。检查受管启动记录，以及进程可观察到的可执行文件、工作目录、映射文件和文件描述符。常规路径让启动方先正常关停服务，再进行普通卸载。目录路径、进程名和宿主 PID 单独都不足以证明进程归属。只有普通卸载及命名空间读回才能确认绑定已移除。 [Linux 卸载行为](https://man7.org/linux/man-pages/man8/umount.8.html)

后续 `unmount --force` 只停止 Runtime 能按原容器和代次证明、且已登记由本工具启动的进程。Linux 实现应使用稳定的进程句柄，先发终止信号，在有限等待后升级为强制终止，再按普通流程卸载。发现归属不明的占用时仍返回忙碌。首轮验收实现普通停用、忙碌重试和实际卸载，强制停止需独立验收。 [Linux PID 文件描述符与信号](https://man7.org/linux/man-pages/man2/pidfd_send_signal.2.html)

## 交付

Docker 中 `hitchlet init` 执行时容器已经是 `running`。它通过启动参数接收必需工具，复用运行期挂载能力。工具只读挂载、命令入口和版本确认后，才启动 TurboCLI Worker。Hitchlet 的交付回执还依赖 Worker 的业务就绪证据。启动失败或超时进入原分配的收尾流程，消费者可看到准备或失败状态。

Linux Docker 的验收使用真实引擎、实际只读 ext4、TurboCLI Worker 与代码服务。覆盖启动等待、IDE 挂载启动、停用后占用时卸载失败、停止后重试成功，并核对原 Worker 还在同一容器内工作。正式 Controller 需要接入同一工具阶段回执，才能以此作为租约交付条件。

### Linux 验收记录

隔离的 ARM64 Docker 环境中，使用真实 TurboCLI Worker、代码服务和 Runtime 挂载实现。Center 会话和租约由独立的验收驱动提供。无 Node 与 pnpm 的 Alpine 容器通过 `hitchlet init` 获得两项只读工具包，随后完成 Worker 注册。VS Code 的磁盘未预置时，挂载请求返回 `tool_mount_unconfirmed`，容器没有该绑定。预置并验证后可挂载并启动 IDE。停用撤下入口，活动 IDE 使卸载返回 `tool_busy`。TurboCLI 正常关闭 IDE 后卸载成功，再次调用也成功。验收前后的容器 ID、启动时间和重启次数一致。

可复跑的 Linux 验收入口是 [acceptance-tool-cli-linux.mjs](../scripts/acceptance-tool-cli-linux.mjs)。驱动需要隔离的 Linux Docker 主机、构建好的 Runtime Agent 和契约依赖、TurboCLI 打包目录、IDE 桥接脚本及已验收的 ARM64 工具包。第三个参数可指定从已验证工具盘挂载出的 `bin/hitchlet`。正式 Controller 的启动工具门槛、Registry 冷下载、原生 VM 适配和强制退出仍需接线和验收。

```sh
HITCHLET_ISOLATED_DOCKER=1 node scripts/acceptance-tool-cli-linux.mjs "$STAGE" "$TOOLPACK_DIST" "$MOUNT/bin/hitchlet"
```
