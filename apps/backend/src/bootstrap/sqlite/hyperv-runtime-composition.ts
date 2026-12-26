import type { DeviceVmRuntime } from "../providers/runtime/device-vm-runtime.js";
import { HyperVSshRelay } from "@hitchlet/provider-hyperv/ssh-relay";
import {
  AllocationCreateCalls,
  createOperationWorker,
} from "./operation-worker.js";
import { createLeaseService } from "./leases.js";
import { createTicketService } from "./tickets.js";
import { type TicketLifecycleEvents } from "@hitchlet/tickets";
import {
  ExecutionProviderDispatcher,
  type ExecutionMode,
  type ExecutionSelection,
} from "@hitchlet/execution-engine";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteRuntimeBindings } from "@hitchlet/sqlite/execution";
import { SQLiteAccessMaterialStore } from "@hitchlet/sqlite/access";
import type { LocalSecretStore } from "../local-secret-store.js";
import type { ExecutionPort } from "@hitchlet/execution-contract";
import {
  HyperVExecutionProvider,
  type HyperVExecutionProviderOptions,
} from "@hitchlet/provider-hyperv/provider";
import {
  createHyperVReadinessPorts,
  resolveHyperVCleanupRuntime,
  resolveHyperVExecutionRuntime,
} from "../providers/hyperv/hyperv-runtime-resolver.js";

export type HyperVExecutionCompositionOptions = Readonly<{
  storage: Storage;
  secrets: LocalSecretStore;
  devices?: Pick<DeviceVmRuntime, "forRevision">;
  /** Wakes the issuing controller after committed provider delivery. */
  events?: TicketLifecycleEvents;
  installationId: string;
  controllerEpoch: number;
  engineIoConcurrency?: number | undefined;
  enabledExecutionMode?: ExecutionSelection;
  otherExecutionProviders?: Partial<Record<ExecutionMode, ExecutionPort>>;
  cleanupLane?: AbortSignal;
  integrityLane?: AbortSignal;
  now?: () => number;
  /** Narrow fake-runtime seam for synthetic ledger tests. */
  resolveRuntime?: HyperVExecutionProviderOptions["resolveRuntime"];
  /** Narrow fake cleanup-runtime seam for synthetic ownership tests. */
  resolveCleanupRuntime?: HyperVExecutionProviderOptions["resolveCleanupRuntime"];
  /** Narrow SSH probe seam for synthetic ledger tests. */
  ssh?: HyperVExecutionProviderOptions["ssh"];
}>;

/** Compose the real HyperV provider with the controller's shared durable ticket/operation/lease services. */
export function createHyperVExecutionComposition(
  options: HyperVExecutionCompositionOptions,
) {
  const now = options.now ?? Date.now;
  const readiness = createHyperVReadinessPorts();
  const endpoints = new HyperVSshRelay(options.secrets, now);
  const execution = new HyperVExecutionProvider({
    resolveRuntime:
      options.resolveRuntime ??
      ((plan) =>
        resolveHyperVExecutionRuntime(
          new SQLiteRuntimeBindings(options.storage),
          options.secrets,
          plan,
          options.controllerEpoch,
          now(),
          options.devices,
        )),
    resolveCleanupRuntime:
      options.resolveCleanupRuntime ??
      ((plan, authorization) =>
        resolveHyperVCleanupRuntime(
          new SQLiteRuntimeBindings(options.storage),
          options.secrets,
          plan,
          authorization,
          options.controllerEpoch,
          now(),
          undefined,
          options.devices,
        )),
    accessMaterials: new SQLiteAccessMaterialStore(
      options.storage,
      options.secrets,
      now,
    ),
    ssh: options.ssh ?? readiness.ssh,
    endpoints,
    now,
  });
  const worker = createOperationWorker({
    engineIoConcurrency: options.engineIoConcurrency,
    createCalls: new AllocationCreateCalls(),
    ...(options.events ? { events: options.events } : {}),
    ...(options.cleanupLane && { cleanupLane: options.cleanupLane }),
    ...(options.integrityLane && { integrityLane: options.integrityLane }),
    storage: options.storage,
    execution: new ExecutionProviderDispatcher(
      { ...options.otherExecutionProviders, hyperv: execution },
      options.enabledExecutionMode ?? "hyperv",
    ),
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    enabledExecutionMode: options.enabledExecutionMode ?? "hyperv",
    now,
  });
  const tickets = createTicketService({
    storage: options.storage,
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    enabledExecutionMode: options.enabledExecutionMode ?? "hyperv",
    now,
  });
  const leases = createLeaseService(options.storage, now);
  return {
    execution,
    worker,
    tickets,
    leases,
    close: () => endpoints.closeAll(),
  } as const;
}
