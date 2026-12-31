import type { EnvironmentPlacementFacts } from "@hitchlet/scheduling";
import type { ProjectWorkspaces } from "../../workflows/manage-workspace/project-workspaces.js";
import type { ManagedNetworks } from "../../workflows/manage-network/managed-networks.js";
import { randomUUID } from "node:crypto";
import type {
  AdmissionPersistence,
  PlacementDirectory,
  TicketPlacementPersistence,
  TicketApplication,
  TicketPlacement,
} from "@hitchlet/contracts/ticket-admission";
import type { TicketEndOperations } from "@hitchlet/contracts/ticket-operations";
import {
  TicketCommandService,
  type TicketCommandJournal,
} from "@hitchlet/tickets/commands";
import {
  ReturnEnvironment,
  type TicketTerminationStore,
} from "@hitchlet/tickets/termination";
import {
  executionEnabled,
  type ExecutionSelection,
} from "@hitchlet/execution-engine";
import { environmentContractReason } from "../providers/execution-registry.js";
import { supportsPlacementArtifactAccess } from "@hitchlet/images";
import { validAttestedCapability } from "@hitchlet/inventory";
import {
  leaseDeadline,
  TicketDelegations,
  type TicketQueries,
} from "@hitchlet/tickets";
import type { TicketDelegationDirectory } from "@hitchlet/contracts";
import {
  RequestAdmission,
  TicketCandidateMatcher,
  type TicketApplicationOptions,
  type EnvironmentPlacementCheck,
  TicketScheduler,
} from "@hitchlet/ticket-admission";
import {
  TicketLifecycleEvent,
  type TicketLifecycleEvents,
} from "@hitchlet/tickets";

export type { AcquireResult } from "@hitchlet/contracts/ticket-admission";

/** Dependencies supplying one controller's Ticket workflows. */
export interface TicketServiceOptions {
  /** Admission, matching and reservation share the same committed placement facts. */
  readonly placement: AdmissionPersistence &
    PlacementDirectory &
    TicketPlacementPersistence;
  readonly journal: TicketCommandJournal;
  readonly queries: TicketQueries;
  readonly termination: TicketTerminationStore;
  readonly delegation: TicketDelegationDirectory;
  readonly refreshSimulatorObservation: (
    installationId: string,
    at: number,
  ) => Promise<unknown>;
  /** Source installation used by Simulator observations and placement. */
  readonly installationId?: string;
  /** Controller generation recorded with newly reserved operations. */
  readonly controllerEpoch?: number;
  /** Clock used to observe opportunities and initiate writes. */
  readonly now?: () => number;
  /** ID generator for new Tickets, grants and operation records. */
  readonly id?: () => string;
  /** Maximum admission wait for newly accepted requests. */
  readonly queueTimeoutSeconds?: number;
  /** Maximum provisioning window for newly accepted requests. */
  readonly provisioningTimeoutSeconds?: number;
  /** Limits new reservations; existing operations keep their frozen backend. */
  readonly enabledExecutionMode?: ExecutionSelection;
  /** Post-commit notifications for the new consumer request and return workflows. */
  readonly events?: Pick<TicketLifecycleEvents, "publish">;
  readonly managedNetworks?: Pick<ManagedNetworks, "select">;
  readonly resolveEnvironmentDisks?: TicketApplicationOptions["resolveEnvironmentDisks"];
  readonly observeEnvironment?: (input: EnvironmentPlacementCheck) => Promise<EnvironmentPlacementFacts>;
  readonly workspaces?: Pick<ProjectWorkspaces, "select">;
}

/** The Ticket operations used by this Controller, including its Simulator fixture. */
export interface TicketService
  extends TicketApplication,
    TicketPlacement,
    TicketEndOperations {
  readonly delegations: TicketDelegations;
  readonly queries: TicketQueries;
  /** Catalog feasibility considers inventory even when the Controller is read-only. */
  readonly catalogPreview: TicketApplication["preview"];
  refreshSimulatorFixtureObservation(): Promise<void>;
}

/**
 * Composes application, placement and termination over their business ports.
 * @param options - Controller ports, scheduling policy, clock and notifications.
 * @returns The composed operations for the Controller.
 */
export function composeTicketService(
  options: TicketServiceOptions,
): TicketService {
  const now: () => number = options.now ?? Date.now;
  const id: () => string = options.id ?? randomUUID;
  const store = options.placement;
  const checks = {
    environmentContractReason,
    supportsPlacementArtifactAccess,
    validAttestedCapability,
    ...(options.observeEnvironment ? {observeEnvironment:options.observeEnvironment}:{}),
  };
  const matching = new TicketCandidateMatcher(store, {
    ...checks,
    executionEnabled: executionEnabled.bind(
      undefined,
      options.enabledExecutionMode,
    ),
  });
  const workspaces = options.workspaces;
  const admissionOptions = {
    now,
    id,
    ...(options.queueTimeoutSeconds === undefined
      ? {}
      : { queueTimeoutSeconds: options.queueTimeoutSeconds }),
    ...(options.provisioningTimeoutSeconds === undefined
      ? {}
      : { provisioningTimeoutSeconds: options.provisioningTimeoutSeconds }),
    ...(options.managedNetworks
      ? {
          selectManagedNetwork: options.managedNetworks.select.bind(
            options.managedNetworks,
          ),
        }
      : {}),
    ...(workspaces
      ? {
          selectWorkspace: (
            consumerId: string,
            selection: import("@hitchlet/contracts/internal").WorkspaceSelection,
          ) => workspaces.select(consumerId, selection, id),
        }
      : {}),
    ...(options.resolveEnvironmentDisks ? {resolveEnvironmentDisks: options.resolveEnvironmentDisks}:{}),
    onQueued: (ticketId: string): void =>
      options.events?.publish(TicketLifecycleEvent.Queued, ticketId),
  };
  const requests = RequestAdmission.from(store, matching, admissionOptions);
  const catalog =
    options.enabledExecutionMode === undefined
      ? requests
      : RequestAdmission.from(
          store,
          new TicketCandidateMatcher(store, {
            ...checks,
            executionEnabled: executionEnabled.bind(undefined, undefined),
          }),
          admissionOptions,
        );
  const scheduler = new TicketScheduler(store, matching, {
    now,
    id,
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    provisioningDeadline: leaseDeadline,
  });
  const ownerCommands = new TicketCommandService(
    options.journal,
    options.queries,
    now,
  );
  const returns = new ReturnEnvironment(options.termination, ownerCommands, {
    now,
    id,
    events: options.events,
  });
  return {
    queries: options.queries,
    delegations: new TicketDelegations(options.delegation, requests, returns),
    acquire: requests.acquire.bind(requests),
    lookupAcquire: requests.lookupAcquire.bind(requests),
    withdrawAcquire: requests.withdrawAcquire.bind(requests),
    preview: requests.preview.bind(requests),
    catalogPreview: catalog.preview.bind(catalog),
    reserveNext: scheduler.reserveNext.bind(scheduler),
    async refreshSimulatorFixtureObservation(): Promise<void> {
      if (options.installationId) {
        await options.refreshSimulatorObservation(
          options.installationId,
          now(),
        );
      }
    },
    cancel: returns.cancel.bind(returns),
    requestConsumerEnd: returns.requestConsumerEnd.bind(returns),
    requestRevoke: returns.requestRevoke.bind(returns),
    endConsumerTicket: returns.endConsumerTicket.bind(returns),
    revoke: returns.revoke.bind(returns),
    authorizeRevoke: returns.authorizeRevoke.bind(returns),
  };
}
