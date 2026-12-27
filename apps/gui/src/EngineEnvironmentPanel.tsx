import React from "react";
import type { AcquireRequest, HitchletClient } from "@hitchlet/sdk";
import { AuthorizedAcquire } from "./AuthorizedAcquire.js";
import { engineEnvironmentIssues } from "./engine-deployment-issues.js";
import { managementError, useManagementRead } from "./ManagementUI.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

const phases = {
  waiting_for_qualification: "引擎已登记，等待设备和节点开放接单",
  submitting_ticket: "正在提交环境申请",
  ticket_submitted: "环境申请已提交",
  failed: "环境申请未提交",
};

function operationId(): string {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  // getRandomValues also works on the Controller's local HTTP origin.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/** A request and its durable receipts remain on the selected OS inspector. */
export function EngineEnvironmentPanel({
  client,
  machineId,
  architecture,
  kind = "container",
  connected,
  navigate,
  onEngineRegistered,
}: {
  readonly client: HitchletClient;
  readonly machineId: string;
  readonly architecture: "amd64" | "arm64" | null;
  readonly kind?: "container" | "vm";
  readonly connected: boolean;
  readonly navigate: Navigate;
  readonly onEngineRegistered: () => void;
}) {
  const inventory = client.admin.inventory;
  const load = React.useCallback(async () => {
    const vm = kind === "vm";
    const [options, requests] = await Promise.all([
      vm
        ? inventory.vmEngineSetup(machineId)
        : inventory.engineDeployment(machineId),
      inventory.engineEnvironments(machineId),
    ]);
    const available =
      "provider" in options ? Boolean(options.provider) : options.available;
    return { available, operation: options.operation, requests };
  }, [inventory, machineId, kind]);
  const state = useManagementRead(load);
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const pending = React.useRef<{ fingerprint: string; id: string } | null>(
    null,
  );
  const reportedNode = React.useRef<string | null>(null);

  const nodeId = state.data?.operation?.nodeId;
  const actionLabel = kind === "vm" ? "创建虚拟机" : "创建 Docker 容器";
  const active = state.data?.requests.some(
    (request) =>
      request.phase !== "failed" && request.phase !== "ticket_submitted",
  );
  React.useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void state.refresh(), 2_000);
    return () => window.clearInterval(timer);
  }, [active, state.refresh]);
  React.useEffect(() => {
    if (!nodeId || reportedNode.current === nodeId) return;
    reportedNode.current = nodeId;
    onEngineRegistered();
  }, [nodeId, onEngineRegistered]);

  const change = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(managementError(failure));
    } finally {
      await state.refresh();
      setBusy(false);
    }
  };
  const submit = (request: AcquireRequest) => {
    void change(async () => {
      const fingerprint = JSON.stringify(request);
      if (pending.current?.fingerprint !== fingerprint)
        pending.current = { fingerprint, id: operationId() };
      await inventory.createEngineEnvironment(
        machineId,
        pending.current.id,
        request,
      );
      pending.current = null;
      setOpen(false);
    });
  };

  if (!state.data?.available && !state.data?.requests.length) return null;
  return (
    <section className="workbench-section" aria-label={actionLabel}>
      {state.data?.available && !open ? (
        <button
          type="button"
          disabled={!connected || busy}
          onClick={() => setOpen(true)}
        >
          {actionLabel}
        </button>
      ) : null}
      {open ? (
        <AuthorizedAcquire
          client={client}
          target={{
            machineId,
            kind,
            ...(architecture ? { architecture } : {}),
          }}
          hasTicketWrite={connected}
          canOperate={connected}
          busy={busy}
          blocked={false}
          onAcquire={submit}
        />
      ) : null}
      {state.data?.requests.map((request) => (
        <div key={request.id} className="workbench-row" role="status">
          <span>
            {request.clientRef ? request.clientRef + " · " : ""}
            {request.phase === "waiting_for_engine"
              ? kind === "vm"
                ? "正在准备虚拟化引擎"
                : "正在安装或接入 Docker Engine"
              : phases[request.phase]}
          </span>
          {request.issue ? (
            <span>{engineEnvironmentIssues[request.issue]}</span>
          ) : null}
          {request.ticketId ? (
            <a
              className="workbench-link"
              href={workspaceHref("tickets", request.ticketId)}
              onClick={(event) => followWorkspaceLink(event, navigate)}
            >
              查看票据
            </a>
          ) : null}
          {request.phase === "failed" ? (
            <button
              type="button"
              disabled={!connected || busy}
              onClick={() =>
                void change(() =>
                  inventory.retryEngineEnvironment(machineId, request.id),
                )
              }
            >
              重试原申请
            </button>
          ) : null}
        </div>
      ))}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
