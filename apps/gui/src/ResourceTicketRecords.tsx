import { useCallback } from "react";
import type { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import { phaseLabel } from "./format.js";
import {
  Observation,
  rethrowUnauthorized,
  useManagementRead,
} from "./ManagementUI.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

interface ResourceTicketReader {
  readonly client: HitchletClient;
  readonly navigate: Navigate;
  readonly onUnauthorized: (failure: ComputeClientError) => void;
}

/**
 * Lists tickets assigned to one registered runtime.
 * @param props - The scoped reader and the selected runtime ID.
 * @returns The latest visible tickets and a link to the existing filtered list.
 */
export function HostedResourceTickets({
  client,
  nodeId,
  navigate,
  onUnauthorized,
}: ResourceTicketReader & { readonly nodeId: string }) {
  const load = useCallback(
    () =>
      client.admin.management
        .tickets({ nodeId, limit: 8 })
        .catch((failure: unknown) =>
          rethrowUnauthorized(failure, onUnauthorized),
        ),
    [client, nodeId, onUnauthorized],
  );
  const result = useManagementRead(load);
  return (
    <section className="workbench-section" aria-label="承载的 Ticket">
      <h3>承载的 Ticket</h3>
      {result.error ? (
        <Observation at={result.at} error={result.error} />
      ) : !result.data ? (
        <p role="status">正在读取 Ticket…</p>
      ) : result.data.items.length === 0 ? (
        <p className="muted">没有可见的关联 Ticket。</p>
      ) : (
        <>
          <ul className="resource-ticket-list">
            {result.data.items.map((ticket) => (
              <li key={ticket.id}>
                <a
                  className="workbench-link"
                  href={workspaceHref("tickets", ticket.id, {
                    scope: "managed",
                    nodeId,
                  })}
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                  title={ticket.id}
                >
                  {ticket.id.slice(0, 8)} · {phaseLabel(ticket.phase)}
                </a>
              </li>
            ))}
          </ul>
          <a
            className="workbench-link"
            href={workspaceHref("tickets", null, { scope: "managed", nodeId })}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            查看该引擎的全部 Ticket
          </a>
        </>
      )}
    </section>
  );
}

/**
 * Shows the latest lifecycle activity recorded for the linked contract.
 * @param props - The scoped reader, associated Ticket ID and its relationship to this resource.
 * @returns The existing Ticket timeline summarized in the resource ledger.
 */
export function ResourceTicketTimeline({
  client,
  ticketId,
  heading,
  navigate,
  onUnauthorized,
}: ResourceTicketReader & {
  readonly ticketId: string;
  readonly heading: string;
}) {
  const load = useCallback(
    () =>
      client.admin.management
        .timeline(ticketId)
        .catch((failure: unknown) =>
          rethrowUnauthorized(failure, onUnauthorized),
        ),
    [client, ticketId, onUnauthorized],
  );
  const result = useManagementRead(load);
  return (
    <section className="workbench-section" aria-label={heading}>
      <h3>{heading}</h3>
      {result.error ? (
        <Observation at={result.at} error={result.error} />
      ) : !result.data ? (
        <p role="status">正在读取时间线…</p>
      ) : (
        <>
          <p>
            {result.data.events.length} 条事件 · {result.data.operations.length}{" "}
            条执行记录
          </p>
          {result.data.events.length ? (
            <ul className="resource-ticket-list">
              {[...result.data.events]
                .sort((left, right) => right.occurredAtMs - left.occurredAtMs)
                .slice(0, 4)
                .map((event) => (
                  <li key={event.id}>
                    {new Date(event.occurredAtMs).toLocaleString("zh-CN")} ·{" "}
                    {event.type}
                  </li>
                ))}
            </ul>
          ) : null}
        </>
      )}
      <a
        className="workbench-link"
        href={workspaceHref("tickets", ticketId, { scope: "managed" })}
        onClick={(event) => followWorkspaceLink(event, navigate)}
      >
        查看完整 Ticket 时间线
      </a>
    </section>
  );
}
