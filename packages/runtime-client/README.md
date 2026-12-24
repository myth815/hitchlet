# Runtime 客户端与原生绑定

[Runtime 绑定](src/runtime-bindings.ts) 描述连接版本、原生设备身份、租约分配、工具挂载和恢复动作需要的事实。控制器给适配器注入相应读写端口。网络与存储请求由 [RuntimeNetworkHttpClient](src/runtime-network-client.ts) 发送，并核对实际回执。

`pnpm --filter @hitchlet/runtime-client... build` 后运行 `pnpm --filter @hitchlet/runtime-client exec vitest run`。结合后端的 `runtime-network-client`、`runtime-storage-client` 和 `vm-device-runtime` 验证调用。
