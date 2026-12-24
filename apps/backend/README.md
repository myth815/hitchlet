# Hitchlet Backend

`apps/backend` 是服务进程的入口。它通过 pnpm workspace 引用仓库根目录下的 [`packages/`](../../packages)；每个包的源码在自己的 `src/`，公开入口及依赖记录在各自的 `package.json`。

| 查找内容 | 源码 |
| --- | --- |
| Ticket、Lease 和 Environment | [受理与放置](../../packages/ticket-admission)、[Tickets](../../packages/tickets)、[Leases](../../packages/leases)、[Environments](../../packages/environments)、[Environment Lifecycle](../../packages/environment-lifecycle) |
| 电源 | [主机与实例策略](../../packages/power-control)、[主机接线](src/bootstrap/device-power.ts)、[原生实例驱动](src/bootstrap/allocation-power.ts) |
| 容量、节点、调度和资源计划 | [Capacity](../../packages/capacity)、[Inventory](../../packages/inventory)、[Scheduling](../../packages/scheduling)、[Resources](../../packages/resources) |
| 执行与持久化 | [Execution Engine](../../packages/execution-engine)、[Execution Contract](../../packages/execution-contract)、[SQLite](../../packages/sqlite) |
| API 契约和客户端 | [Contracts](../../packages/contracts)、[SDK](../../packages/sdk) |

[`package.json`](package.json) 列出后端使用的工作区包。从仓库根目录执行 `pnpm install --frozen-lockfile` 后，pnpm 会在各个 `node_modules` 生成安装链接，其中 `@hitchlet/*` 指向工作区包。Git 跟踪包源码、清单和锁文件，安装链接和安装产物由 `.gitignore` 排除。

查看 [全部模块的源码与职责](../../docs/HITCHLET-PACKAGE-BOUNDARIES.md) 或 [后端入口与接线](../../docs/HITCHLET-BACKEND-MAP.md)。
