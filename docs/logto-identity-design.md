# Hitchlet 与 TurboCli 的 Logto 登录设计

候选设计与复审记录。范围为可独立运行的 Hitchlet，以及在需要算力时调用 Hitchlet 的 TurboCli。源码基线为 Hitchlet `29dc918bacd631dd6eace49a43e050b3ec3ebb87`、TurboCli Studio 工作区 `6e7dde9d9`。以下把源码现状与建议方案分开。

## 源码现状

```text
Hitchlet GUI → SDK bearer 换 Cookie → Controller → Consumer → Ticket / Lease
TurboCli Console → Center mock/debug 浏览器会话 → 项目与工作区授权
TurboCli CLI（workspace open / project link）→ Center mock 登录取得 Cookie → 项目操作
TurboCli Center → 已配对的 Hitchlet SDK + Consumer 凭据文件 → Hitchlet
Device / Runtime Agent → Hitchlet 原有登记和通道
Worker / 已登记 CLI → Center 原有 project/slice 凭据和绑定
```

- Hitchlet 的 GUI 通过 `POST /v1/auth/session` 换 Cookie。SQLite 查询仍要求来源 bearer 有效，轮换也会撤销该 bearer 建立的浏览器会话。Ticket 创建、读取和归还使用服务器解析出的 `consumerId`，角色、资源范围和额度来自 Hitchlet。禁用 Consumer 后，已有 Ticket 的查询、结束和原请求恢复仍按现有规则处理。[会话路由](../apps/backend/src/entrypoints/http/session-routes.ts) · [SQLite 身份存储](../packages/sqlite/src/identity/identity-store.ts) · [Ticket 入口](../apps/backend/src/entrypoints/http/tickets/ticket-routes.ts)
- TurboCli Center 的 Web 会话和项目授权分别见 `apps/agent-center/src/host/http/web-http.ts` 与 `apps/agent-center/internal/identity/src/authorization.ts`。CLI 在 `apps/cli/src/center-link.ts` 仍主动发起 mock 登录，`workspace open` 也复用它。登记读回同时携带会话 Cookie 和既有 `tc1` 绑定证明。Center 的 `host/cloud-line/paired-client.ts` 有 SDK 请求、独立事件读取和 SSE 三条认证传输，镜像发布也会根据既有配置选用对应凭据。
- Center 在 `host/runtime.ts` 启动时调用 `cloudLines.recover()`，正常关闭走 `preserveRuns: true`。Cloud Line 的原始 Ticket、Lease、代次及操作身份已持久化。这个源码路径支持设计判断，浏览器关闭及 Center 重启后的实际联验仍待执行。

## 目标与默认决策

```mermaid
flowchart LR
  HG["Hitchlet Web"] --> H["Hitchlet Controller"]
  TG["TurboCli Web"] --> C["TurboCli Center"]
  H <-->|"各自的 Web OIDC 客户端"| L["一个 Logto"]
  C <-->|"各自的 Web OIDC 客户端"| L
  CLI["TurboCli CLI"] -->|"预配置凭据"| C
  C -->|"Hitchlet SDK · 已映射的服务身份"| H
  D["Device / Runtime Agent"] -->|"原有通道"| H
  W["Worker"] -->|"原有绑定"| C
```

- **人类账号。** Dev Mode 使用同一个 Logto 下的一个开发账号。每个 Web 产品有自己的客户端、回调和同源会话。登录任一产品后，另一产品通过顶层 OIDC 跳转复用 Logto 会话，Logto 会话有效时无需再输入凭据。建议按应用退出，保留共享登录体验。两边各自用受信的 `(issuer, subject)` 显式绑定到本地身份，展示名、邮箱和 Logto 角色均不参与业务授权。开发账号绑定到两端已选定的本地账号和权限，不自动授予管理员。
- **无人值守。** Center 调 Hitchlet 使用现有 Consumer 对应的 Logto M2M 客户端凭据，部署方一次注入，进程按需取短期访问令牌并在到期前更新。机器身份映射保留原凭据的有效 scope 上限，继续受 Consumer 当前角色限制。CLI 的项目解析、打开和绑定等当前借用 mock 会话的动作，改用给 Center 的预配置服务凭据和原项目授权。适合 M2M 的内部 HTTP 消费方按同样方式接入各自的 API 受众。已登记的 project/slice、Worker、Device 和 Runtime Agent 沿用现有凭据和检查。
- **算力归属。** Center 是 SDK 调用者。TurboCli 的人、Agent 或项目工作是业务发起者，仍记录在原业务上下文。Hitchlet 租约属主是当前配对凭据对应的现有 Consumer，沿用其配额、资源范围和归还权限。如果现有配对按项目选凭据，保留现有选法。用户直接从 Hitchlet Web 发起时，属主是该 Web 身份映射的 Consumer。切换时只重绑外部凭据到同一个 Consumer ID，既有 Ticket、Lease、代次和幂等键继续使用原值。
- **Local Dev。** 明确的启动配置选定开发客户端、回调、API 受众和本地账号、Consumer 或项目映射，凭据从部署配置或现有秘密入口注入。浏览器走受信 HTTPS 与正常 OIDC。现役配置不接受开发客户端和开发映射，配置缺失或混用时在启动或身份边界报错。Git 分支、任意请求头、前端开关均不决定身份。本地可复用已获授权的 Logto，验收前需核实测试客户端、受众及 HTTPS 回调；候选使用独立秘密文件和各自 HTTPS origin。

## D / I / W 与最小写集

| 层           | 建议沿用的位置                                                                                                                                                                                              | 接口和职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **D · 声明** | Hitchlet `packages/identity`、`packages/contracts`、原 `@hitchlet/sdk`；TurboCli Center 的 `internal/identity`、现有项目授权和 Workspace/Cloud Line 端口                                                    | 业务侧继续传 Hitchlet 的 `consumerId`、角色与 scope，或 Center 的本地 `subjectId`、已有能力与项目范围。公开 Web 入口只有登录跳转、回调、当前用户、退出。SDK 保持业务方法不变，将 bearer 来源收窄为按需取值的认证入口。无需跨仓统一 Principal DTO。                                                                                                                                                                                                                                   |
| **I · 实现** | Hitchlet `apps/backend/src/entrypoints/http`、`packages/identity`、现有 SQLite 会话及身份适配处；TurboCli Center `internal/identity`、`host/http`、`host/cloud-line/paired-client.ts` 与 CLI 的 Center 传输 | 私有身份 Provider 在验证成功后只交付主体种类、issuer 和稳定 subject/client ID。复用官方 Logto SDK 或受维护的 OIDC 库完成 Auth Code、PKCE、state/nonce 和回调验证，使用库验证 M2M 访问令牌的签名、issuer、API 受众、期限及已配置的服务身份。产品端负责映射、有效会话、原授权与拒绝结果。Cookie、CSRF、JWT、JWKS、客户端密钥和刷新细节封闭在认证适配处。Center 的 SDK、事件拉取及 SSE 重连共用同一个凭据来源。本期在现有身份入口使用显式配置做映射，两边继续使用原会话存储与业务账本。 |
| **W · 接线** | Hitchlet `bootstrap`，TurboCli Center `host/runtime.ts` 和 CLI 组装入口                                                                                                                                     | 读取并验证配置，选择和构造认证适配器、映射及客户端，注入既有端口并负责释放。权限裁决、令牌更新、会话建立和恢复都由对应 I 实现。                                                                                                                                                                                                                                                                                                                                                      |

CLI 的 `bindings/check` 是一处必要的传输调整。HTTP Authorization 交给 Center 调用者凭据。原 `tc1` 仍是既有绑定的读回证明，可由该动作在 HTTPS 请求体接收并交回原校验器，凭据字段不进入日志或持久层。继续校验既有项目范围、Center owner subject 和绑定代次。CLI 投影可保留原绑定归属用于比对，认证审计仍识别真实的机器调用者。这样原有两项事实各在原位置校验一次，业务与 Worker 协议无须改动。

## 切换与日常操作

1. **Web**　用户打开任一产品，点登录并完成一次 Logto 认证。访问第二个产品时经同一个 Logto 返回，各应用建立自己的会话并通过原 `me` 入口展示本地身份。保留应用侧 Cookie 写入的 CSRF／同源保护。Hitchlet 的浏览器远程控制继续校验应用会话和原资源授权，服务 bearer 继续走原 SDK 权限边界。退出产品只撤销该应用会话，关闭浏览器或退出不触发归还。
2. **CLI 与 Center**　开发启动配置已备好的情况下，直接运行 CLI 或启动 Center。机器客户端请求短期令牌，凭据来源和刷新对项目与 Ticket 代码透明。首次和重启后都使用同一部署配置与同一业务属主。Center 按持久记录恢复，归还仍通过原 Ticket 操作和原清理证明判定。
3. **成对退役**　待审批后，同一切换交付迁移 Hitchlet GUI、SDK、OpenAPI 与运行手册的 bearer 换 Cookie 路径，以及 TurboCli Console、Center 和 CLI 的 mock/debug 会话入口。保留原 `me` 与应用退出能力，旧浏览器会话在切换时失效。Hitchlet SDK 和 Center 配对制品一起切换；核齐真实调用方及稳定 Consumer 映射后，退役被替代的本地 Consumer bearer 签发、轮换和查询路径。保留 Consumer 管理能力。复用现有会话表，切换时一次性失效旧会话，新会话停止关联旧凭据。配置缺失即明确失败。M2M 密钥轮换归 Logto，撤销该机器的本地映射在应用载入配置后生效，仅轮换密钥时已签发令牌仍按原到期时间结束。机器登记、设备凭据、Worker 绑定和业务清理各走原路径。

本轮之外包括三方登录连接器、新设备授权、细粒度权限矩阵、用户委托、多租户、兼容层、新账本和新增后台任务。IOA、微信、QQ、Google 日后统一由同一个 Logto 接入。

## 实施复审

- **依赖与隐藏。** 两个产品分别在 HTTP 边界接标准库，映射为已有本地身份。业务模型及设备协议保持现有依赖。Hitchlet 的最后管理员保护改用实际身份绑定，避免退役的凭据记录仍被视为可以接管。其事务同时核对现有角色、状态和主体种类。
- **真实入口与恢复。** CLI 的 workspace open 和 project link/status 切换至已配置的机器凭据。绑定读回沿用原证明与项目校验。Center 的配对模块让 SDK、事件分页和 SSE 共用按需令牌来源，并保留镜像发布的既有凭据选择。重启使用原 Consumer、Ticket 和既有恢复逻辑。
- **配置与关闭。** Dev Mode 由隔离部署选择配置文件，Web 和机器接口走同一个 Logto issuer。Web 退出只注销当前应用会话。新会话不再依赖旧 Consumer bearer，设备和 Worker 继续走各自现有可信通道。

## 评审与验收

- **实浏览器 SSO**　同一浏览器分别从两个 HTTPS 地址进入，一次输入凭据，两边显示预期本地身份，Cookie 各自独立。确认退出一边的行为与页面说明一致，原浏览器写入和项目／资源权限仍生效。
- **预配置开箱**　空浏览器状态下运行实际 `workspace open`、`project link/status` 和 Center 拉取、事件/SSE、申请及归还。用短期令牌验证一次到期更新与 SSE 重连。确认范围内动作成功，错误 API 受众、缺少映射或超出原项目范围的请求按原边界拒绝。
- **关闭浏览器，重启 Center**　选择一个已有 Worker、Ticket 与未到期 Lease 的正常任务，关闭浏览器，按现行保留运行的方式重启 Center。确认续跑、事件观察和归还命中同一个 Ticket、Lease、代次与 Consumer，原清理证明成立，没有重复申请或重复扣配额。
- **Hitchlet 独立**　关闭 TurboCli，从 Hitchlet Web 和独立 SDK 完成既有权限内的查询、申请与归还。确认设备和 Runtime Agent 的原通道，及 TurboCli 恢复后 Worker 的原通道。

源码自审覆盖了旧 CLI 会话、绑定证明与 bearer 的传输冲突、SDK 外的事件请求、镜像发布的不同配对凭据，以及重启使用的业务身份。评审待确认的是所选 Logto 中可用的开发账号、两个 Web 应用及测试受众，现役配对凭据对应的 Consumer ID 和项目绑定，以及退役前所有本地 Consumer bearer 调用方。真实 Logto、浏览器 SSO 和真实算力上的重启归还是隔离联验项。协议夹具覆盖已签名输入、受众和身份映射，不能替代这些联验。

标准能力以 [Logto 传统 Web OIDC](https://docs.logto.io/integrate-logto/third-party-applications)、[会话与 SSO](https://docs.logto.io/sessions)、[M2M](https://docs.logto.io/quick-starts/m2m)、[API 访问令牌验证](https://docs.logto.io/authorization/validate-access-tokens) 为准。

## 候选验证记录

- Hitchlet 构建及 GUI 类型检查通过。GUI 179 项、SDK 82 项、身份规则 3 项，以及 HTTP/OIDC 5 项和隔离账本恢复 1 项通过。OIDC fixture 使用实际库和签名，核对回跳、退出、拒绝错误身份、最后管理员保护、同一 Consumer 在账本重开后读取及归还原 Ticket。资源提供方为 Simulator。
- TurboCli 的 Center、CLI、Console 构建及 Center 宿主类型检查通过。定向测试验证预配置凭据、到期更新、workspace open / project status、复用绑定，以及应用原归还命令的重启回放。
- Studio Colima 报告 `Broken` 且 Docker socket 不可用。本次没有启动虚拟机或外部身份服务。官方 Logto 双浏览器 SSO、Center 连真实执行后端后的续跑与归还、正式配对身份和回调配置留待隔离联验。全仓旧认证测试夹具未全部迁移。
