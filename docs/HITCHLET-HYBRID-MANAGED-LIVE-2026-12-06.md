# Hyper-V Ubuntu 托管底座与同租约 VS Code 联验

2026-12-06（北京时间）。本轮使用独立 Controller 与 SQLite、原生 Windows Hyper-V、Ubuntu 内的原生 AMD64 Docker 和专用 TurboCli Center。验收证据保留在 Studio 的 `.hitchlet-foundation-artifacts/20261206-hyperv-managed.bdVwvVAL`，与仓库同在 `CodexProjects` 下。

## 代码审查与修复

| 风险                                                    | 修复与验证                                                                                                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 自绑定完成后、设置独立传播组前进程中断                  | 重试读取既有挂载和父传播组，只在没有 Docker 工作负载拥有该根时补齐传播设置。增加了中断点恢复的 Runtime 用例。                                                                    |
| 长时间核对工具包时，目标进程可能退出或重用 PID          | 再次核对容器 ID、PID、容器启动时间、挂载来源和子挂载关系。校验绑定只读 ext4、同设备、同源、同根，同时处理已验证的等价传播记录。                                                  |
| 归还与挂载确认同时到达                                  | SQLite 写锁内重新校验现役租约、代次、当前时间和资源配置。归还先提交时挂载结果返回冲突，账本不会写入成功回执。                                                                    |
| 缓存轮换、未知清理和其他租户继续使用                    | 卸载前查实分配目录、绑定设备和工具摘要。其他分配仍有引用时保留共享包，最后一份引用消失后释放设备。未知状态保持待查实。                                                           |
| TurboCli 停止后冻结旧关闭 Promise，旧代理连接可能仍可用 | 中心按租约保存 IDE 的独立运行标识和开关状态，串行化开关操作。关闭时立即撤销所对应的 HTTP 路径和 WebSocket，只停止 IDE 进程组。重开复用同一工具包操作和租约，新建 IDE 运行标识。  |
| AMD64 Worker 的 Registry 验证拒绝合法 OCI image index   | 验证阶段实际读到匹配的索引摘要和 Linux AMD64 清单。仓库预热和正常部署共用清单类型及平台核验，仍要求本地精确 RepoDigest。首次验证的部分资源已正常清理，同一镜像复验和发布均通过。 |

## 父环境与计账

Controller 的普通管理接口通过已登记的 Hyper-V Runtime 从封存 Ubuntu 模板创建 VM。两次并发提交共用分配 `b323ba79-4884-4437-abf6-ff7b139515c8` 与创建操作 `aa94271c-9b4a-43f7-9937-7e73b73e1afb`。Windows 原生回读 VM ID `1c65c205-a61b-4db5-92ab-4d1b2d0e5079`、固定 4 vCPU 和 8192 MiB。来宾通过受认证的 SSH 核对 SMBIOS UUID、原生网卡 MAC 和本地 Unix socket 的 Engine ID `a5084e1a-18a8-4895-ad09-6b73ea9e4c3f`。这是平台管理身份，创建 VM 时没有发行消费者租约。

| 账本位置                 | 实测                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Windows 根池             | 两笔父分配额度，运行占 4000 mCPU、8192 MiB，存储占 12288 MiB。重复提交没有新增额度。                                                |
| Ubuntu 子池上限与预留    | 4000 mCPU、7940 MiB、12288 MiB，其中留给来宾 500 mCPU、1024 MiB、1024 MiB。7940 MiB 来自 Docker 的实际可见内存。                    |
| 两条 TurboCli 云线接用后 | 子池占 2000 mCPU、2048 MiB，两笔容器额度均归子池。Windows 根池仍为 4000 mCPU、8192 MiB、12288 MiB。                                 |
| 原生存储核验             | Docker 数据在来宾 ext4 上，资格检查读到可用空间 32712 MiB。磁盘额度用于调度，当前 Hyper-V 与 Docker 的 scratch 仍是 `best_effort`。 |

父分配使用受信任的 Hyper-V Default Switch NAT。子池绑定发现时核实的 Engine ID，应用只把现有 Runtime 能够兑现的网络配置用于这种平台底座。发布候选时仍走原来的真实镜像验证与容量检查。

## 原租约内关闭与重开

- Chrome 打开 A 的 VS Code，确认新建 IDE 运行 `9a49ac54-b23b-43a7-8de4-c243ed9be767`。实际编辑保存并在集成终端写入独立探针文件，通过原容器读回。
- A 关闭返回 HTTP 200。原访问路径随后返回 409，两条已建立的 IDE WebSocket 关闭。容器内 IDE 回环端口拒绝连接，IDE 进程及其终端退出。普通任务继续产生心跳。
- A 重开返回 HTTP 200，新 IDE 运行是 `3f340bae-e1ec-4d9b-80d8-e7ce156341ef`，原文件内容可见，重开后的集成终端写入新文件。Hitchlet 租约一直是 `e427ec15-4356-40bc-8b8a-abc1660a2f39`，环境代次为 1，容器、启动时间和原任务 PID 启动刻度一致，重启计数始终为 0。
- A 的只读 ext4 挂载 ID `570` 整段保持，工具包操作一直是 `ff7abe35-359a-4d81-9946-fd02d1ea9006`。B 同时使用自己的挂载 ID `572`，两者共用只读 `/dev/loop0` 和工具包 `sha256:2d862945d024cef05aa75fc7f203ff036eb2ad98abe908b618d56513401700db`。B 重复启用返回同一个入口，A 关闭和归还期间 B 的 IDE 与任务持续可用。

## 归还与清退

父 VM 进入 `draining` 后，两个已接用的租约持续使用已有环境，两个工具操作回执保持原样。归还 A 后，子池只占用 B 的 1000 mCPU 和 1024 MiB，父 VM 的两笔根池额度仍保留。B 的 IDE 返回 HTTP 200，A 的原入口返回 HTTP 409。归还 B 后，Ubuntu 原生观测确认两个容器、工具挂载和最后一个 loop 设备均释放。编辑和终端证据已复制回 Studio。

正常清理操作 `00b6a483-9223-4f6e-b773-138a5757dfe3` 随后回收实际 Hyper-V VM，Controller 读回父分配 `released`、子池和根池占用均归零。Windows 的 Hyper-V 和 CIM 两条入口都确认本轮测试 VM 已移除，分配目录为空。专用 Controller、Windows Runtime 和临时 SSH 转发随后关闭，供今后复验的封存模板保持关机。

## 证据入口

- `windows-qualification-report.json` 和 `parent-native-readback.json` 记录封存模板资格、原生 VM 身份与配置。
- `controller/parent-create.json`、`docker-attach.json`（同目录）和 `capacity-*.json` 记录管理操作重放、Engine 绑定和两层账本。
- `turbocli/browser-0.json`、`browser-0-closed.png` 和 `browser-0-reopened.png`（同目录）记录原路由撤销、浏览器重连和工作区编辑。
- `turbocli/line-0-native-{opened,closed,reopened}.json`、`native-while-a-closed.log` 和 `return-a-native.log`（同目录）记录进程、挂载、任务连续性和共享引用。
- `controller/parent-operation-final.json`、`capacity-released.json`（同目录）、`turbocli/return-last-native-watch.log` 与 `final-windows-native-absence.json` 记录两层原生清理与账本回收。总证据校验清单位于 `managed-acceptance-evidence.sha256`。
- `controller/final-hitchlet-test.log` 记录实机联验阶段的 1562 项通过、5 项依运行条件跳过。Hitchlet 格式与类型检查通过。TurboCli 的 Ubuntu 原生定向测试 78 项通过，同时实测 Chrome 操作。
- [脱敏证据摘要](HITCHLET-HYBRID-MANAGED-EVIDENCE-2026-12-06.json) 固定父子额度、IDE 运行观察和原始证据摘要。正式 Hitchlet 前端随后使用已清退账本的副本提供只读预览，实测机器依赖树、Ubuntu 子池和两张已归还的票据。该预览的截图与校验清单放在原证据目录的 `hitchlet-frontend.AkOtqW` 子目录。

## 发布前复审

- Hitchlet 现在通过既有核验周期复查受管父 VM 与原 Docker Engine。父 VM 已停、缺失或身份无法确认时，停止新的子环境分配，容量继续保留。归还发出后，迟到的核验结果无法覆盖清退状态。SDK、Controller 和 SQLite 定向回归使用模拟原生状态覆盖这些故障。
- TurboCli 现在在 VS Code 进程意外退出时撤掉对应的代理。旧进程的退出回调无法停止已替换的代理，再次打开可在原租约恢复。新增回归使用实际子进程与 WebSocket，另用 Chrome 重跑正常开关过程。此前 Windows、Ubuntu 和 Docker 的实机记录固定在本报告所列证据。
