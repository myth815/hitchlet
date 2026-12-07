import {
  AllocationCreateCalls,
  createOperationWorker,
} from "../../operations/compose-operation-worker.js";
import {
  createLeaseService,
  createTicketService,
  type TicketLifecycleEvents,
} from "../../../tickets/index.js";
import {
  ExecutionProviderDispatcher,
  type ExecutionMode,
  type ExecutionSelection,
} from "../../dispatch/execution-dispatcher.js";
import type { Storage } from "../../../persistence/index.js";
import { SQLiteAccessMaterialStore } from "../../../access/storage/access-material-store.js";
import type { LocalSecretStore } from "../../../identity/secrets/secret-store.js";
import type { ExecutionPort } from "../../ports/execution-port.js";
import {
  TartExecutionProvider,
  type TartExecutionProviderOptions,
} from "@hitchlet/provider-tart/provider";
import {
  createTartReadinessPorts,
  resolveTartCleanupRuntime,
  resolveTartExecutionRuntime,
} from "./tart-runtime-resolver.js";

export type TartExecutionCompositionOptions = Readonly<{
  storage: Storage;
  secrets: LocalSecretStore;
  /** Wakes the issuing controller after committed provider delivery. */
  events?: TicketLifecycleEvents;
  installationId: string;
  controllerEpoch: number;
  enabledExecutionMode?: ExecutionSelection;
  otherExecutionProviders?: Partial<Record<ExecutionMode, ExecutionPort>>;
  now?: () => number;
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
  const execution = new TartExecutionProvider({
    resolveRuntime:
      options.resolveRuntime ??
      ((plan) =>
        resolveTartExecutionRuntime(
          options.storage,
          options.secrets,
          plan,
          options.controllerEpoch,
          now(),
        )),
    resolveCleanupRuntime:
      options.resolveCleanupRuntime ??
      ((plan, authorization) =>
        resolveTartCleanupRuntime(
          options.storage,
          options.secrets,
          plan,
          authorization,
          options.controllerEpoch,
          now(),
        )),
    accessMaterials: new SQLiteAccessMaterialStore(
      options.storage,
      options.secrets,
      now,
    ),
    ssh: options.ssh ?? readiness.ssh,
    now,
  });
  const worker = createOperationWorker({
    createCalls: new AllocationCreateCalls(),
    ...(options.events ? { events: options.events } : {}),
    storage: options.storage,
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
    storage: options.storage,
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    enabledExecutionMode: options.enabledExecutionMode ?? "tart",
    now,
  });
  const leases = createLeaseService(options.storage, now);
  return { execution, worker, tickets, leases } as const;
}
