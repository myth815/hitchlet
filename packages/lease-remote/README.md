# 租客远程访问

按租客、票和当前租约代次解析交付入口。Docker 的按需 SSH 和 VNC 额外持有服务绑定。原租客重新连接时复核原绑定，清退按原分配撤销服务和凭据。管理设备的桌面权限由 device-remote 负责。

租约访问事实来自 `LeaseAccessReadPort`。存储负责原绑定的条件写入和清理游标。原生工作负载适配器负责工具挂载、开关服务和读回协议。Controller 注入真实端口并提供共享会话分派。

构建和单测使用 `pnpm --filter @hitchlet/lease-remote build` 与 `pnpm --filter @hitchlet/lease-remote test`。后端的 `lease-remote-desktop`、`browser-remote` 与 `lease-access` 对照实际组合。
