# Hitchlet 控制台

[App](src/App.tsx) 组合会话、导航和业务视图。 [browser-session](src/browser-session.ts) 管理跨标签页身份变化、退出确认和会话失效。 [workspace-navigation](src/workspace-navigation.ts) 处理浏览器前进后退和工作台切换。

- [ticket-workspace](src/ticket-workspace.tsx) 管理用户自己的申请、票据详情、操作恢复和临时访问材料。切换账号时清空上个会话的数据，延迟到达的响应按原会话和票据校验。
- [ResourceTopologyCanvas](src/ResourceTopologyCanvas.tsx) 展示设备与引擎。 [TopologyResourceInspector](src/TopologyResourceInspector.tsx) 展示选中资源的事实和可执行动作。管理操作从 [ManagementConsole](src/ManagementConsole.tsx) 进入。
- [RemoteWorkspace](src/RemoteWorkspace.tsx) 按设备或租约目标连接远程会话。 [remote-clients](src/remote-clients.ts) 负责协议连接和关闭。 [SystemPerformance](src/SystemPerformance.tsx) 和 [LeasePerformance](src/LeasePerformance.tsx) 分别显示设备与租约采样。

先运行 `pnpm --filter @hitchlet/sdk... build`，再执行 `pnpm --filter @hitchlet/gui exec vitest run src/main.test.tsx src/TicketWorkspace.test.tsx src/RemoteWorkspace.test.tsx`。浏览器与 Controller 的契约由 SDK 验证。
