import React from "react";
import { ComputeClientError, type HitchletClient } from "@hitchlet/sdk";

interface LegacyEnvironmentLinkProps {
  readonly client: HitchletClient;
  readonly environmentId: string;
  readonly consumerId: string;
  readonly onResolved: (ticketId: string | null) => void;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}

/**
 * Resolves a tenant's old environment address to its authorized Ticket.
 * @param props - The active consumer, environment and route callbacks.
 * @returns Loading or retry controls while the original address is active.
 */
export function LegacyEnvironmentLink({
  client,
  environmentId,
  consumerId,
  onResolved,
  onUnauthorized,
}: LegacyEnvironmentLinkProps) {
  const source = window.location.pathname + window.location.search;
  const [attempt, setAttempt] = React.useState(0);
  const [failedSource, setFailedSource] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    const isCurrent = (): boolean =>
      active && source === window.location.pathname + window.location.search;

    void client.environments.get(environmentId).then(
      (environment) => {
        if (!isCurrent()) return;
        onResolved(
          environment.id === environmentId &&
            environment.ticketConsumerId === consumerId
            ? environment.ticketId
            : null,
        );
      },
      (error: unknown) => {
        if (!isCurrent()) return;
        if (error instanceof ComputeClientError) {
          if (error.statusCode === 401) {
            onUnauthorized(error);
            return;
          }
          if ([400, 403, 404, 422].includes(error.statusCode ?? 0)) {
            onResolved(null);
            return;
          }
        }
        setFailedSource(source);
      },
    );

    return () => {
      active = false;
    };
  }, [
    client,
    environmentId,
    consumerId,
    source,
    attempt,
    onResolved,
    onUnauthorized,
  ]);

  return failedSource === source ? (
    <section className="workbench-detail" aria-label="环境链接">
      <p className="error-inline" role="alert">
        暂时无法读取此环境对应的 Ticket。
      </p>
      <button
        type="button"
        className="secondary-button"
        onClick={() => {
          setFailedSource(null);
          setAttempt((value) => value + 1);
        }}
      >
        重试打开原 Ticket
      </button>
    </section>
  ) : (
    <p role="status">正在查找此环境对应的 Ticket…</p>
  );
}
