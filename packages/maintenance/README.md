# 维护与观测

[maintenance-holds](src/maintenance-holds.ts) 管理维护占用。备份、暂停、恢复和清理通过 [maintenance-ports](src/maintenance-ports.ts) 连接账本。恢复审批和控制权确认分别处理。 [monitoring-ports](src/monitoring-ports.ts) 将设备及租约采样与原生采集分开，按原资源和租约代次保存采样状态。

构建 `pnpm --filter @hitchlet/maintenance... build`，执行 `pnpm --filter @hitchlet/maintenance exec vitest run`。涉及账本时组合后端 `maintenance`、`maintenance-holds` 与 `lease-monitoring` 用例。
