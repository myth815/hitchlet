# 设备与引擎供给

登记记录由 [host-enrollment](src/host-enrollment.ts) 管理。主机同步与登录保护见 [resource-node-status](src/resource-node-status.ts)。设备在线、引擎已安装、通过资格验证和允许接单各有独立事实。

[engine-deployment](src/engine-deployment.ts) 处理部署回执，[vm-device-bindings](src/vm-device-bindings.ts) 校验原生身份、连接版本和重新认领证据。[engine-retirement](src/engine-retirement.ts) 与 [host-retirement](src/host-retirement.ts) 定义引擎和主机退出时的读写边界。实际装配在 [Controller](../../apps/backend/src/bootstrap/sqlite/inventory.ts)。

`pnpm --filter @hitchlet/inventory... build` 后运行 `pnpm --filter @hitchlet/inventory exec vitest run`。实际登记、重连和引擎退出分别见后端 `host-enrollment`、`vm-device-runtime` 与 `engine-environments`。
