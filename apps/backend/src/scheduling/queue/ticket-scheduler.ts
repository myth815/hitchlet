import {
  PlacementScheduler,
  type PlacementCandidate,
  type PlacementCommit,
  type PlacementIntent,
  type PlacementPreparation,
  type PlacementQueue,
  type QueuedPlacement,
  type QueueAssessment,
  type TicketReservation,
} from "@hitchlet/scheduling/queue";
import { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";
import { StorageError } from "../../persistence/index.js";
import type { ReadRow as Row } from "@hitchlet/sqlite/read-projection";
import {
  LeaseContractEvidenceKind,
  type FoundationLeaseContracts,
} from "../../tickets/contract/foundation-lease-contracts.js";
import { leaseDeadline } from "../../tickets/domain/ticket.js";
import {
  nonNegativeInteger,
  object,
  parseJson,
  positiveInteger,
  stable,
} from "../../tickets/storage/reservation-values.js";
import type {
  SQLiteTicketStore,
  ReservationWrite,
} from "@hitchlet/sqlite/tickets";
import {
  executionMode,
  type TicketCandidateMatcher,
} from "../matching/ticket-candidate.js";

type AcceptedPlacementRequest = ReturnType<
  typeof AcceptedAcquireRequestSchema.parse
>;

type SchedulerStore = Pick<
  SQLiteTicketStore,
  | "bind"
  | "consumerQuota"
  | "machineAdmission"
  | "queuedTickets"
  | "refreshSimulatorFixtureObservation"
  | "reserve"
  | "reservationBlockers"
  | "setSchedulingReason"
>;

interface TicketSchedulerOptions {
  readonly installationId: string | undefined;
  readonly controllerEpoch: number | undefined;
  readonly now: () => number;
  readonly id: () => string;
}

export type { TicketReservation } from "@hitchlet/scheduling/queue";

/** Compare-and-swap reference for the original reservation's plan binding. */
export type BindProvisionContractInput = Omit<
  Parameters<SQLiteTicketStore["bind"]>[0],
  "now"
>;

/** Composes queue placement with SQLite facts and the Foundation reservation transaction. */
export class TicketScheduler implements PlacementQueue {
  private readonly placements: PlacementScheduler;

  public constructor(
    private readonly store: SchedulerStore,
    private readonly contracts: Pick<FoundationLeaseContracts, "begin">,
    private readonly matching: Pick<
      TicketCandidateMatcher,
      "findCandidates" | "decide"
    >,
    private readonly options: TicketSchedulerOptions,
  ) {
    this.placements = new PlacementScheduler(this, options.now, options.id);
  }

  public reserveNext(): Promise<TicketReservation | null> {
    return this.placements.reserveNext();
  }

  public async queued(now: number): Promise<readonly QueuedPlacement[]> {
    const tickets = await this.store.queuedTickets(now);
    return tickets.map(this.queuedPlacement.bind(this));
  }

  private queuedPlacement(ticket: Row): QueuedPlacement {
    const ticketId = String(ticket.id);
    return {
      ticketId,
      candidates: this.candidates.bind(this, ticket),
      recordAssessment: this.recordAssessment.bind(
        this,
        ticketId,
        Number(ticket.version),
      ),
    };
  }

  private async candidates(
    ticket: Row,
    now: number,
  ): Promise<readonly PlacementCandidate[]> {
    const contract = AcceptedAcquireRequestSchema.parse(
      parseJson(ticket.request_json, "accepted request"),
    );
    const frozen = object(
      parseJson(ticket.accepted_contract_json, "frozen profile selection"),
    );
    const candidates = await this.matching.findCandidates(
      contract,
      String(ticket.image_version_id),
    );
    return candidates.map(
      this.placementCandidate.bind(this, ticket, contract, frozen, now),
    );
  }

  private placementCandidate(
    ticket: Row,
    contract: AcceptedPlacementRequest,
    frozen: Record<string, unknown>,
    now: number,
    candidate: Row,
  ): PlacementCandidate {
    return {
      nodeId: String(candidate.node_id),
      assess: this.matching.decide.bind(
        this.matching,
        candidate,
        contract,
        String(ticket.network_profile_revision_id),
        frozen,
        now,
      ),
      prepare: this.prepare.bind(this, ticket, contract, candidate, now),
    };
  }

  private async recordAssessment(
    ticketId: string,
    version: number,
    assessment: QueueAssessment,
    now: number,
  ): Promise<void> {
    await this.store.setSchedulingReason(ticketId, version, now, assessment);
  }

  private async prepare(
    ticket: Row,
    contract: AcceptedPlacementRequest,
    candidate: Row,
    now: number,
  ): Promise<PlacementPreparation> {
    const consumerId = String(ticket.consumer_id);
    const quotaRow = await this.store.consumerQuota(consumerId);
    if (typeof quotaRow?.quota_json !== "string") {
      return { kind: "blocked", reasons: ["consumer_quota_unavailable"] };
    }
    const quota = object(parseJson(quotaRow.quota_json, "consumer quota"));
    const limits = object(quota.maxResources);
    const reservationCheck = {
      consumerId,
      ticketId: String(ticket.id),
      nodeId: String(candidate.node_id),
      artifactId: String(candidate.artifact_id),
      requested: contract.resources.request,
      consumerLimits: {
        maxActiveTickets: nonNegativeInteger(
          quota.maxActiveTickets,
          "maxActiveTickets",
        ),
        cpuMillis: positiveInteger(limits.cpuMillis, "maxResources.cpuMillis"),
        memoryMiB: positiveInteger(limits.memoryMiB, "maxResources.memoryMiB"),
        scratchMiB: nonNegativeInteger(
          limits.scratchMiB,
          "maxResources.scratchMiB",
        ),
      },
    };
    const blockers = await this.store.reservationBlockers(reservationCheck);
    if (blockers.length > 0) {
      return { kind: "blocked", reasons: blockers };
    }
    return {
      kind: "eligible",
      reservation: {
        commit: this.reserve.bind(
          this,
          ticket,
          contract,
          candidate,
          now,
          reservationCheck,
          quotaRow.quota_json,
          Number(quotaRow.version),
        ),
      },
    };
  }

  private async reserve(
    ticket: Row,
    contract: AcceptedPlacementRequest,
    candidate: Row,
    now: number,
    reservationCheck: Parameters<SchedulerStore["reservationBlockers"]>[0],
    quotaJson: string,
    consumerVersion: number,
    intent: PlacementIntent,
  ): Promise<PlacementCommit> {
    const reservation: ReservationWrite = {
      ...reservationCheck,
      ...intent,
      consumerVersion,
      quotaJson,
      nodeVersion: Number(candidate.node_version),
      machineId: String(candidate.machine_id),
      machineVersion: Number(candidate.machine_version),
      runtimeIdentityId: String(candidate.runtime_identity_id),
      connectionRevisionId: String(candidate.connection_revision_id),
      executionMode: executionMode(candidate.config_json),
      runtimeConfigJson: String(candidate.config_json),
      installationId: this.options.installationId ?? null,
      controllerEpoch: this.options.controllerEpoch ?? 1,
      poolId: String(candidate.pool_id),
      poolVersion: Number(candidate.pool_version),
      ticketVersion: Number(ticket.version),
      generation: 1,
      resourceContractJson: stable(contract.resources),
      now,
      deadline: leaseDeadline(now, contract.lease.provisioningTimeoutSeconds),
    };
    const begin = this.contracts.begin.bind(
      this.contracts,
      {
        kind: LeaseContractEvidenceKind.Provision,
        ticketId: reservation.ticketId,
        allocationId: reservation.allocationId,
        leaseId: reservation.leaseId,
        generation: reservation.generation,
        controlVersion: 1,
        operationId: reservation.operationId,
      },
      reservation.ticketVersion,
    );
    try {
      await this.store.reserve(reservation, begin);
      return { kind: "reserved" };
    } catch (error: unknown) {
      if (
        !(error instanceof StorageError) ||
        error.code !== "STORAGE_CAS_FAILED"
      )
        throw error;
      const admission = await this.store.machineAdmission(
        candidate,
        now,
        contract.resources.request,
      );
      const blockers = await this.store.reservationBlockers(reservationCheck);
      return {
        kind: "changed",
        reasons: [...admission.reasonCodes, ...blockers],
      };
    }
  }

  /**
   * Binds the resolved provision contract once for the original reservation.
   * @param input - Reserved allocation identity, versions and selection.
   */
  public async bindProvisionContract(
    input: BindProvisionContractInput,
  ): Promise<void> {
    const now = this.options.now();
    await this.store.bind({ ...input, now });
  }

  /**
   * Refreshes the explicitly seeded Simulator observation for this installation.
   */
  public async refreshSimulatorFixtureObservation(): Promise<void> {
    const installationId = this.options.installationId;
    if (!installationId) return;
    await this.store.refreshSimulatorFixtureObservation(
      installationId,
      this.options.now(),
    );
  }
}
