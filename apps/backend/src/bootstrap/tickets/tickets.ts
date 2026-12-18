import { randomUUID } from "node:crypto";
import type {
  TicketApplication,
  TicketPlacement,
} from "@hitchlet/contracts/ticket-admission";
import type { TicketEndOperations } from "@hitchlet/contracts/ticket-operations";
import { TicketCommandService } from "@hitchlet/tickets/commands";
import { ReturnEnvironment } from "@hitchlet/tickets/termination";
import {
  SQLiteHitchletTicketLedger,
  SQLiteTicketCommandJournal,
  SQLiteTicketDelegationDirectory,
  SQLiteTicketStore,
  SQLiteTicketTerminationStore,
} from "@hitchlet/sqlite/tickets";
import { admissionOpen } from "../../workflows/maintain-controller/maintenance.js";
import {
  executionEnabled,
  type ExecutionSelection,
} from "@hitchlet/execution-engine";
import { environmentContractReason } from "../providers/execution-registry.js";
import { supportsPlacementArtifactAccess } from "@hitchlet/images";
import { validAttestedCapability } from "@hitchlet/inventory";
import {
  leaseDeadline,
  RequestAdmission,
  TicketCandidateMatcher,
  TicketDelegations,
  TicketScheduler,
} from "@hitchlet/tickets";
import type { Storage } from "@hitchlet/sqlite";
import {
  TicketLifecycleEvent,
  type TicketLifecycleEvents,
} from "@hitchlet/tickets";
import { createTicketQueries } from "./queries.js";

export type { AcquireResult } from "@hitchlet/contracts/ticket-admission";

/** Dependencies supplying one controller's Ticket workflows. */
export interface TicketServiceOptions {
  /** Shared persistence used by the operation and contract transactions. */
  readonly storage: Storage;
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
}

/** The Ticket operations used by this Controller, including its Simulator fixture. */
export interface TicketService
  extends TicketApplication,
    TicketPlacement,
    TicketEndOperations {
  readonly delegations: TicketDelegations;
  refreshSimulatorFixtureObservation(): Promise<void>;
}

/**
 * Assembles the Ticket operations with the Controller's concrete adapters.
 * @param options - Controller storage, scheduling policy, clock and notifications.
 * @returns The composed operations for the Controller.
 */
export function createTicketService(
  options: TicketServiceOptions,
): TicketService {
  const now: () => number = options.now ?? Date.now;
  const id: () => string = options.id ?? randomUUID;
  const contracts = new SQLiteHitchletTicketLedger(options.storage, now);
  const store = new SQLiteTicketStore(options.storage, contracts);
  const matching = new TicketCandidateMatcher(store, {
    executionEnabled: executionEnabled.bind(
      undefined,
      options.enabledExecutionMode,
    ),
    environmentContractReason,
    supportsPlacementArtifactAccess,
    validAttestedCapability,
    isAdmissionOpen: admissionOpen.bind(undefined, options.storage),
  });
  const requests: TicketApplication = RequestAdmission.from(store, matching, {
    now,
    id,
    ...(options.queueTimeoutSeconds === undefined
      ? {}
      : { queueTimeoutSeconds: options.queueTimeoutSeconds }),
    ...(options.provisioningTimeoutSeconds === undefined
      ? {}
      : { provisioningTimeoutSeconds: options.provisioningTimeoutSeconds }),
    onQueued: (ticketId: string): void =>
      options.events?.publish(TicketLifecycleEvent.Queued, ticketId),
  });
  const scheduler = new TicketScheduler(store, matching, {
    now,
    id,
    installationId: options.installationId,
    controllerEpoch: options.controllerEpoch,
    provisioningDeadline: leaseDeadline,
  });
  const ownerCommands = new TicketCommandService(
    new SQLiteTicketCommandJournal(options.storage),
    createTicketQueries(options.storage),
    now,
  );
  const returns = new ReturnEnvironment(
    new SQLiteTicketTerminationStore(options.storage),
    ownerCommands,
    { now, id, events: options.events },
  );
  return {
    delegations: new TicketDelegations(
      new SQLiteTicketDelegationDirectory(options.storage),
      requests,
      returns,
    ),
    acquire: requests.acquire.bind(requests),
    lookupAcquire: requests.lookupAcquire.bind(requests),
    withdrawAcquire: requests.withdrawAcquire.bind(requests),
    preview: requests.preview.bind(requests),
    reserveNext: scheduler.reserveNext.bind(scheduler),
    refreshSimulatorFixtureObservation: refreshSimulatorFixtureObservation.bind(
      undefined,
      store,
      options.installationId,
      now,
    ),
    cancel: returns.cancel.bind(returns),
    requestConsumerEnd: returns.requestConsumerEnd.bind(returns),
    requestRelease: returns.requestRelease.bind(returns),
    requestCancel: returns.requestCancel.bind(returns),
    requestRevoke: returns.requestRevoke.bind(returns),
    endConsumerTicket: returns.endConsumerTicket.bind(returns),
    revoke: returns.revoke.bind(returns),
    authorizeRevoke: returns.authorizeRevoke.bind(returns),
  };
}

/**
 * Refreshes the explicitly seeded Simulator observation on this installation.
 * @param store - SQLite fixture persistence.
 * @param installationId - Current Controller installation.
 * @param now - Controller clock used for freshness.
 */
async function refreshSimulatorFixtureObservation(
  store: SQLiteTicketStore,
  installationId: string | undefined,
  now: () => number,
): Promise<void> {
  if (!installationId) return;
  await store.refreshSimulatorFixtureObservation(installationId, now());
}
