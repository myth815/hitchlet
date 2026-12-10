import { randomUUID } from "node:crypto";
import type { EngineRetirement } from "@hitchlet/contracts/admin";
import type { SQLiteEngineRetirementStore } from "@hitchlet/sqlite/inventory";
import type { VmEngineSetup } from "./vm-engine-setup.js";
import type { DeviceDockerChannels } from "../../bootstrap/providers/runtime/device-docker-channels.js";

/** Retires one engine after existing allocations complete their normal return. */
export class EngineRetirementService {
  constructor(
    private readonly store: SQLiteEngineRetirementStore,
    private readonly docker: Pick<DeviceDockerChannels, "retire">,
    private readonly now: () => number = Date.now,
    private readonly vm?: Pick<VmEngineSetup, "retire">,
  ) {}

  read(nodeId: string) {
    return this.store.read(nodeId);
  }

  start(nodeId: string, actor: string) {
    return this.store.start(nodeId, actor, this.now());
  }

  async reconcile(): Promise<void> {
    const failures: unknown[] = [];
    for (const { id } of await this.store.due(this.now())) {
      const owner = randomUUID();
      const task = await this.store.claim(id, owner, this.now());
      if (!task) continue;
      const { receipt, intent } = task;
      try {
        let disposition: EngineRetirement["disposition"] = "detached";
        if (await this.store.archivedHost(receipt.nodeId)) {
          disposition = "host_retired";
        } else if (
          intent.enrollmentId &&
          (intent.managed || intent.managedRuntime)
        ) {
          const native =
            intent.provider === "docker"
              ? this.docker.retire(intent.enrollmentId, intent.engineId, id)
              : (this.vm?.retire(intent.enrollmentId, {
                  operationId: id,
                  provider: intent.provider,
                  installationId: intent.installationId,
                  nativeRuntimeNamespaceId: intent.engineId,
                  removeEngine: intent.managed,
                }) ?? Promise.resolve("retry" as const));
          const result = await native.catch(() => "retry" as const);
          if (result === "retry" || result === "restart_required") {
            await this.store.waiting(
              receipt,
              owner,
              this.now(),
              result === "restart_required" ||
                receipt.phase === "waiting_for_restart"
                ? "waiting_for_restart"
                : "waiting_for_device",
            );
            continue;
          }
          disposition = result;
        }
        await this.store.finish(
          receipt,
          intent.connectionId,
          owner,
          disposition,
          this.now(),
        );
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "Engine retirement reconciliation");
  }
}
