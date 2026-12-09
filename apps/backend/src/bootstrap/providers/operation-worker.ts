import { HyperVUbuntuReclamation } from "@hitchlet/environments";
import { DeliverEnvironment } from "@hitchlet/environment-lifecycle";
import { randomUUID } from "node:crypto";
import { ImageValidationService } from "@hitchlet/images";
import {
  SQLiteHyperVUbuntuStore,
  SQLiteOperationStore,
} from "@hitchlet/sqlite/execution";
import { SQLiteValidationStore } from "@hitchlet/sqlite/images";
import { admissionOpen } from "../../workflows/maintain-controller/maintenance.js";
import type { Storage } from "@hitchlet/sqlite";
import { createTicketReturns } from "../../workflows/return-environment/reconcile-ticket-returns.js";
import type { ExecutionSelection } from "@hitchlet/execution-engine";
import {
  createAttemptLimit,
  executionCreateJournalPolicy,
} from "./execution-registry.js";
import {
  OperationWorker,
  type OperationWorkerOptions,
  type ProviderFailureEvidence,
} from "@hitchlet/execution-engine";
import { RuntimeAgentResponseError } from "@hitchlet/runtime-client";
import {
  DockerRequestError,
  DockerStartupToolsPendingError,
  DockerValidationHealthError,
} from "@hitchlet/provider-docker/errors";
import type { TicketLifecycleEvents } from "@hitchlet/tickets";
import {
  BackendOperationWorker,
  OperationLifecycleCoordinator,
} from "../../workflows/provision-environment/operation-coordination.js";

export { AllocationCreateCalls } from "@hitchlet/execution-engine";

interface BackendOperationWorkerOptions extends OperationWorkerOptions {
  readonly storage: Storage;
  readonly events?: TicketLifecycleEvents;
  readonly enabledExecutionMode?: ExecutionSelection;
}

/**
 * Wires the backend's execution and lifecycle adapters to the operation worker.
 * @param options - Composition settings and the active storage adapter.
 * @returns The worker used by the backend's execution and recovery lanes.
 */
export function createOperationWorker(
  options: BackendOperationWorkerOptions,
): BackendOperationWorker {
  const {
    storage,
    enabledExecutionMode,
    events,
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
  const ticketReturns = createTicketReturns(
    storage,
    clock,
    options.id ?? randomUUID,
    events,
  );
  const lifecycle = new OperationLifecycleCoordinator(
    store,
    validations.prepareVerifiedCleanup.bind(validations),
    clock,
    events,
  );
  const engine = new OperationWorker(workerOptions, {
    store,
    validations,
    lifecycle: {
      delivery: new DeliverEnvironment({
        readEnvironmentLifecycle: store.readEnvironmentLifecycle.bind(store),
        commitVerifiedHandoff: lifecycle.commitTenantHandoff.bind(lifecycle),
      }),
      beginTenantProvisioning:
        lifecycle.beginTenantProvisioning.bind(lifecycle),
      finishEnvironmentCleanup:
        lifecycle.finishEnvironmentCleanup.bind(lifecycle),
      reportResourceLost: ticketReturns.reportResourceLost.bind(ticketReturns),
    },
    canAdmit: (nodeId: string, now: number): Promise<boolean> =>
      admissionOpen(storage, nodeId, now),
    createAttemptLimit,
    providerFailure,
  });
  return new BackendOperationWorker(
    engine,
    {
      ticketReturns,
      expireValidation: validations.expireDue.bind(validations),
      scheduleDrainedInfrastructure: ubuntu.scheduleDrained.bind(ubuntu),
      retryBlockedValidations:
        validationService.retryBlocked.bind(validationService),
    },
    clock,
  );
}

/**
 * Reads portable execution evidence from the provider client used by the application.
 * @param error - Error received from a provider adapter.
 * @returns Sanitary diagnostic evidence when the provider supplies it.
 */
function providerFailure(error: unknown): ProviderFailureEvidence | undefined {
  if (error instanceof DockerStartupToolsPendingError) {
    return {
      detail: error.diagnostic,
      startupToolsPending: error.runtimeUnavailable
        ? "runtime_unavailable"
        : "activating",
    };
  }
  if (error instanceof DockerValidationHealthError) {
    return { detail: error.diagnostic, validationHealthPending: error.pending };
  }
  if (error instanceof DockerRequestError) return { detail: error.diagnostic };
  if (error instanceof RuntimeAgentResponseError && error.diagnostic) {
    return { detail: { ...error.diagnostic, statusCode: error.statusCode } };
  }
  return undefined;
}
