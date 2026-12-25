# Hitchlet Backend

`apps/backend` 是服务进程的入口。它通过 pnpm workspace 引用仓库根目录下的 [`packages/`](../../packages)；每个包的源码在自己的 `src/`，公开入口及依赖记录在各自的 `package.json`。

| 查找内容 | 源码 |
| --- | --- |
| Ticket、Lease 和 Environment | [受理与放置](../../packages/ticket-admission)、[Tickets](../../packages/tickets)、[Leases](../../packages/leases)、[Environments](../../packages/environments)、[Environment Lifecycle](../../packages/environment-lifecycle) |
| 电源 | [主机与实例策略](../../packages/power-control)、[主机接线](src/bootstrap/device-power.ts)、[原生实例驱动](src/bootstrap/allocation-power.ts) |
| 容量、节点、调度和资源计划 | [Capacity](../../packages/capacity)、[Inventory](../../packages/inventory)、[Scheduling](../../packages/scheduling)、[Resources](../../packages/resources) |
| 执行与持久化 | [Execution Engine](../../packages/execution-engine)、[Execution Contract](../../packages/execution-contract)、[SQLite](../../packages/sqlite) |
| API 契约和客户端 | [Contracts](../../packages/contracts)、[SDK](../../packages/sdk) |

## 控制器装配

服务启动和离线命令在 [storage.ts](src/bootstrap/storage.ts) 选用同一个账本实现。替换数据库时，从这里选择另一套适配器。各业务动作所需的事务由适配器完成，业务用例只接收明确的输入、结果和冲突证据。

- [serving.ts](src/bootstrap/sqlite/serving.ts) 连接运行中的设备、租客、执行器和观测服务。[application.ts](src/bootstrap/sqlite/application.ts) 为 HTTP 注册各组能力。[server.ts](src/bootstrap/server.ts) 负责后台工作、进程生命周期和关停。
- [设备会话](../../packages/device-session) 管理身份绑定、同步和逐节点连接声明。[设备通道适配器](src/entrypoints/device-channel) 负责握手、控制帧及数据流。监听节点使用原生节点的 25 秒登记预算等待第一帧；连接后以同一份 10 秒同步、30 秒过期规则刷新失联期限。每个离线目标只有一个重拨任务，首轮随机等待 3–6 秒，之后指数退避，等待上限为一次同步过期窗口。
- [inventory.ts](src/bootstrap/sqlite/inventory.ts) 连接主机、节点、镜像和原生资格。[operation-worker.ts](src/bootstrap/sqlite/operation-worker.ts) 提供执行日志、租约与容量操作，执行协调使用同一分配身份核对回收证据。
- [access.ts](src/bootstrap/sqlite/access.ts) 注入租客授权与签发记录。[租客远程访问](../../packages/lease-remote) 维护服务绑定和清理游标。[remote](src/bootstrap/remote) 负责客户端连接和原生服务操作。
- [offline-recovery.ts](src/bootstrap/sqlite/offline-recovery.ts) 在独立的离线命令中执行检查与恢复。[maintenance.ts](src/bootstrap/sqlite/maintenance.ts) 接入运行中的维护、磁盘检查和备份。

组合验证先构建后端依赖，再运行受影响入口。以供给和租客访问为例：

```sh
pnpm --filter @hitchlet/backend... build
pnpm --filter @hitchlet/backend exec vitest run test/host-enrollment.test.ts test/vm-device-runtime.test.ts test/lease-remote-desktop.test.ts test/tickets.test.ts
```

[`package.json`](package.json) 列出后端使用的工作区包。从仓库根目录执行 `pnpm install --frozen-lockfile` 后，pnpm 会在各个 `node_modules` 生成安装链接，其中 `@hitchlet/*` 指向工作区包。Git 跟踪包源码、清单和锁文件，安装链接和安装产物由 `.gitignore` 排除。

查看 [全部模块的源码与职责](../../docs/HITCHLET-PACKAGE-BOUNDARIES.md) 或 [后端入口与接线](../../docs/HITCHLET-BACKEND-MAP.md)。
