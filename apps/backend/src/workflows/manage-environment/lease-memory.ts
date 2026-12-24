import type {
  LeaseMemoryExpansionReceipt,
  LeaseMemoryExpansionRequest,
} from "@hitchlet/contracts";
import {
  ApplicationError,
  conflict,
} from "@hitchlet/contracts/application-errors";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";

/** Command identifying the original owner, Ticket and lease generation. */
export type LeaseMemoryCommand = LeaseMemoryExpansionRequest & {
  /** Authenticated owner identity. */
  readonly consumerId: string;
  /** Original Ticket identity. */
  readonly ticketId: string;
};

/** Expansion state read for one original allocation generation. */
export interface LeaseMemoryState {
  /** Original allocation identity. */
  readonly allocation: string;
  /** Allocation control version read with the lease facts. */
  readonly controlVersion: number;
  /** Memory confirmed by the original receipt. */
  readonly confirmedMiB: number;
  /** Pending expansion total, or null when none is pending. */
  readonly pendingMiB: number | null;
  /** Maximum memory authorized for the original allocation. */
  readonly ceiling: number;
  /** Gateway portion of the container group memory. */
  readonly gatewayMemoryMiB: number;
}

/** Verified native allocation target used for memory expansion. */
export interface LeaseMemoryTarget {
  /** Original allocation and operation identity. */
  readonly identity: VmAllocationIdentity;
  /** Frozen provision contract hash. */
  readonly contractHash: string;
  /** Expected native containers owned by the allocation. */
  readonly nativeIds: readonly string[];
}

/** Verified Docker connection binding for the original allocation. */
export interface LeaseMemoryBinding {
  /** Current verified connection revision. */
  readonly revisionId: string;
  /** Original Docker engine identity. */
  readonly nativeEngineId: string;
}

/** Persistence ports for original allocation facts, reservation and receipts. */
export interface LeaseMemoryStore {
  /**
   * Reads the original lease and expansion facts.
   * @param command - Owner-scoped expansion command.
   * @returns Current validated expansion state.
   */
  read(command: LeaseMemoryCommand): Promise<LeaseMemoryState>;
  /**
   * Resolves the completed create operation and native ownership.
   * @param allocationId - Original allocation identity.
   * @param controlVersion - Allocation control version.
   * @returns Verified native expansion target.
   */
  target(
    allocationId: string,
    controlVersion: number,
  ): Promise<LeaseMemoryTarget>;
  /**
   * Reserves capacity and records pending expansion evidence.
   * @param command - Owner-scoped expansion command.
   * @returns State with the reserved pending total.
   */
  reserve(command: LeaseMemoryCommand): Promise<LeaseMemoryState>;
  /**
   * Confirms the original expansion receipt.
   * @param command - Owner-scoped expansion command.
   * @param allocationId - Original allocation identity.
   */
  confirm(command: LeaseMemoryCommand, allocationId: string): Promise<void>;
}

/** Narrow binding lookup used to verify the current Docker connection. */
export interface LeaseMemoryBindings {
  /**
   * Resolves the active Docker binding for the original allocation.
   * @param identity - Original allocation and operation identity.
   * @param cleanup - Cleanup authority, absent for ordinary expansion.
   * @returns Current verified binding, when available.
   */
  dockerAllocation(
    identity: VmAllocationIdentity,
    cleanup: undefined,
  ): Promise<LeaseMemoryBinding | undefined>;
}

/** Native Docker memory growth operation bound to the original workload. */
export interface LeaseMemoryNativeRuntime {
  /**
   * Raises the workload memory limit after revalidating the original target.
   * @param confirmedMiB - Previously confirmed total memory.
   * @param targetMiB - Requested total memory.
   * @param gatewayMemoryMiB - Frozen gateway portion of the group.
   * @param revalidate - Rechecks the original lease and allocation before writing.
   */
  growMemory(
    confirmedMiB: number,
    targetMiB: number,
    gatewayMemoryMiB: number,
    revalidate: () => Promise<void>,
  ): Promise<void>;
}

/** Native runtime port creating a verified growth operation for one target. */
export interface LeaseMemoryRuntime {
  /**
   * Opens native growth operations for the original target and binding.
   * @param target - Verified original allocation target.
   * @param binding - Verified current Docker connection binding.
   * @returns Native growth operations for that exact workload.
   */
  open(
    target: LeaseMemoryTarget,
    binding: LeaseMemoryBinding,
  ): Promise<LeaseMemoryNativeRuntime>;
}

/** Coordinates an explicit Docker memory increase on the current lease. */
export class LeaseMemory {
  /** In-process serialization keyed by owner, Ticket, lease and generation. */
  private readonly changes: Map<string, Promise<LeaseMemoryExpansionReceipt>> =
    new Map<string, Promise<LeaseMemoryExpansionReceipt>>();

  /**
   * Connects memory expansion to original allocation, receipt and native ports.
   * @param store - Original lease and expansion persistence ports.
   * @param bindings - Verified Docker connection binding port.
   * @param runtime - Native Docker memory growth runtime port.
   */
  constructor(
    private readonly store: LeaseMemoryStore,
    private readonly bindings: LeaseMemoryBindings,
    private readonly runtime: LeaseMemoryRuntime,
  ) {}

  /**
   * Expands memory for the original lease generation with durable reservation.
   * @param consumerId - Authenticated owner identity.
   * @param ticketId - Original Ticket identity.
   * @param request - Requested lease generation and total memory.
   * @returns Confirmed expansion receipt.
   */
  async expand(
    consumerId: string,
    ticketId: string,
    request: LeaseMemoryExpansionRequest,
  ): Promise<LeaseMemoryExpansionReceipt> {
    const command: LeaseMemoryCommand = { ...request, consumerId, ticketId };
    const key: string = JSON.stringify([
      consumerId,
      ticketId,
      request.leaseId,
      request.generation,
    ]);
    const previous: Promise<LeaseMemoryExpansionReceipt> | undefined =
      this.changes.get(key);
    const pending: Promise<LeaseMemoryExpansionReceipt> = (
      previous?.catch(() => undefined) ?? Promise.resolve()
    ).then(() => this.expandOriginal(command));
    this.changes.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.changes.get(key) === pending) this.changes.delete(key);
    }
  }

  /**
   * Applies one serialized expansion against the current original lease facts.
   * @param command - Owner-scoped expansion command.
   * @returns Confirmed expansion receipt.
   */
  private async expandOriginal(
    command: LeaseMemoryCommand,
  ): Promise<LeaseMemoryExpansionReceipt> {
    const state: LeaseMemoryState = await this.store.read(command);
    if (command.memoryMiB <= state.confirmedMiB) {
      return {
        leaseId: command.leaseId,
        generation: command.generation,
        memoryMiB: state.confirmedMiB,
        ticketId: command.ticketId,
        maximumMemoryMiB: state.ceiling,
      };
    }
    const target: LeaseMemoryTarget = await this.store.target(
      state.allocation,
      state.controlVersion,
    );
    const binding: LeaseMemoryBinding | undefined =
      await this.bindings.dockerAllocation(target.identity, undefined);
    if (!binding) throw conflict("management_result_unknown");
    const nativeRuntime: LeaseMemoryNativeRuntime = await this.runtime.open(
      target,
      binding,
    );
    const reserved: LeaseMemoryState = await this.store.reserve(command);
    if (reserved.pendingMiB !== command.memoryMiB)
      throw conflict("memory_expansion_in_progress");
    const verify = async (): Promise<void> => {
      const current: LeaseMemoryState = await this.store.read(command);
      if (
        current.allocation !== state.allocation ||
        current.controlVersion !== state.controlVersion ||
        current.pendingMiB !== command.memoryMiB
      )
        throw conflict("generation_conflict");
      const currentTarget: LeaseMemoryTarget = await this.store.target(
        current.allocation,
        current.controlVersion,
      );
      const currentBinding: LeaseMemoryBinding | undefined =
        await this.bindings.dockerAllocation(currentTarget.identity, undefined);
      if (
        JSON.stringify(currentTarget) !== JSON.stringify(target) ||
        !currentBinding ||
        currentBinding.revisionId !== binding.revisionId ||
        currentBinding.nativeEngineId !== binding.nativeEngineId
      )
        throw conflict("generation_conflict");
    };
    try {
      await verify();
      await nativeRuntime.growMemory(
        reserved.confirmedMiB,
        command.memoryMiB,
        reserved.gatewayMemoryMiB,
        verify,
      );
    } catch (error: unknown) {
      if (error instanceof ApplicationError) throw error;
      throw conflict("management_result_unknown");
    }
    await this.store.confirm(command, state.allocation);
    return {
      leaseId: command.leaseId,
      generation: command.generation,
      memoryMiB: command.memoryMiB,
      ticketId: command.ticketId,
      maximumMemoryMiB: reserved.ceiling,
    };
  }
}
