# `@hitchlet/sdk`

The SDK provides one consumer client for browser and Node.js callers. Contracts and runtime validation come from `@hitchlet/contracts`; SDK methods never expose controller actors, provider handles, storage paths, or internal database records.

```ts
import { HitchletClient } from "@hitchlet/sdk";

const client = new HitchletClient("https://hitchlet.example", {
  auth: { kind: "bearer", token: process.env.HITCHLET_TOKEN! },
});
const { ticket } = await client.tickets.acquire(request, {
  onPrepared: async (command) => saveRecoveryCommand(command),
});
const current = await client.tickets.get(ticket.id);
if (current.status === "ready") {
  const grant = await client.ticketCapabilities.getAccess(ticket.id);
  await useEnvironment(grant);
  await client.tickets.end(ticket.id);
}
```

Cookie authentication uses `auth: { kind: "cookie", csrfToken }`; browser requests include credentials and write requests send `X-CSRF-Token`. The application supplies the session cookie and CSRF token through its session setup. The SDK does not obtain, store, log, or cache authentication material.

For a browser login, `client.session.create(bearerToken)` exchanges the supplied bearer for the server's HttpOnly session cookie and returns the authenticated principal. The bearer is used only for that request, which is never retried. `client.session.me()` reads the current principal, and `client.session.logout()` sends the configured cookie and CSRF token and accepts the API's bodyless `204` response. The host application remains responsible for reading the browser's `hitchlet_csrf` cookie and supplying it through the cookie-mode `csrfToken` provider after reload.

The consumer follows the same Ticket while it is `pending`, uses the environment once the Ticket is `ready`, and keeps reading the Ticket while it is `closing`. `closed` confirms the return. `failed` describes a failed delivery. `list()` finds Tickets owned by the current consumer. Hitchlet handles acceptance, continuation within the accepted lease preferences, expiration, and verified reclamation. A caller can read optional delivery or cleanup evidence via `client.ticketEvidence` when it also manages related resources.

When waiting for capacity, the Ticket has `status: "pending"` and `progress: "queued"`. A `null` `queueDeadline` means the accepted request can wait indefinitely. Set `lease.queueTimeoutSeconds` to request a finite wait. To withdraw a queued request, call `end` on the original Ticket. A closed Ticket with `cleanupStatus: "not_needed"` and no lease was withdrawn before allocation. If the Ticket has an allocation, read cleanup evidence for the original lease and generation.

`resources.cpuMillis`, `resources.memoryMiB` and `resources.scratchMiB` reserve capacity. On Linux Docker, the optional `resources.limits` object can set higher CPU and memory limits within the consumer's authorization. Use the same scratch amount in both places. The accepted request includes `resources.request` and `resources.limit`.

Persist the original request and key in `onPrepared` to recover across process restarts. A rejected persistence callback prevents the write from being sent. Recover a lost application response by calling `acquire` with the original request and key. Recover a lost early-end response by calling `end` with the same Ticket ID and key, then read the original Ticket. A transport error can leave the result unknown. Use the same key and body when retrying.

The client accepts a `fetch` override as its second constructor argument for existing callers, or a `SdkOptions` object for authentication and deterministic wait/fetch dependencies. Responses, requests, and saved prepared commands are validated against shared contracts before use.

Use `client.ticketCapabilities.getAccess()` to request access material. Save the prepared access command before sending and use `resumeAccess()` to recover the same generation and key after an unknown result.

A holder whose Ticket allows delegation can grant a child Ticket to a named consumer. The recipient receives a separate environment and uses their own `client.tickets` to read it. Set `delegable: true` in the child application if the recipient needs to issue another level of grants within their allocation.

```ts
const receipt = await client.ticketDelegations.grant(
  parentTicketId,
  { recipientId, request: childRequest },
  { onPrepared: saveDelegationCommand },
);

const children = await client.ticketDelegations.list(parentTicketId);
await client.ticketDelegations.recall(parentTicketId, receipt.ticketId);
```

The persistence callback receives `parentTicketId`, `request`, and `idempotencyKey` before the grant is sent. For a lost response, recover those same values from durable storage or `ComputeClientError.recovery.preparedDelegation` and pass them to `grant` again. The receipt echoes the original key. `recall` begins return of the child and its descendants. Use `list` to observe the child's phase while cleanup finishes.

管理端通过 `client.admin.machines()` / `machineDryRun(machineId)` 读取机器、
Node、容量池和活跃 Allocation 依赖树。`previewHumanUsePolicy(machineId,
{expectedVersion, policy})` 只预演，`updateHumanUsePolicy(machineId, body, key)`
以版本 CAS 保存；`updateNodeAdmissionMode(nodeId, {expectedVersion, mode, reason}, key)`
显式选择 `observed_host` 或常开手工预算试用。这两个写入使用管理恢复白名单：在 `onManagementPrepared` 保存原请求，响应丢失后以 `resumeManagement(command)` 原版本/body/key恢复。写命令不自动重试；不能用新版本重放旧意图。策略中 `systemReserve` 已含
`humanReserved`，attended/unattendedMaximum 指物理根池占用包络（含底座），
不对嵌套子池再扣一次。partial Host 仅在明确有限有人预算下准入且显示未知负载；
人工试用与这种可信观测路径有独立解释，均不宣称支持自动电源或离线截止。

`client.admin.powerConfiguration(machineId)` returns the strict management power
projection. `previewPowerPolicy` and `updatePowerPolicy` accept
`{expectedVersion, policy}`; only the latter persists. `updatePowerCapabilities`
accepts `{expectedMachineVersion, conclusions}` with unsupported/unverified values
only. `updateSmartPlugBinding` accepts `{expectedMachineVersion, binding|null}`;
the binding uses exact device ID/MAC and fixed endpoint/secret-version references,
never plaintext credentials. `powerPreviews`, `powerPreview`, `startPowerPreview`
and `advancePowerPreview` expose persistent, explicitly synthetic cycles. Advance
uses `{expectedVersion,event}`; events are evaluate/cancel, simulated local
shutdown acceptance, simulated off confirmation, bounded wake, or exact plug
readback/off-result-unknown. All are admin-only; writes take an explicit key and
are not automatically retried. Query the original cycle/configuration after an
uncertain response. D22a never sends real power commands, marks hardware verified,
changes real Machine power/admission, or creates a real Agent receipt. Restore
supply responsibility survives cancellation, policy changes and restart with its
original minimum 600-second off deadline. See design section13 for the full schema
and dry-run/actual execution boundary.

授权紧急吊销通过 `profileRevisions(kind, profileId)` 选择当前或历史不可变修订，
`previewGrantRevocation({profileKind, profileRevisionId, expectedProfileVersion, reason})`
只读预览，`revokeGrants(body, key)` 明确执行。后者支持相同管理准备/恢复协议；
服务端在一个事务内重新枚举影响、逻辑Profile CAS、写永久吊销与Ticket/validation终止意图，
并保存原回执。HTTP200及 `profile.revoke` succeeded只表示意图已持久化，后续
allocation.cleanup查实删除前Claim仍保留；NAS源与共享输出不删除。底座/VM依赖当前阻止执行并披露原因。

`onManagementPrepared` / `resumeManagement` 只适用于 contracts 的
`managementRequestContract` 白名单；当前权限与CSRF会在重放前再次检查。
一次性凭据、access、Host配对、系统/电源等各自专用协议不属于此通用恢复白名单；
不能把Ticket的 `onPrepared` 和原请求重放 当成所有写入的统一机制。

Existing scoped `admin.management.operations()` and `timeline(ticketId)` expose optional `firstExecutionFailure` metadata: provider, fixed stage/category, HTTP status when present, original operation ID, observation time and attempt. This historical failure is independent of the current operation state; no raw request, target URL, provider response or credentials are projected.

Local SDK pair preparation compares source/output hashes, exact package versions and the SDK's contracts content fingerprint. Caller-supplied `HITCHLET_BUILD_REVISION` labels are recorded separately for each package and do not block matching content.
