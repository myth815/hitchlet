import { AuthorizedAcquire } from "./AuthorizedAcquire.js";
import React, { type FormEvent } from "react";
import type {
  AcquireRequest,
  HitchletClient,
  ImageSummary,
  ConsumerTicketSummary,
} from "@hitchlet/sdk";
import {
  consumerTicketLabel,
  dateLabel,
  reasonLabel,
  terminalLabel,
} from "./format.js";
import { decodePrepared, preparedHint, type SavedCommand } from "./prepared.js";

export function LoginPanel({
  token,
  onToken,
  onSubmit,
  loading,
  submitting = false,
}: {
  token: string;
  onToken: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  loading: boolean;
  submitting?: boolean;
}) {
  return (
    <section className="login-card">
      {loading ? (
        <div className="skeleton">正在恢复会话…</div>
      ) : (
        <>
          <div className="section-kicker">安全登录</div>
          <h2>登录 Hitchlet</h2>
          <p className="muted">
            使用部署时领取的访问令牌登录。令牌不会保存在浏览器存储中。
          </p>
          <form onSubmit={onSubmit}>
            <label>
              访问令牌
              <input
                autoComplete="off"
                type="password"
                value={token}
                onChange={(event) => onToken(event.target.value)}
                placeholder="粘贴一次性显示的 token"
                required
              />
            </label>
            <button
              className="primary-button"
              disabled={!token.trim() || submitting}
            >
              {submitting ? "正在登录…" : "创建安全会话"} <span>→</span>
            </button>
          </form>
        </>
      )}
    </section>
  );
}

export function TicketListPanel({
  tickets,
  loading,
  error,
  phase,
  hasCursor,
  hasPreviousCursor,
  nextCursor,
  selectedId,
  onRefresh,
  onPhase,
  onPrevious,
  onNext,
  onSelect,
  onAcquire,
}: {
  tickets: readonly ConsumerTicketSummary[];
  loading: boolean;
  error: string;
  phase: string;
  hasCursor: boolean;
  hasPreviousCursor: boolean;
  nextCursor: string | null;
  selectedId: string | null;
  onRefresh: () => void;
  onPhase: (phase: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  onSelect: (id: string) => void;
  onAcquire: () => void;
}) {
  return (
    <section className="ticket-section workbench-list" aria-label="Ticket 列表">
      <div className="section-title-row">
        <div>
          <h2>
            我的 Ticket <span className="count">本页 {tickets.length}</span>
          </h2>
        </div>
        <button className="secondary-button" onClick={onRefresh}>
          刷新列表 ↻
        </button>
      </div>
      <div className="filter-row">
        {phase ? (
          <button onClick={() => onPhase("")}>查看全部 Ticket</button>
        ) : null}
        <div className="pager">
          <button disabled={!hasCursor || loading} onClick={onPrevious}>
            {hasCursor && !hasPreviousCursor ? "返回第一页" : "上一页"}
          </button>
          <button disabled={!nextCursor || loading} onClick={onNext}>
            下一页
          </button>
        </div>
      </div>
      {error && tickets.length ? (
        <p role="alert" className="error-inline">
          刷新失败，以下为上次结果；请重新读取后判断状态。
        </p>
      ) : null}
      {loading && !tickets.length ? (
        <div className="skeleton">正在读取 Ticket…</div>
      ) : error && !tickets.length ? (
        <div className="error-inline" role="alert">
          列表读取失败：{error}。请重试刷新列表。
        </div>
      ) : tickets.length ? (
        <div className="ticket-list">
          {tickets.map((item) => (
            <button
              key={item.id}
              className={`ticket-row workbench-record ${selectedId === item.id ? "selected" : ""}`}
              aria-current={selectedId === item.id ? "true" : undefined}
              onClick={() => onSelect(item.id)}
            >
              <span
                className={`phase-dot phase-${item.status === "pending" && item.phase === "ready" ? "provisioning" : item.phase}`}
              />
              <span className="ticket-main">
                <b>{consumerTicketLabel(item.status, item.progress)}</b>
                <small>{item.id}</small>
              </span>
              <span className="ticket-meta">
                <small>更新于 {dateLabel(item.updatedAt)}</small>
                {item.terminalReason ? (
                  <small>{terminalLabel(item.terminalReason)}</small>
                ) : item.reason ? (
                  <small>{reasonLabel(item.reason)}</small>
                ) : null}
              </span>
              <span className="row-arrow">查看详情 →</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <b>{phase ? "当前筛选下没有 Ticket" : "还没有 Ticket"}</b>
          <p>
            {phase
              ? "切换阶段筛选可查看其他票据。"
              : "选择镜像并申请，随后在这里查看进度和归还。"}
          </p>
          {!phase ? (
            <button className="primary-button" onClick={onAcquire}>
              申请第一个环境
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function AcquirePanel(props: {
  target?: { readonly nodeId: string; readonly kind: "container" | "vm" };
  images: readonly ImageSummary[];
  canOperate: boolean;
  busy: boolean;
  blocked: boolean;
  onAcquire: (request: AcquireRequest) => void;
  client: HitchletClient;
  onError: (error: unknown) => void;
}) {
  return <AuthorizedAcquire {...props} />;
}

export function RecoveryPanel({
  commands,
  busy,
  onResume,
}: {
  commands: readonly SavedCommand[];
  busy: boolean;
  onResume: (command: SavedCommand) => void;
}) {
  if (!commands.length) return null;
  return (
    <section className="recovery-section">
      <div className="section-kicker">结果不确定时继续</div>
      <h2>
        待恢复操作 <span className="count">{commands.length}</span>
      </h2>
      <p className="muted">
        这些请求已在第一次发送前保存。恢复会原样重放同一请求和幂等键，不会自动新建申请。
      </p>
      {commands.map((item, index) => {
        const hint = preparedHint(item.command);
        const supported = decodePrepared(item.command) !== undefined;
        return (
          <div
            className="recovery-row"
            key={hint.idempotencyKey ?? `${item.savedAt}-${index}`}
          >
            <div>
              <b>
                {hint.kind ?? "未知格式"} ·{" "}
                {hint.ticketId ?? "新申请或未知 Ticket"}
              </b>
              <small>
                {hint.idempotencyKey
                  ? `key ${hint.idempotencyKey} · `
                  : "缺少幂等键 · "}
                保存于 {dateLabel(item.savedAt)}
              </small>
            </div>
            {supported ? (
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => onResume(item)}
              >
                恢复原操作
              </button>
            ) : (
              <small>原协议已退役，请从「我的 Ticket」核对结果。</small>
            )}
          </div>
        );
      })}
    </section>
  );
}
