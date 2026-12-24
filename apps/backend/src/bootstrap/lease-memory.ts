import type {
  LeaseMemoryExpansionReceipt,
  LeaseMemoryExpansionRequest,
} from "@hitchlet/contracts";
import {
  ApplicationError,
  conflict,
} from "@hitchlet/contracts/application-errors";
import type {
  SQLiteLeaseMemory,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import { DockerLeaseMemoryRuntime } from "@hitchlet/provider-docker";
import type { DockerSshConnections } from "./providers/runtime/docker-connections.js";

/** Coordinates an explicit Docker memory increase on the current lease. */
export class LeaseMemory {
  private readonly changes = new Map<
    string,
    Promise<LeaseMemoryExpansionReceipt>
  >();

  constructor(
    private readonly store: SQLiteLeaseMemory,
    private readonly bindings: Pick<SQLiteRuntimeBindings, "dockerAllocation">,
    private readonly docker: Pick<DockerSshConnections, "forRevision">,
  ) {}

  async expand(
    consumerId: string,
    ticketId: string,
    request: LeaseMemoryExpansionRequest,
  ): Promise<LeaseMemoryExpansionReceipt> {
    const command = { ...request, consumerId, ticketId };
    const key = JSON.stringify([
      consumerId,
      ticketId,
      request.leaseId,
      request.generation,
    ]);
    const previous = this.changes.get(key);
    const pending = (
      previous?.catch(() => undefined) ?? Promise.resolve()
    ).then(async () => {
      const state = await this.store.read(command);
      if (request.memoryMiB <= state.confirmedMiB) {
        return {
          ...request,
          memoryMiB: state.confirmedMiB,
          ticketId,
          maximumMemoryMiB: state.ceiling,
        };
      }
      const target = await this.store.target(
        state.allocation,
        state.controlVersion,
      );
      const binding = await this.bindings.dockerAllocation(target.identity, undefined);
      if (!binding) throw conflict("management_result_unknown");
      const runtime = new DockerLeaseMemoryRuntime(
        await this.docker.forRevision(binding.revisionId),
        { ...target, engineId: binding.nativeEngineId },
      );
      const reserved = await this.store.reserve(command);
      if (reserved.pendingMiB !== request.memoryMiB)
        throw conflict("memory_expansion_in_progress");
      const verify = async () => {
        const current = await this.store.read(command);
        if (
          current.allocation !== state.allocation ||
          current.controlVersion !== state.controlVersion ||
          current.pendingMiB !== request.memoryMiB
        )
          throw conflict("generation_conflict");
        const currentTarget = await this.store.target(
          current.allocation,
          current.controlVersion,
        );
        const currentBinding = await this.bindings.dockerAllocation(
          currentTarget.identity,
          undefined,
        );
        if (
          JSON.stringify(currentTarget) !== JSON.stringify(target) ||
          currentBinding?.revisionId !== binding.revisionId ||
          currentBinding.nativeEngineId !== binding.nativeEngineId
        )
          throw conflict("generation_conflict");
      };
      try {
        await verify();
        await runtime.growMemory(
          reserved.confirmedMiB,
          request.memoryMiB,
          reserved.gatewayMemoryMiB,
          verify,
        );
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw conflict("management_result_unknown");
      }
      await this.store.confirm(command, state.allocation);
      return { ...request, ticketId, maximumMemoryMiB: reserved.ceiling };
    });
    this.changes.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.changes.get(key) === pending) this.changes.delete(key);
    }
  }
}
