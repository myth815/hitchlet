import { HyperVUbuntuReclamation } from "@hitchlet/environments";
import { randomUUID } from "node:crypto";
import { ImageValidationService } from "@hitchlet/images";
import {
  SQLiteHyperVUbuntuStore,
  SQLiteOperationStore,
} from "@hitchlet/sqlite/execution";
import { SQLiteValidationStore } from "../../images/storage/validation-store.js";
import { admissionOpen } from "../../maintenance/data-maintenance/maintenance.js";
import type { Storage } from "../../persistence/index.js";
import { createTicketReturns } from "../../workflows/return-environment/reconcile-ticket-returns.js";
import type { ExecutionSelection } from "../dispatch/execution-dispatcher.js";
import { executionCreateJournalPolicy } from "../dispatch/execution-registry.js";
import {
  OperationWorker,
  type OperationWorkerOptions,
} from "./operation-worker.js";

export { AllocationCreateCalls } from "@hitchlet/execution-engine";

interface BackendOperationWorkerOptions extends OperationWorkerOptions {
  readonly storage: Storage;
  readonly enabledExecutionMode?: ExecutionSelection;
}

/**
 * Wires the backend's execution and lifecycle adapters to the operation worker.
 * @param options - Composition settings and the active storage adapter.
 * @returns The worker used by the backend's execution and recovery lanes.
 */
export function createOperationWorker(
  options: BackendOperationWorkerOptions,
): OperationWorker {
  const {
    storage,
    enabledExecutionMode,
    ...workerOptions
  }: BackendOperationWorkerOptions = options;
  const clock: () => number = options.now ?? Date.now;
  const store: SQLiteOperationStore = new SQLiteOperationStore(
    storage,
    executionCreateJournalPolicy,
  );
  const ubuntu: HyperVUbuntuReclamation = new HyperVUbuntuReclamation(
    new SQLiteHyperVUbuntuStore(storage),
  );
  const validations: SQLiteValidationStore = new SQLiteValidationStore(
    storage,
    clock,
  );
  const validationService: ImageValidationService = new ImageValidationService(
    validations,
    clock,
    undefined,
    enabledExecutionMode,
  );
  return new OperationWorker(workerOptions, {
    store,
    validations,
    ticketReturns: createTicketReturns(
      storage,
      clock,
      options.id ?? randomUUID,
      options.events,
    ),
    scheduleDrainedInfrastructure: ubuntu.scheduleDrained.bind(ubuntu),
    canAdmit: (nodeId: string, now: number): Promise<boolean> =>
      admissionOpen(storage, nodeId, now),
    retryBlockedValidations:
      validationService.retryBlocked.bind(validationService),
  });
}
