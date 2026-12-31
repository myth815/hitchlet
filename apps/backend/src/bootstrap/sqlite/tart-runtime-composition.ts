import type { ManagedNetworks } from "../../workflows/manage-network/managed-networks.js";
import type { DeviceVmRuntime } from "../providers/runtime/device-vm-runtime.js";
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
import type { StorageReturnPort } from "@hitchlet/environment-lifecycle";
import {
  TartExecutionProvider,
  type TartExecutionProviderOptions,
} from "@hitchlet/provider-tart/provider";
import {
  createTartCheckoutPort,
  createTartReadinessPorts,
  resolveTartCleanupRuntime,
  resolveTartExecutionRuntime,
  type TartCheckoutBindings,
} from "../providers/tart/tart-runtime-resolver.js";

export type TartExecutionCompositionOptions = Readonly<{
  storage: Storage;
  storageReturn?: StorageReturnPort;
  managedNetworks?: ManagedNetworks;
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
  /** Frozen checkout authorization and native replica receipt handoff from Storage. */
  checkout?: TartCheckoutBindings;
  /** Narrow fake-runtime seam for synthetic ledger tests. */
  resolveRuntime?: TartExecutionProviderOptions["resolveRuntime"];
  /** Narrow fake cleanup-runtime seam for synthetic ownership tests. */
  resolveCleanupRuntime?: TartExecutionProviderOptions["resolveCleanupRuntime"];
  /** Narrow SSH probe seam for synthetic ledger tests. */
  ssh?: TartExecutionProviderOptions["ssh"];
}>;

/** Compose the real Tart provider with the controller's shared durable ticket/operation/lease services. */
export function createTartExecutionComposition(
  options: TartExecutionCompositionOptions,
) {
  const now = options.now ?? Date.now;
  const readiness = createTartReadinessPorts();
  const bindings = new SQLiteRuntimeBindings(options.storage);
  const execution = new TartExecutionProvider({
    resolveRuntime:
      options.resolveRuntime ??
      ((plan) =>
        resolveTartExecutionRuntime(
          bindings,
          options.secrets,
          plan,
          options.controllerEpoch,
          now(),
          options.devices,
          options.checkout?.open?.bind(options.checkout),
        )),
    resolveCleanupRuntime:
      options.resolveCleanupRuntime ??
      ((plan, authorization) =>
        resolveTartCleanupRuntime(
          bindings,
          options.secrets,
          plan,
          authorization,
          options.controllerEpoch,
          now(),
          undefined,
          options.devices,
        )),
    checkout: createTartCheckoutPort({
      bindings,
      secrets: options.secrets,
      controllerEpoch: options.controllerEpoch,
      now,
      ...(options.devices && { devices: options.devices }),
      ...(options.checkout && { storage: options.checkout }),
    }),
    accessMaterials: new SQLiteAccessMaterialStore(
      options.storage,
      options.secrets,
      now,
    ),
    ssh: options.ssh ?? readiness.ssh,
    now,
  });
  const worker = createOperationWorker({
    ...(options.managedNetworks && {
      networkAttachments: options.managedNetworks,
    }),
    engineIoConcurrency: options.engineIoConcurrency,
    createCalls: new AllocationCreateCalls(),
    ...(options.events ? { events: options.events } : {}),
    ...(options.cleanupLane && { cleanupLane: options.cleanupLane }),
    ...(options.integrityLane && { integrityLane: options.integrityLane }),
    storage: options.storage,
    ...(options.storageReturn && { storageReturn: options.storageReturn }),
    execution: new ExecutionProviderDispatcher(
      { ...options.otherExecutionProviders, tart: execution },
      options.enabledExecutionMode ?? "tart",
    ),
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    enabledExecutionMode: options.enabledExecutionMode ?? "tart",
    now,
  });
  const tickets = createTicketService({
    ...(options.managedNetworks && {
      managedNetworks: options.managedNetworks,
    }),
    storage: options.storage,
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    enabledExecutionMode: options.enabledExecutionMode ?? "tart",
    now,
  });
  const leases = createLeaseService(options.storage, now);
  return { execution, worker, tickets, leases } as const;
}
