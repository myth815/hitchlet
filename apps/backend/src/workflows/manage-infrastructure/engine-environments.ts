import { randomUUID } from "node:crypto";
import type {
  EngineEnvironmentReceipt,
  EngineEnvironmentRequest,
} from "@hitchlet/contracts/admin";
import {
  AcquireRejectedError,
  ApplicationError,
} from "@hitchlet/contracts/application-errors";
import type { TicketApplication } from "@hitchlet/contracts/ticket-admission";
import type { EngineDeployment } from "@hitchlet/inventory";
import type { VmEngineSetup } from "../manage-platform/vm-engine-setup.js";
import type { SQLiteEngineEnvironmentStore } from "@hitchlet/sqlite/inventory";

type Claimed = NonNullable<
  Awaited<ReturnType<SQLiteEngineEnvironmentStore["claim"]>>
>;

const pollMs = 5_000;

/** Continues a frozen environment request through Inventory and normal Ticket admission. */
export class EngineEnvironments {
  constructor(
    private readonly store: SQLiteEngineEnvironmentStore,
    private readonly engines: Pick<EngineDeployment, "view" | "start">,
    private readonly tickets: Pick<TicketApplication, "acquire">,
    private readonly onFailure: (error: unknown) => void,
    private readonly now: () => number = Date.now,
    private readonly vmSetup?: Pick<VmEngineSetup, "read" | "start">,
  ) {}

  list(actor: string, machineId: string) {
    return this.store.list(actor, machineId);
  }

  async submit(
    actor: string,
    machineId: string,
    id: string,
    request: EngineEnvironmentRequest,
  ) {
    if (!(await this.store.get(actor, machineId, id))) {
      const kind = request.kind ?? "container";
      if (!(await this.engine(machineId, kind)).available)
        throw new ApplicationError("invalid_request");
    }
    return this.store.create(actor, machineId, id, request, this.now());
  }

  retry(actor: string, machineId: string, id: string) {
    return this.store.retry(actor, machineId, id, this.now());
  }

  async reconcile(): Promise<void> {
    for (const id of await this.store.due(this.now())) {
      const owner = randomUUID();
      const saved = await this.store.claim(id, owner, this.now());
      if (!saved) continue;
      try {
        await this.advance(saved, owner);
      } catch (error) {
        // Either the external call did not happen or its receipt will be found using the same key.
        this.onFailure(error);
        await this.store.finish(saved, owner, this.now(), pollMs);
      }
    }
  }

  private async advance(saved: Claimed, owner: string): Promise<void> {
    const { intent, receipt } = saved;
    const { machineId, nodeId } = receipt;
    const kind = intent.request.kind ?? "container";
    const provider = intent.provider ?? "docker";
    const target = await this.store.target(
      intent.actor,
      machineId,
      nodeId,
      provider,
    );
    if (!target && receipt.phase !== "submitting_ticket") {
      return this.record(saved, owner, {
        phase: "failed",
        issue: "target_unavailable",
      });
    }
    if (!nodeId) {
      const view = await this.engine(machineId, kind);
      if (!view.available)
        return this.record(saved, owner, {
          phase: "failed",
          issue: "unsupported_platform",
        });
      if (view.nodeId && view.provider)
        return this.record(
          { intent: { ...intent, provider: view.provider }, receipt },
          owner,
          { phase: "waiting_for_qualification", nodeId: view.nodeId },
          0,
        );
      if (view.issue && !intent.retryEngine)
        return this.record(saved, owner, {
          phase: "failed",
          issue: view.issue,
        });
      if (view.canStart && (!view.issue || intent.retryEngine)) {
        if (kind === "vm") await this.vmSetup?.start(machineId, intent.actor);
        else await this.engines.start(machineId, intent.actor, this.onFailure);
      }
      return this.record(
        { intent: { ...intent, retryEngine: false }, receipt },
        owner,
        {},
      );
    }

    const request = {
      ...intent.request,
      kind,
      locality: "local_only",
      allowedProviders: [provider],
      allowedMachineIds: [machineId],
      allowedNodeIds: [nodeId],
    };
    if (receipt.phase === "waiting_for_qualification") {
      const engine = await this.engine(machineId, kind);
      if (!engine.nodeId) return this.record(saved, owner, {});
      if (engine.nodeId !== nodeId || engine.provider !== provider)
        return this.record(saved, owner, {
          phase: "failed",
          issue: "target_unavailable",
        });
      if (
        target?.machineAdmission === "disabled" ||
        target?.nodeAdmission === "disabled"
      )
        return this.record(saved, owner, {});
      // Persist the exact placement and key before an application can be issued.
      return this.record(saved, owner, { phase: "submitting_ticket" }, 0);
    }

    try {
      const accepted = await this.tickets.acquire(
        intent.actor,
        intent.ticketKey,
        request,
        {
          automaticLease: true,
          ...(!target ? { replayOnly: true } : {}),
        },
      );
      return this.record(saved, owner, {
        phase: "ticket_submitted",
        ticketId: accepted.ticketId,
      });
    } catch (error) {
      if (error instanceof AcquireRejectedError) {
        // This key is durably rejected and cannot have issued a Ticket.
        return this.record(
          {
            intent: {
              ...intent,
              ticketKey: "host-environment:" + randomUUID(),
            },
            receipt,
          },
          owner,
          {
            phase: "failed",
            issue: rejectionIssue(error.code),
          },
        );
      }
      if (
        !target &&
        error instanceof ApplicationError &&
        error.code === "not_found"
      )
        return this.record(saved, owner, {
          phase: "failed",
          issue: "target_unavailable",
        });
      throw error;
    }
  }

  private async engine(machineId: string, kind: "container" | "vm") {
    if (kind === "vm") {
      const view = await this.vmSetup?.read(machineId);
      const operation = view?.operation;
      return {
        available: Boolean(view?.provider),
        nodeId: operation?.phase === "ready" ? operation.nodeId : null,
        provider: view?.provider ?? null,
        issue:
          operation?.phase === "failed"
            ? (operation.issue ?? ("deployment_failed" as const))
            : null,
        canStart:
          !operation ||
          operation.phase === "failed" ||
          operation.phase === "retired",
      };
    }
    const view = await this.engines.view(machineId);
    const operation = view.operation;
    return {
      available: view.available || operation?.phase === "registered",
      nodeId: operation?.phase === "registered" ? operation.nodeId : null,
      provider: "docker" as const,
      issue:
        operation?.phase === "failed"
          ? (operation.issue ?? ("deployment_failed" as const))
          : null,
      canStart:
        !operation ||
        operation.phase === "awaiting_connection" ||
        operation.phase === "failed",
    };
  }

  private record(
    saved: Claimed,
    owner: string,
    updates: Partial<EngineEnvironmentReceipt>,
    delay = pollMs,
  ) {
    return this.store.finish(
      { ...saved, receipt: { ...saved.receipt, ...updates } },
      owner,
      this.now(),
      delay,
    );
  }
}

function rejectionIssue(
  code: ApplicationError["code"],
): NonNullable<EngineEnvironmentReceipt["issue"]> {
  switch (code) {
    case "invalid_request":
    case "environment_unsupported":
    case "not_found":
    case "queue_limit_exceeded":
      return code;
    default:
      throw new Error("Unrecognized durable Ticket rejection");
  }
}
