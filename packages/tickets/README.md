# Hitchlet Ticket

Ticket 是消费者获得使用环境的契约。Foundation 负责通用契约、当事人、版本、命令、合法迁移和回执。Hitchlet 在包内为申请、制备、交付、终止和结算定义本领域的动作。Lease 持有使用权和生命周期窗口。Environment 持有原生资源状态和查实证据。跨域动作由后端组装，实际写入经持久化端口完成。

| 调用范围 | 入口 |
| --- | --- |
| 消费者 | SDK 的申请、单票查询、我的 Ticket、提前结束；对获准的票可另外申请子票或使用分配能力。 |
| 其他模块 | `@hitchlet/ticket-admission` 负责受理与放置。 `@hitchlet/tickets` 提供单票生命周期、委派和订阅接口。 `@hitchlet/tickets/termination` 生成版本化终止意图。 `@hitchlet/tickets/fulfillment` 读取和核对履约证明。 |
| 契约与内部实现 | `@hitchlet/tickets/contract` 暴露单票契约操作。包内策略解释合法动作，把终止事实转成领域命令和预期版本。 |

| Hitchlet 的事实 | 提交关系 |
| --- | --- |
| 申请受理 | 排队票、Foundation `Offer` 和申请回执一起成立。 |
| 预留与制备 | Foundation `BeginFulfillment` 与资源分配、租约、容量和原执行意图一起写入。 |
| 交付与首用 | 制备结果经物理检查后同批更新环境、容量、Ticket 就绪和 Lease 的接用窗口。首用在自己的写锁内确认有效期及版本，与 Foundation `Accept` 同时提交。 |
| 归还 | 排队票可直接结束。已分配票保留原资源归属和清理意图，查实缺席后，同事务记录终止、撤销 Lease 并释放容量。Foundation 根据已提交的原回执执行 `ConfirmRecall` 和 `Settle`。 |
| 转授 | 子票从同一 Foundation 根账本签出。父级的授权和期限限制转授范围，归还按现有子契约关系完成。 |

[后端接线](../../docs/HITCHLET-BACKEND-MAP.md) · [SDK 对外契约](../../docs/api-sdk.md) · [SQLite 终止适配](../sqlite/src/tickets/termination-store.ts)
