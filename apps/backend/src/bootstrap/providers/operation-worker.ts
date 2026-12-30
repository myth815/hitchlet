import { HyperVUbuntuReclamation } from "@hitchlet/environments";
import { DeliverEnvironment } from "@hitchlet/environment-lifecycle";
import { ImageValidationService } from "@hitchlet/images";
import type { TicketReturnOperations } from "@hitchlet/contracts/ticket-return";
import type { ImageValidationStore } from "@hitchlet/images";
import type { HyperVUbuntuReclamationStore } from "@hitchlet/environments";
import type { OperationWorkerDependencies } from "@hitchlet/execution-engine";
import type { ExecutionSelection } from "@hitchlet/execution-engine";
import { createAttemptLimit } from "./execution-registry.js";
import {
  OperationWorker,
  type OperationWorkerOptions,
  type ProviderFailureEvidence,
} from "@hitchlet/execution-engine";
import { RuntimeAgentResponseError } from "@hitchlet/runtime-client";
import { UnsupportedProjectGroupError } from "@hitchlet/execution-contract";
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

export interface BackendOperationWorkerOptions extends OperationWorkerOptions {
  readonly events?: TicketLifecycleEvents;
  readonly enabledExecutionMode?: ExecutionSelection;
}

/**
 * Wires the backend's execution and lifecycle adapters to the operation worker.
 * @param options - Execution and lifecycle options.
 * @param ports - The current installation's durable operations and evidence.
 * @returns The worker used by the backend's execution and recovery lanes.
 */
export function composeOperationWorker(
  options: BackendOperationWorkerOptions,
  ports: {
    store: OperationWorkerDependencies["store"] &
      ConstructorParameters<typeof OperationLifecycleCoordinator>[0];
    validations: ImageValidationStore &
      OperationWorkerDependencies["validations"] & {
        prepareVerifiedCleanup: ConstructorParameters<
          typeof OperationLifecycleCoordinator
        >[1];
      };
    ubuntu: HyperVUbuntuReclamationStore;
    ticketReturns: TicketReturnOperations;
    canAdmit: OperationWorkerDependencies["canAdmit"];
  },
): BackendOperationWorker {
  const {
    enabledExecutionMode,
    events,
    ...workerOptions
  }: BackendOperationWorkerOptions = options;
  const clock: () => number = options.now ?? Date.now;
  const { store, validations, ticketReturns, canAdmit } = ports;
  const ubuntu = new HyperVUbuntuReclamation(ports.ubuntu);
  const validationService: ImageValidationService = new ImageValidationService(
    validations,
    clock,
    undefined,
    enabledExecutionMode,
  );
  const lifecycle = new OperationLifecycleCoordinator(
    store,
    validations.prepareVerifiedCleanup.bind(validations),
    clock,
    events,
  );
  if (process.env.HITCHLET_HYPERV_TIMINGS === "1") {
    workerOptions.observeHyperVTiming ??= (event) => {
      process.stderr.write(JSON.stringify(event) + "\n");
    };
  }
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
    canAdmit,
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
  if (error instanceof UnsupportedProjectGroupError) {
    return {
      detail: {
        provider: "docker",
        stage: "network_inspect",
        category: "configuration_mismatch",
        reasonCode: "container_network_mode_mismatch",
      },
      unsupportedProjectGroup: true,
    };
  }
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
