# Windows → Hyper-V Ubuntu → Docker → TurboCli 首轮实机验收

2026-12-06（北京时间）。通过本轮指定的动态加载验收。Chrome 从运行中的无 IDE 云线点击「打开 VS Code」，使用新挂入的只读 ext4 工具包。原容器、原租约和原任务保持连续。验收在受控的独立工作区、账本和网络入口执行。

## 运行环境

| 层级           | 实测值                                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| Windows 与 VM  | Hyper-V 第二代专用来宾，VM ID `0447a2fc-c703-49f6-8dcc-189e54330583`，4 vCPU、固定 8 GiB                         |
| Ubuntu 与引擎  | Ubuntu 24.04.5 LTS，内核 `6.8.0-147-generic`，`systemd-detect-virt` 返回 `microsoft`                             |
| Docker         | 来宾机原生 Docker `29.1.3`，`linux/amd64`，通过专用 Portainer `2.39.0` 接入                                      |
| Hitchlet       | 候选基于 `ca2cbf3899b16c179be7a83d52a78345e79627c9`，模型为已有外部 Linux/Docker 节点                            |
| TurboCli       | 候选基于 `0563b221`，正式 Center、Worker、SDK 和同源 HTTPS/WebSocket 代理                                        |
| 测试数据       | 隔离 SQLite 账本、Git 工作区及各自的 `/work` 和 `/persist/home`                                                  |
| 无 IDE 镜像    | `sha256:dc40745bc4b3df65030babf6d3c33258450926a69afdf8ed8660135c37db7785`                                        |
| VS Code 工具包 | `code-server 4.104.2`（Code 1.104.2），`sha256:b4a36317acd6560605a63902a173956f26dd6c28277be6d08185ab8ca9bfda73` |

## 验收结果

| 检查       | 证据                                                                                                                                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 点击前     | 两条云线都已运行，`/opt/hitchlet-tools/vscode` 未挂载，可执行入口缺失，Center 的 IDE 路径为空。Docker 创建时的工具挂载根只用于向内传播。                                                                                                                       |
| 点击后     | A 在容器挂载命名空间出现 ext4 挂载 ID `573`，来源 `/dev/loop0`，目标 `/opt/hitchlet-tools/vscode`。挂载和块设备均为只读，容器内执行 `touch` 返回 `Read-only file system`。实际 IDE 进程的可执行文件位于该挂载内。                                              |
| 浏览器     | 原云线的启用请求返回 HTTP 200，后续 IDE WebSocket 经 Center 建连。编辑器把 `fixture.txt` 保存为包含 `edited-from-hybrid-browser` 的内容，集成终端写入 `terminal-proof.txt`，内容为 `hybrid-terminal-ok`。原容器和 Ubuntu 工作区分别读回两个文件。              |
| 运行连续性 | A 容器 `fe44ba2da8a50f2e241ca5c7e722c08c9fe403497b63a80d678e1bc18a16bae8` 的 ID、镜像、创建和启动时间均一致，重启计数 `0 → 0`。原任务 PID `28` 和内核启动刻度 `47137` 一致，心跳由 4 条增至 817 条。Ticket、租约、分配和代次均一致，创建与首次接用次数各为 1。 |
| 并发与共享 | B 的两次并行启用均返回 200，使用同一个 IDE 路径、同一挂载操作。B 的挂载 ID `606` 独立，两个容器共用同一个只读 `/dev/loop0`。两条云线分别使用自己的可写工作区和用户目录。                                                                                       |
| 归还 A     | A 归还证明完整，容器与挂载根消失，容量占用归零。B 的容器、租约、IDE 进程和挂载 ID 均保持，心跳继续到 961 条。                                                                                                                                                  |
| 归还 B     | B 归还证明完整，两条旧 IDE 路径均返回 HTTP 409，两个租户容器及工具挂载都已消失，最后一个 loop 设备已释放。工作区、用户目录和测试文件保留，节点上预置的工具包文件随测试数据留存。                                                                               |

A 的票据是 `8a4a1b26-058c-43cb-b937-d6f5f504d6c6`，租约是 `d1a0484a-2caa-4f87-af5c-bb8b4e392565`，分配是 `c3ca7509-c0b9-4f35-999a-d62b323e8055`，代次为 `1`。B 的租约是 `72edc0d9-82c5-4af7-a3a2-fef56d6439b9`，代次为 `1`。

## 首次点击与恢复

首次 Chrome 点击返回 HTTP 503。此时原容器已经出现只读 ext4。Ubuntu 主机为同一个块设备、源、目标和只读属性暴露了两条传播记录，Runtime 的严格读回把它们视为冲突。修正后，Runtime 只把完全等价的只读层视为同一次挂载，并在新容器预留挂载根时单独建立传播组。

仅替换了隔离测试 Runtime Agent 进程。用户入口重新确认同一个待定操作 `07b8c1e3-cd0f-431e-9c17-e579bc25485a`，随即读回原租约和新 IDE。两条工作容器在这个过程中一直运行。B 的缓存命中场景中，Controller 从工具操作入账到 Runtime 确认挂载用时 1.132 秒。这个时间只覆盖后端挂载确认，供应端制品已预置，本轮未测冷下载和新旧基础镜像的启动性能。

## 证据索引

Studio 证据目录为 `.hitchlet-foundation-artifacts/20261206-hyperv-ubuntu.wZkx3cNm`（与两仓同在 `CodexProjects` 下）。

- `guest-platform-readback.log`、`native-qualification.json`、`validation-latest.json` 记录来宾、原生 Docker、节点资格及无 IDE 镜像真实校验。
- `controller/line-0-before.json`、`controller/line-0-after.json` 和 `controller/line-0-file-readback.json` 记录原容器、任务、挂载和文件读回。
- `controller/ledger-pending.json`、`controller/ledger-confirmed-both.json` 和 `controller/runtime-readback-switch.log` 记录原操作恢复及 Agent 更新前后的容器状态。
- `turbocli/browser-a-first-activation.json`、`turbocli/browser-a.json`、`turbocli/browser-a.png` 和 `turbocli/browser-a-workspace-readback.log` 保留首次失败、Chrome 操作、截图和工作区读回。
- `controller/return-and-native-cleanup.log`、`controller/line-1-b-after-a-return.json`、`controller/ledger-returned.json` 和 `controller/retired-route-and-workspace.json` 记录共享与归还。本目录另存证据文件的 SHA-256 清单。
- `guest-final-off.json` 记录测试 VM 已正常关机，VHDX 留存。`turbocli/tunnel-closed.log` 记录 Studio 上的临时端口转发已关闭。

## 回归测试

Hitchlet 格式和类型检查通过，全仓测试 1,556 项通过、5 项原生 Windows 镜像测试按运行条件跳过。首次全仓运行遇到既有 SDK 续租轮询的 1 毫秒临界时序，SDK 单独重跑和最终全仓运行通过。旧版数据库升级夹具补齐了逆向移除新增工具表的步骤，保留对真实迁移的覆盖。TurboCli 构建和受影响的类型检查通过，Ubuntu 原生定向测试 70 项通过，Chrome 回归 2 项通过。更早的 Studio 宽范围运行中有一项依赖旧 Docker 镜像的用例未验。本轮原始输出见 `controller/full-tests-final.log`、`turbocli/guest-native-tests.log` 和 `turbocli/browser-regressions.log`。

## 后续覆盖

本轮通过现有节点登记入口接入独立准备的 Hyper-V 来宾。由 Hitchlet 创建和分配 Ubuntu 父环境、父子容量入账、租约内单独停用并重开 IDE，以及其他后端和架构属于整体验收的后续项。此次实测工具包使用 glibc，Alpine 和 Windows VHDX 工具包仍需各自的实机证明。两仓保留本地候选，验收未进行统一基线发布。
