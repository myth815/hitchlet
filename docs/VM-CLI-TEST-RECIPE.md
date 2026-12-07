# 租客按需求选择环境：可重复的 VM CLI 测试配方

本配方复用公开 SDK。消费者负责源码、命令、结果质量和重跑，平台负责环境、Ticket、租约和真实回收。旧手动租约 CLI 作为 [Simulator 回归夹具](../packages/sdk/test/fixtures/resumable-tenant.md) 保留。

## 当前可复用的证据与运行条件

Studio 已完成 Tart 2.41.1 / Tahoe macOS 26.6.2 / arm64、4 vCPU / 8 GiB 的正常注册、资格、镜像验证发布及一张真实 CLI Ticket。记录见 [实机验收](TART-STUDIO-CLI-ACCEPTANCE-2026-11-03.md)。工具、封存模板与缓存保留；临时控制面和 Runtime 已关闭，临时认证已清理。旧测试 URL、Ticket 和目录 ID 不是持续在线服务的接入承诺。 Ubuntu 24.04.5 / Linux ARM 的同一固定 CLI 用例也已真实通过，见 [Linux 验收](TART-LINUX-ARM-ACCEPTANCE-2026-11-03.md)；其 4 vCPU / 4 GiB / 20 GB 模板已保留。选择该版本时申请 Linux 和 4096 MiB 内存，镜像版本仍来自当前 catalog。Linux 报告的 MemTotal 扣除内核保留，不把它当分配值不足。两次测试分别为独立临时栈，均已关闭。

下一次运行由运维在具体允许的范围内开启专属服务和认证，返回当前 origin、授权 catalog 和配套 SDK/contracts。消费者不负责注册主机、重建账本或修改网络。现有 Docker 影音服务仍为 `0039abe` 合同：它不接受新 `guestOs` 请求字段。新服务兼容旧 Docker 请求，不等于旧服务能接受新字段；不自动升级现有服务。

2026-11-05 已另行完成 8 vCPU / 16 GiB / 100 GB Ubuntu ARM Docker 模板的真实资格、正常验证发布，以及同票 Vesta/Prism 两次服务启停与重启数据保留，见 [Docker 服务实机回归](TART-DOCKER-SERVICES-ACCEPTANCE-2026-11-05.md)。模板内为 Docker 29.9.3、Compose 5.7.0；它是消费者在 Tart VM 内使用 Docker 的已验证选择。临时栈已关闭，不能把历史 image version 或 Ticket 直接当作当前接入信息。

## 1. 申请并等待环境

从当前授权 catalog 选择镜像和网络。构造已验收的资源需求，例如 macOS ARM64、4 vCPU、8 GiB，或 Ubuntu ARM64、4 vCPU、4 GiB。使用 [SDK](../packages/sdk/README.md) 的 `client.tickets.acquire`，发送前保存 `onPrepared` 给出的原请求和幂等键。响应丢失时用原请求和键重试，取得 Ticket 后查询同一 ID，等到 `ready`。环境要求无法满足时以原 Ticket 的状态和原因作准。

## 2. 使用已交付的环境

通过 `client.ticketCapabilities.getAccess` 获取访问材料，使用 API 提供的 SSH 指纹核验服务端。Hitchlet 负责接用、续期和到期，消费者用 `client.tickets.get` 读取当前使用窗口，按已确认的期限安排命令和业务检查点。连接失败后，先核对原任务结果和原 Ticket。需要恢复访问时用 `resumeAccess` 重放原代次和幂等键。

用普通 SSH 或 SFTP 传固定 Git bundle 与校验清单、运行消费者命令、收集日志和报告。现有 [SSH 探针](../packages/sdk/examples/ssh-access-adapter.mjs) 仅检查连通与 UID/GID。短期访问材料留在内存中。

## 3. Vesta CLI 的已验消费者配方

已验固定 commit：`6eeaf78426eb77efbc1a6e28595be5c3adf97743`。Node 24.21.0、pnpm 10.28.2；不是任何分支最新状态或整个 Vesta 多平台测试承诺。

消费者先从该版本的干净 Git checkout 导出 bundle 和 SHA256，再传入本票 guest 自有目录。在 guest clone / detach 后再核 commit、tree 和初始工作树。不要用无 `.git` 的源码 tar：该测试读取 `git rev-parse HEAD`。不复制宿主 node_modules、Git 登录或个人工作区。

以下步骤均在本票 guest 的消费者 checkout 运行；工作目录、输入 bundle、结果目录由消费者指定，不能写日常用户工程：

```sh
pnpm install --filter @vesta-ai/cli... --frozen-lockfile --ignore-scripts
node --input-type=module -e "import{mkdirSync,symlinkSync,existsSync,realpathSync}from'node:fs';import{createRequire}from'node:module';import{dirname,resolve}from'node:path';const r=createRequire(resolve('tools/cli-launcher/package.json'));const target=dirname(r.resolve('typescript/package.json'));const link='tools/cli/node_modules/typescript';mkdirSync('tools/cli/node_modules',{recursive:true});if(existsSync(link)){if(realpathSync(link)!==realpathSync(target))throw Error('typescript_link_mismatch')}else symlinkSync(target,link,'junction');"
npm install --prefix "$TEST_ROOT/yaml" --ignore-scripts --no-audit --no-fund --package-lock=false yaml@2.8.3
export NODE_PATH="$TEST_ROOT/yaml/node_modules"
pnpm --filter @vesta-ai/cli build
node --test --test-reporter=tap \
  --test-name-pattern='^public CLI closes native shared build, explicit IO, candidate cwd and literal argv in one request$' \
  tools/cli/test/domain-flow.test.ts
```

TypeScript 链接可能已由 pnpm 创建，核同一目标后复用，不重复创建或覆盖未知链接。所有准备和测试 stdout/stderr 写到消费者结果目录；记录命令退出码。模板准备若有 guest 写入，先 sync、正常关机，再封存；不靠硬 stop 后立即哈希来假定写入已持久化。

消费者结果清单至少包含：源 commit/tree、test 与 lockfile SHA256、实际 guest OS/arch/CPU/内存、Node/pnpm/Git 版本、TAP、退出码、各结果文件 bytes/SHA256，以及 Ticket/generation 与 confirmed expiry。该用例会清自己的 fixture，因此外层 TAP/报告必须放在 fixture 外。先在 guest 生成结果清单，SFTP 取回小结果并逐项核对，不下载整个 guest 工作盘。

## 4. 结束并核对归还

保存且回读业务输出后，用 `client.tickets.end(ticketId)` 提前结束原票。放弃业务时也用同一入口。通过 `onPrepared` 保存原结束请求，响应未知时重放原票和原幂等键。持续查询同一张票，`closing` 表示尚在归还，`closed` 表示归还已确认。集成方可读取 `ticketEvidence.cleanupProof` 核对原分配。运维继续核对原生 VM 缺席、容量归零与相关临时服务。此前的真实 macOS 和 Ubuntu ARM 证据保留在各自验收记录里。

## Docker 影音接入

影音线确认现有 catalog、Ticket 生命周期、环境访问、SSH/SFTP 和持久存储足够，不需要平台业务 API。镜像按实际 Engine 可达的固定 manifest 使用，loopback registry 不当跨主机地址。源码修正后需重新制品化，不能沿旧 digest 宣称包含新代码。

工具与任务仍由 AI/消费者选择：FFmpeg/ffprobe、FLAC/metaflac、sacd_extract、需要时的 MKVToolNix/MakeMKV，或既有 MediaToolbox 六个 CLI。大媒体留持久位置，收小报告与流式 hash；真实 NAS、外部服务和凭据只按具体任务授予。本次没有访问媒体、更新镜像或创建真实挂载。

## 已验证的新CLI单元格

`5e6dba54f3fcd2f52f2c66fda6a6d2dd86946c3d`的`tools/cli/test/governance.test.ts`、pattern=`governance text`已在保留Ubuntu ARM模板的真实票内通过3项，见[新用例验收](VESTA-GOVERNANCE-VM-2026-11-04.md)。这与上文旧固定commit的一项domain-flow证据分开。复用封存模板内基线bundle，只传4512-byte增量；下一任务仍固定自己的源码和测试，不把这个临时测试输入扩成平台业务编排。
