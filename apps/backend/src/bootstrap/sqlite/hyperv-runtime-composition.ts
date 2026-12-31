import type { ManagedNetworks } from "../../workflows/manage-network/managed-networks.js";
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
import type { StorageReturnPort } from "@hitchlet/environment-lifecycle";
import {
  HyperVExecutionProvider,
  type HyperVExecutionProviderOptions,
} from "@hitchlet/provider-hyperv/provider";
import {
  createHyperVReadinessPorts,
  resolveHyperVCleanupRuntime,
  createHyperVExecutionResolver,
  type HyperVCheckoutCaptureBinding,
  type HyperVCheckoutProvisionResolver,
} from "../providers/hyperv/hyperv-runtime-resolver.js";
import {
  createHyperVCheckoutQualificationPort,
  createHyperVCheckoutReclaimPort,
  type HyperVCheckoutQualificationAssembly,
  type HyperVCheckoutReclaimAssembly,
} from "../providers/hyperv/hyperv-checkout-operations.js";

export type HyperVExecutionCompositionOptions = Readonly<{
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
  /** Narrow fake-runtime seam for synthetic ledger tests. */
  resolveRuntime?: HyperVExecutionProviderOptions["resolveRuntime"];
  /** Narrow fake cleanup-runtime seam for synthetic ownership tests. */
  resolveCleanupRuntime?: HyperVExecutionProviderOptions["resolveCleanupRuntime"];
  resolveCaptureAllocation?: HyperVExecutionProviderOptions["resolveCaptureAllocation"];
  resolveCheckoutProvision?: HyperVCheckoutProvisionResolver;
  checkoutCapture?: HyperVCheckoutCaptureBinding;
  checkoutQualification?: HyperVCheckoutQualificationAssembly;
  checkoutReclaim?: HyperVCheckoutReclaimAssembly;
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
  const runtime = createHyperVExecutionResolver(
    new SQLiteRuntimeBindings(options.storage),
    options.secrets,
    options.controllerEpoch,
    now,
    options.devices,
    options.resolveCheckoutProvision,
  );
  const execution = new HyperVExecutionProvider({
    resolveRuntime: options.resolveRuntime ?? runtime.resolveRuntime,
    resolveProvisionInventory:
      options.resolveRuntime ?? runtime.resolveProvisionInventory,
    ...(options.resolveCaptureAllocation && {
      resolveCaptureAllocation: options.resolveCaptureAllocation,
    }),
    ...(options.checkoutQualification && {
      checkoutQualification: createHyperVCheckoutQualificationPort(
        options.checkoutQualification,
        options.secrets,
        options.controllerEpoch,
        now,
        options.devices,
      ),
    }),
    ...(options.checkoutReclaim && {
      checkoutReclaim: createHyperVCheckoutReclaimPort(
        options.checkoutReclaim,
        options.secrets,
        options.controllerEpoch,
        now,
        options.devices,
      ),
    }),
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
          options.checkoutCapture && { ...options.checkoutCapture, now },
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
      { ...options.otherExecutionProviders, hyperv: execution },
      options.enabledExecutionMode ?? "hyperv",
    ),
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    enabledExecutionMode: options.enabledExecutionMode ?? "hyperv",
    now,
  });
  const tickets = createTicketService({
    ...(options.managedNetworks && {
      managedNetworks: options.managedNetworks,
    }),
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
