# Hitchlet 工具命令与租约交付

## 启动程序

`hitchlet` 是随 Runtime 交付的 Go 可执行文件，源码和制品配方位于 [hitchlet-toolpacks](https://github.com/myth815/hitchlet-toolpacks/tree/main/tools/hitchlet)。Linux Docker 在启动容器前从受信任制品只读注入 CLI。macOS 和 Windows 受管模板通过各自的初始化入口交付对应的原生程序。CLI 在工作负载用户权限下运行，通过分配专用的本地端点请求 Runtime 执行操作。端点在服务侧绑定分配、代次和实际工作负载，调用方只传工具名和动作。

运行环境按工具实际执行的 OS、架构和 ABI 解析制品。Linux 使用只读 ext4，macOS 的只读 DMG 和 Windows 的只读 VHDX 使用各自的 Runtime 适配。Linux Docker Runtime 可以读取管理员预置的磁盘，也可以从配置的 Registry 按冻结清单和磁盘摘要下载。

OCI Image Index 的 `manifests[].platform.os` 与 `platform.architecture` 描述实际组合。标准镜像配置也提供 `os` 与 `architecture`。单独发布的 Hitchlet 工具包在自己的声明中沿用这两个字段。直接上传时，ext4 工具包可按格式识别为 Linux，其余格式需要指定目标系统。Docker 与 VM 由部署选择挂载适配器。目录按发布版本聚合，并展示每个实际平台组合。 [OCI Image Index](https://github.com/opencontainers/image-spec/blob/main/image-index.md)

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
| 工具入口因加载器或运行库不兼容而无法执行            | 返回 `tool_execution_unconfirmed`，入口尚未发布。启动所需工具失败时没有交付回执。                              |
| 别名已由其他包占用或入口发布失败                    | 返回冲突或发布失败，保留原所有者。已经确认的挂载按停用状态管理，可以修复入口后继续。                           |
| 应用停止失败或工具仍有使用者                        | 返回 `tool_busy` 或停用进行中的证据。入口已撤下，绑定仍可读回，调用方停止对应进程后可用原参数重试。            |
| 普通卸载失败或结果丢失                              | 返回 `unmount_unconfirmed`，重试先读原命名空间。仅在读回消失时确认卸载。                                       |

Linux 忙碌检查限定在同一分配代次的原容器。检查受管启动记录，以及进程可观察到的可执行文件、工作目录、映射文件和文件描述符。常规路径让启动方先正常关停服务，再进行普通卸载。目录路径、进程名和宿主 PID 单独都不足以证明进程归属。只有普通卸载及命名空间读回才能确认绑定已移除。 [Linux 卸载行为](https://man7.org/linux/man-pages/man8/umount.8.html)

后续 `unmount --force` 只停止 Runtime 能按原容器和代次证明、且已登记由本工具启动的进程。Linux 实现应使用稳定的进程句柄，先发终止信号，在有限等待后升级为强制终止，再按普通流程卸载。发现归属不明的占用时仍返回忙碌。首轮验收实现普通停用、忙碌重试和实际卸载，强制停止需独立验收。 [Linux PID 文件描述符与信号](https://man7.org/linux/man-pages/man2/pidfd_send_signal.2.html)

## 交付

Docker 中 `hitchlet init` 执行时容器已经是 `running`。它通过启动参数接收必需工具，复用运行期挂载能力。工具只读挂载、命令入口和版本确认后，才执行镜像原有命令。Runtime 看到镜像进程接管后才确认工具启动就绪。TurboCLI 的完成验收还依赖 Worker 的业务就绪证据。启动失败或超时进入原分配的收尾流程，消费者可看到准备或失败状态。

初始化期间 Runtime socket 尚未恢复、响应中断或暂时无法确认结果时，CLI 在 30 秒内重试同一个挂载或就绪请求。Controller 在原预配期限内重新观察同一容器，期间可以处理其他租约。工具绑定和分配根目录读回已清除后即可确认回收。共享循环设备缓存单独清理，Agent 重启时会回收已无分配引用的缓存。

Docker 节点在已冻结的 `runtimeProfile.toolSession` 中设置 `required`，例如 `["node@24.22.3", "pnpm@11.25.0"]`。申请租约或验证待发布镜像时可传入 `startupTools: [{ toolId: "node", version: "24.22.3" }, { toolId: "pnpm", version: "11.25.0" }]`。指定版本按列表顺序叠加到节点的必需工具，省略字段会沿用节点配置。受理请求保留原清单。交付后 `ticketEvidence.readyInventory` 在原租约证据中返回 `startupTools`，分别记录已验证的版本、磁盘摘要 `digest` 和 OCI 制品的 `manifestDigest`。发布验证和正式租约都把镜像原有的入口和参数交给 `hitchlet init`。可按节点在 `startupDigests` 中为所需工具引用指定磁盘摘要，验证和交付都会核对该摘要。交付检查会核对原容器、代次和完整启动配置，并重新读回启动工具的挂载及所有已声明的命令入口。镜像声明了 Docker `HEALTHCHECK` 时，还要等到应用健康状态为 `healthy`。旧的 `toolPacksEnabled` 继续提供原有的只读工具根目录。

Runtime Agent 的 `toolPacks.session.cli` 支持 `{ "diskDigest": "sha256:…", "digest": "sha256:…" }`。`diskDigest` 必须在 `toolPacks.packs.hitchlet` 的批准列表中，`digest` 用于独立校验磁盘内的 `bin/hitchlet`。预置 CLI 使用 `{ "path": "/absolute/path/to/hitchlet", "digest": "sha256:…" }`。

`toolPacks.session.packages` 声明租约可见的工具，每项包含 `defaultVersion` 和 `releases`。使用本地命令配置的发布项包含 `version`、磁盘 `digest`、`commands` 和实际执行的 `probe` 参数。磁盘摘要须在 Runtime 的 `toolPacks.packs` 批准列表中。每个工具的首个显式启动版本成为该租约的默认版本，其余版本仍有带 `@版本` 的入口。版本、摘要和默认别名写入分配记录，Runtime 重启时沿用记录。

采用 OCI 声明的发布项使用 `{ version, digest, source: { repository, manifestDigest } }`。分配准备时冻结发布项，启动工具也可以在 `startupManifestDigests` 中显式指定对应清单摘要。运行时第一次准备或挂载工具时，Agent 从冻结的清单读取 `manifest.json` 中的 `activation`，按该版本保存激活声明。之后的运行、就绪检查和卸载使用租约中保存的声明。

`activation` 声明公开命令的包内路径、各命令的探测参数、`defaultCommand` 和可选的路径环境变量。OCI 工具通过实际启动器探测成功后才发布可见命令。Python 可以用 `python`、`python@3.14.11` 或 `hitchlet tool run python@3.14.11 -- --version`。 `hitchlet tool env python@3.14.11 --json` 返回活动版本声明的环境变量，由调用方传给需要这些变量的进程。

Python 的 `3.14.11-r1` 是 OCI 打包修订，租约内的工具版本仍是 `3.14.11`。使用 Hitchlet CLI `0.2.1` 查询工具环境变量。一次挂载的 Registry 读取、校验、绑定和探测共用 25 秒的 Runtime 预算。CLI 断开或请求超过期限时，Runtime 撤回本次新建的入口，并尝试回收本次创建的绑定。

工具版本的入口共用一个激活记录。探测通过且入口全部写入后，该版本才可执行。Agent 恢复时撤回未完成发布或停用的入口。重试只复用同一个容器进程已通过的探测。容器重启时，必需工具重新探测，上一进程的按需入口在工作负载启动前撤回。卸载回执丢失后，Runtime 仍会在原命名空间确认绑定消失，再回收已无引用的循环设备。租约归还也会处理已脱离但尚未回收的工具盘。

## 节点工具缓存

冷拉取使用 `toolPacks.registry`。把 `origin` 设为节点可达的 Registry 地址，支持 HTTPS 和回环上的 HTTP。Basic Auth 通过 `credentialsFile` 指向只允许 root 访问的 JSON 文件，字段为 `username` 和 `password`。预置 CLI 和沿用本地命令配置的工具可在 Registry 的 `releases` 声明磁盘摘要对应的 `repository` 和 `manifestDigest`。

`toolPacks.directory` 是执行节点上由 Runtime Agent 独占管理的持久目录。Agent 在提供工具服务前取得目录锁，进程退出后由内核释放。Linux Docker 节点将 Registry 下载写入 `downloads/<磁盘 SHA-256 十六进制>/disk.ext4`，将同一磁盘的 OCI 清单和工具声明按 Registry、仓库及清单摘要缓存。读取仍校验清单和声明摘要、Linux 平台与磁盘摘要。只要已有完整缓存，新租约就可以在 Registry 暂时不可用时使用冻结版本。管理员预置盘与早期版本存入 `images/` 的盘仍可使用，由管理员管理。

同一节点可以将一份 ext4 只读挂载在 `cache/<磁盘 SHA-256 十六进制>`，再绑定到各租约代次各自的 `/opt/hitchlet-tools`。最后一个引用释放后可回收绑定和循环设备，磁盘文件继续留在下载缓存。下载、挂载和淘汰共用 Runtime 的执行队列。每个进行中的 `prepare` 或 `mount` 从读取 OCI 声明到操作完成都持有临时引用。淘汰时读取 Linux 内核的循环设备后端文件，以覆盖宿主端绑定已经撤销、来宾命名空间仍保留引用的情况。完成后没有活动挂载的 `prepare` 会留下一份可复用缓存，后续 `mount` 在需要时重新准备。

`toolPacks.cache` 可配置下列字段。省略字段时使用默认值。

| 配置                   |              默认值 | 行为                                                                                       |
| ---------------------- | ------------------: | ------------------------------------------------------------------------------------------ |
| `idleTtlSeconds`       |      604800（7 天） | 无活动引用且自上次准备、复用或最终释放后超过此时间的下载可以淘汰。                         |
| `maxBytes`             | 8589934592（8 GiB） | 下载缓存的软上限。超过后按最后使用时间从旧到新淘汰无引用条目，活跃工具可以暂时超过该容量。 |
| `sweepIntervalSeconds` |                  60 | Agent 恢复后和每个周期检查缓存。临时下载文件在写入中断后由下一次检查清理。                 |

这套淘汰只管理执行节点的 `downloads/`。Controller 在 `/var/lib/hitchlet` 的数据卷与 Registry 存储都有各自的生命周期。VM 可以沿用按摘要缓存及按租约保留引用的契约，各 Provider 仍需实现来宾磁盘交付和卸载确认。

## Linux 运行与验收

使用现有 Alpine 工具包的 Ubuntu 节点可以在 `toolSession` 设置 `musl: true`。Runtime Agent 用 `toolPacks.session.muslLoader` 核对宿主机上对应架构的加载器路径和 SHA-256，Provider 再把加载器只读绑定到工作负载的标准路径。Runtime 实际执行包内的每个已声明程序，可用一组共用的探测参数，也可按程序指定。全部通过后才发布命令入口。探测失败返回 `tool_execution_unconfirmed`，启动工具探测失败时无法获得交付回执。

命令目录和挂载回执里的 `bin/` 入口持有同一个版本的共享文件锁。启动器在工具运行期间持有锁，子进程也可以继承。在卸载前，Runtime 先撤下入口，再确认锁和 Linux 进程引用均已释放。脚本工具通过单独挂载的解释器执行时仍保有原工具的锁。对于受管会话，Controller 的 `mountToolPack` 从租约所属 Runtime 的冻结会话解析默认版本和平台摘要，再持久化挂载请求。TurboCLI 可以沿用 `/opt/hitchlet-tools/vscode/bin/code-server`。关闭 IDE 并等待进程退出后，调用 `ticketCapabilities.unmountToolPack(ticketId, "vscode", { leaseId, generation, mountOperationId }, { idempotencyKey })`。使用原挂载回执的 `operationId` 作为 `mountOperationId`。忙碌时返回 `tool_busy`，结果未知时返回 `tool_pack_unmount_unconfirmed`，两者均可用原键重试。再次打开使用新的挂载键，旧的挂载或卸载重放仍指向原操作。

Linux Docker 的验收使用真实引擎、实际只读 ext4、TurboCLI Worker 与代码服务。覆盖启动等待、IDE 挂载启动、停用后占用时卸载失败、停止后重试成功，并核对原 Worker 还在同一容器内工作。

### Linux 验收记录

私仓冷拉取使用独立的 Ubuntu ARM64 Docker 节点和空工具目录。TurboCLI 使用配对 SDK 申请租约，真实 Worker 通过隔离的 Center 会话上报就绪。启动使用从私仓冷拉取的 Hitchlet CLI 0.2.0、Node 24.22.3 和 pnpm 11.25.0。交付后经同一租约按需冷拉取 VS Code 4.104.2，并执行 `code-server --version`。归还租约后读回原容器、网络、卷和工具绑定均已消失，容量占用已释放。

隔离的 ARM64 Docker 环境中，使用真实 TurboCLI Worker、代码服务和 Runtime 挂载实现。Center 会话和租约由独立的验收驱动提供。无 Node 与 pnpm 的 Alpine 容器通过 `hitchlet init` 获得两项只读工具包，随后完成 Worker 注册。VS Code 的磁盘未预置时，挂载请求返回 `tool_mount_unconfirmed`，容器没有该绑定。预置并验证后可挂载并启动 IDE。停用撤下入口，活动 IDE 使卸载返回 `tool_busy`。TurboCLI 正常关闭 IDE 后卸载成功，再次调用也成功。验收前后的容器 ID、启动时间和重启次数一致。

预置工具包的 Linux 验收入口是 [acceptance-tool-cli-linux.mjs](../scripts/acceptance-tool-cli-linux.mjs)。驱动需要隔离的 Linux Docker 主机、构建好的 Runtime Agent 和契约依赖、TurboCLI 打包目录、IDE 桥接脚本及已验收的 ARM64 工具包。第三个参数可指定从已验证工具盘挂载出的 `bin/hitchlet`。原生 VM 适配和强制退出仍需独立验收。

```sh
HITCHLET_ISOLATED_DOCKER=1 node scripts/acceptance-tool-cli-linux.mjs "$STAGE" "$TOOLPACK_DIST" "$MOUNT/bin/hitchlet"
```
