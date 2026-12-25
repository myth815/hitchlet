# Hitchlet

**搭个便车：凭票上车，用完下车。**

*Hop on spare compute. Leave it ready for the next rider.*

Hitchlet 将闲置计算资源变成可申请、可归还的临时环境。Agent、开发工具或人工使用者申请一张 Ticket；系统分配隔离环境、维护租约，并在归还或到期后回收资源。

它是业务无关的资源管理系统，不负责执行或理解租客的具体任务。持久数据保存在授权 NAS 或外部存储，临时环境用完即回收。

## OCI 制品源

自建部署使用 `docker compose up -d` 启动 Hitchlet 和私有 OCI Registry。首次启动自动登记 `http://127.0.0.1:5000`，这是 Controller 与 Registry 共享的容器回环地址。已有源配置优先。Registry 数据保存在独立的 `hitchlet-registry` 卷，Controller 账本保存在 `hitchlet-data` 卷。迁移时保留两个卷。其他站点可在「源管理」下载 VM 模板并重新发布。

管理员在「Hitchlet 根节点 → 配置」设置团队私有 Registry 的 URL、用户名和密码，并验证目录读取权限。控制器加密保存凭据。

「源管理」直接读取该 Registry 的仓库、版本和 OCI manifest。从流水线直接推送的制品刷新后即可看到。通过「发布制品」上传工具包或 VM 模板时，控制器向同一个 Registry 推送并回读摘要。本地数据库仅保存源连接配置。

`HITCHLET_OCI_CACHE_ORIGIN` 可配置私有云的 NORA 缓存地址。源管理的目录和上传始终使用源站。流水线可按完整仓库地址和 manifest digest 拉取制品。

## 当前状态

**M2 Docker 正式交付已通过独立验收，承诺限于已验证的部署组合。** 当前采用原生 Docker SSH 接入、镜像验证后发布、独立容器与 SSH 凭据、Ticket 全生命周期、恢复回收、授权持久存储、备份恢复、完整管理 API、TypeScript SDK 与中文 GUI。实现测试已通过；干净安装、正式 Dockerfile、实际浏览器及真实 Docker/NFS 闭环均已验证。实际 Mac Host 已通过可信观测进入正式准入，部分观测仅在显式批准的有人预算内接单，未知、压力和过期证据会阻止新增。逐节点证据与限制见[交付验收](docs/DOCKER-ACCEPTANCE.md)。

Docker、Tart macOS / Ubuntu ARM、Hyper-V Windows x64 已分别有真实租用与回收证据；Ubuntu Docker 模板还完成了 Vesta / Prism 服务生命周期验收。Windows 默认开发模板已重建为 guest 管理员。各临时验收栈已关闭，这些事实不代表已经提供常驻统一服务。当前正式上线冲刺重点是新 Mac / Windows 的全自动接入、默认模板准备和跨机分配，现存缺口及验收边界见 [正式交付核查](docs/RELEASE-READINESS-2026-11-05.md)。家庭受信任 VM 默认 NAT，Softnet 为可选能力；Docker 既有隔离行为不变。

设备配置里的[电源与策略](docs/ENVIRONMENT-POWER.md)支持备用调度、空闲关机、按需唤醒和可选的独占智能插座。节能托管默认关闭。

StudioARM / Colima Docker 与 Runtime 镜像的发布候选准备和后续验收边界见[Studio ARM 发布候选](docs/STUDIO-ARM-RELEASE-CANDIDATE.md)。

## 能力

- **租约性能**：租客可在原 Ticket 开关 Linux Docker 监控，调整采样频率并查看携带 Docker OOM 事件的历史。见[租约性能监控](docs/LEASE-PERFORMANCE.md)。
- **凭票使用**：申请、排队、资源预留、准备、接用、续租和归还，异常状态可恢复。
- **独立环境**：每次申请独立的容器或已支持的虚拟机；回收完成才释放资源额度。
- **镜像目录**：管理不可变镜像版本、兼容能力、验证与发布状态。
- **人机共用**：尊重人的登录状态、保留资源和维护策略；只有经过验证的机器才启用自动节能与网络唤醒。
- **看得见的调度**：GUI 展示机器、节点、Ticket、操作进度与等待原因。

## 技术方向

| 部分 | 选择 |
| --- | --- |
| 自研服务、代理与 SDK | TypeScript / Node.js |
| 控制数据库 | 本地 SQLite，单控制实例 |
| GUI | React / Vite，与 API 同源发布 |
| 首个后端 | 原生 Docker Engine（SSH） |
| VM 后端 | Windows x64 Hyper-V、Apple Silicon 上的 Tart |

## 当前架构与权威索引

后端 `apps/backend`（工作区包 `@hitchlet/backend`）是一个常驻进程。`src` 按启动装配、入口和跨域用例组织。领域规则和公开端口从仓库根目录的 `packages/` 引用。SQLite 持有一个本地账本，由经核实的资源事实决定容量和所有权。GUI 通过 SDK 与共享契约调用后端。详见[后端源码与业务所有权](docs/HITCHLET-BACKEND-MAP.md)。

| 责任 | 当前权威 |
| --- | --- |
| DTO、运行时校验、可恢复管理命令白名单 | `packages/contracts/src`；管理协议在 `admin.ts` / `management.ts`，OpenAPI复用这些schema |
| 浏览器/Node传输、认证与原命令恢复 | `packages/sdk/src`；GUI只通过SDK访问控制器 |
| HTTP认证、CSRF、角色投影与响应 | `bootstrap/app.ts` 装配，`entrypoints/` 注册传输入口 |
| 用例与恢复编排 | `apps/backend/src/workflows` 协调跨域流程，领域包提供规则和所需端口 |
| 持久事务与版本fence | `@hitchlet/sqlite` 运行 SQLite Worker；实际 DDL 以 [当前结构](packages/sqlite/src/schema.sql) 为准 |
| 原生执行、Runtime/Host协议 | `packages/execution-engine`、专用 Provider 与 `apps/runtime-agent`；`apps/backend/src/bootstrap/providers` 注入原生连接和身份 |
| 部署与运维 | [运行手册](docs/runbook.md)、[Docker 验收记录](docs/DOCKER-ACCEPTANCE.md) |

设计目录描述行为和后置扩展；设计内部类型不是SQLite行对象的一对一映射。JSON合同、manifest、证据和结果保存在既有JSON列，关联与关键不变量由SQL列、约束和短事务共同维护。`GET /healthz` 返回控制器的 `status`、`executionMode` 和 `recoveryState`。计算节点健康与接单能力由节点观测和准入规则判断。

## 架构与模块封装规范

Hitchlet 采用基于领域驱动设计的模块化单体。业务能力按职责封装到工作区包，通过公开契约协作。后端入口装配模块、数据库与 Provider，协调跨模块用例。以下要求适用于新功能和修改涉及的既有路径。

### 开工前确定业务边界

- 写清用例、调用方和可观察结果。先核对已有模块、共享 Contract 和 Foundation 能力，明确本次复用、扩展或新增的部分。
- 对涉及的模块列出职责、持有的状态、状态转移、合法动作和必须保持的业务规则。标明谁裁决规则、谁提供事实、哪个事务能写入哪些状态。每条业务裁决有明确的唯一归属。
- 列出公开接口、允许依赖和涉及的写入范围。接口按模块内部、消费模块和用户／SDK 三层暴露。公开动作写明输入、结果、可调用状态、失败和重复调用行为。只有存在实际调用方的能力才扩大可见范围。
- 写清跨模块动作的提交、失败和恢复语义。需要一起成功的写入归到同一事务。产生外部副作用的动作明确持久意图、执行身份、验证证据和结果未知时的恢复路径。

### 模块、契约与装配

- **领域包持有业务规则。** 有生命周期的对象负责自身状态、合法动作和不变量。调用方通过有业务含义的方法请求状态变化，不能直接设置领域对象的阶段。模块粒度以可解释的职责、明确的依赖和可独立验证的行为为准。
- **跨模块只经过公开包入口。** `package.json` 的 `exports` 声明公开路径，实际导入与声明的依赖一致。工作区生产依赖同时列入各包的 TypeScript `references`，仅测试使用的依赖放入 `devDependencies`。保持生产依赖无环。包内私有实现、数据库行对象和适配器内部结构留在各自边界内。
- **契约使用业务语言。** 公开 DTO、运行时校验及确有跨模块消费者的协作接口归 `@hitchlet/contracts`。领域拥有这些命令和事实的语义。SQLite、HTTP、文件系统、时钟和厂商 API 由相应适配器接入。持久化端口表达读事实、提交意图和返回回执所需的最小能力。更换数据库时，修改集中在存储适配与装配层。
- **后端负责用例编排。** Backend 选择实现、接入 HTTP／后台入口、调用各模块并确定提交顺序。领域裁决来自对应模块。SQLite 适配器负责持久化、锁内版本和截止校验、CAS、原子写入与回执读回。HTTP 层负责传输鉴权、输入校验、调用与响应映射。GUI 通过 SDK 使用公开契约。
- **保持写入一致性。** 业务动作由领域确定，写入时复核决定所依赖的版本、时间和身份。用幂等键和原操作身份恢复未知结果。需要原子成立的变化在同一事务中写入，事件用于在提交后传播已成立的事实。实际副作用的完成以匹配的原生证据为准。资源归还以查实原分配缺席为容量释放条件。

**数据库替换约定。** 业务端口以一个完整业务动作定义事务，例如确认交付、首次接用、归还并释放容量。接口使用领域事实、写入意图、冲突和回执。SQLite 的查询、JSON 表达式、时间与锁行为留在适配器。新增 PostgreSQL 等适配器时，复用这些端口，用相同的行为用例核验成功、并发冲突、等锁后的截止判断、失败回滚和重放。查询构建器可以用在适配器内部。

Hitchlet 的典型分工是 Ticket 决定契约状态，Lease 决定首用、使用权和续租，Environment 判断技术可用性与物理交付、回收证据。Backend 把各领域裁决接入共同事务，SQLite 复核并落账。查实原资源已不存在后，在同一事务记录归还终态和释放容量。Foundation 契约结算可根据已提交的证据恢复。详见 [生命周期与事务约定](docs/HITCHLET-PACKAGE-BOUNDARIES.md#ticketenvironment-与-lease-的生命周期)。

### 实现与验收

1. **按实际依赖核查边界。** 复核包的 `exports`、实际导入、依赖方向、状态写入者以及数据库和 Provider 的引用位置。确认同一业务裁决没有在调用方、存储或展示层出现第二套实现。
2. **从公开入口验证单模块。** SQL 事务测试归存储适配器，网络规则及原生回执测试归 Runtime Agent，跨域验收归实际组合方。 构建改动的包及其依赖，用测试替身或隔离适配器检查合法和非法动作、状态推进及可见结果，并运行受影响的契约和调用方测试。
3. **验证组合后的结果。** 涉及跨模块或持久化的变更，覆盖原子提交、失败回滚、并发及同一操作的恢复。通过正式入口跑受影响的主流程。涉及真实 Provider 能力时使用对应的隔离实机，并保留实际验证的链路、结果和剩余缺口。
4. **沿用工程约定。** 按 [AGENTS.md](AGENTS.md#实现与验证) 使用 TypeScript 严格检查和 Foundation 代码风格。开发中按改动范围做定向验证。推送统一基线前按现有流程复验全仓。

设计依据可参阅 [DDD 参考](https://www.domainlanguage.com/ddd/reference/)、[端口与适配器](https://alistair.cockburn.us/hexagonal-architecture) 和 [Parnas 的模块分解论文](https://doi.org/10.1145/361598.361623)。

## 从这里开始

- [Hitchlet 后端模块拆分实施计划](docs/HITCHLET-BACKEND-MODULARIZATION.md)
- [工作区包与数据库边界](docs/HITCHLET-PACKAGE-BOUNDARIES.md)
- [混合云与环境交付开工计划](docs/HITCHLET-HYBRID-IMPLEMENTATION.md)
- [Hitchlet 前端重写施工计划](docs/HITCHLET-FRONTEND-REWRITE.md)
- [资源工作台与私有云引擎部署计划](docs/RESOURCE-WORKSPACE-PLAN.md#私有云从-os-节点部署引擎与创建环境)
- [设计背景与历史计划](docs/design/README.md)
- [从空目录安装、Docker 接入与运维手册](docs/runbook.md)
- [实际管理 API、SDK 与错误恢复](docs/api-sdk.md)
- [租客环境需求、实现登记与等待语义](docs/ENVIRONMENT-SELECTION.md)
- [消费者公开类型](packages/contracts/src/public.ts)从 `@hitchlet/contracts/public` 导入，客户端从 `@hitchlet/sdk` 导入。
- [SDK 使用说明](packages/sdk/README.md)与[独立消费者安装及调用示例](packages/sdk/examples/README.md)
- [SQLite 数据模型](packages/sqlite/src/schema.sql)与[存储说明](packages/sqlite/README.md)
- [设计验证记录](docs/design/VERIFICATION.md)（历史资料）

从仓库根目录构建后端及其依赖，再验证实际数据库初始化、存储事务和备份恢复。

```sh
pnpm --filter @hitchlet/backend... build
pnpm --filter @hitchlet/sqlite exec vitest run test/initialization.test.ts
pnpm --filter @hitchlet/backend exec vitest run test/storage.test.ts test/maintenance.test.ts
```

这些测试使用临时账本。真实节点能力按[运行手册](docs/runbook.md)核验。

## 本地运行

需要 Node.js 24 LTS 与 pnpm 10；不依赖 OpenClaw 或其他宿主项目。按 [运行手册](docs/runbook.md)从空目录安装依赖、显式初始化 Simulator 并领取测试凭据，再启动 API 与 GUI。开发 GUI 使用 `http://localhost:5173`；构建后可由控制器同源发布。Compose 默认禁用执行器并要求 HTTPS 代理以使用安全会话；真实 Docker 使用已配置密钥的 `compose.docker.yaml` 覆盖，详细顺序见手册。管理工作台提供总览、授权 Ticket/操作、后端/Node、profiles、消费者/配额、镜像登记/缓存和既有维护入口。每台新机器仍需按 D25 逐节点取证；本轮未给人的电脑安装开机服务或开启实际电源自动化。

### Go 设备服务和租客 CLI

[apps/device-agent](apps/device-agent) 是 `hitchlet` 二进制的源码。设备登记和运行在租约内的 CLI 共用这里的命令与构建。toolpacks 仓库用 `HITCHLET_DEVICE_BINARIES` 指向以下构建的输出目录。

```sh
docker build --target device-artifacts --output type=local,dest=./dist/device-binaries .
```

## 参与开发

先阅读本文件的[架构与模块封装规范](#架构与模块封装规范)、设计中的模块边界、开发任务及验收条件。按当前实际交付范围推进，复用已验证的租约和后端能力；云计费、多控制端高可用及快照池不作为本次家庭节点接入的前置。

欢迎通过 Issues 讨论问题和改进，通过 Pull Requests 提交变更。

## License

[MIT](LICENSE)
