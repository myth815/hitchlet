import { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";
import { StorageError } from "../../persistence/index.js";
import type { ReadRow as Row } from "../../persistence/read-projection.js";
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
} from "../../tickets/storage/ticket-store.js";
import {
  availability,
  executionMode,
  type TicketCandidateMatcher,
} from "../matching/ticket-candidate.js";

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

/** Identities selected by one successful reservation. */
export interface TicketReservation {
  readonly ticketId: string;
  readonly allocationId: string;
  readonly nodeId: string;
}

/** Compare-and-swap reference for the original reservation's plan binding. */
export type BindProvisionContractInput = Omit<
  Parameters<SQLiteTicketStore["bind"]>[0],
  "now"
>;

/** Advances queued Tickets through deterministic placement and atomic reservation. */
export class TicketScheduler {
  /**
   * Receives shared facts and the single reservation commit boundary.
   * @param store - Queue, available capacity and reservation operations.
   * @param contracts - Foundation command that participates in reservation.
   * @param matching - Matcher for inventory and current blockers.
   * @param options - Installation epoch, clock and ID generator.
   */
  public constructor(
    private readonly store: SchedulerStore,
    private readonly contracts: Pick<FoundationLeaseContracts, "begin">,
    private readonly matching: Pick<
      TicketCandidateMatcher,
      "findCandidates" | "decide"
    >,
    private readonly options: TicketSchedulerOptions,
  ) {}

  /**
   * Reserves the next eligible queued Ticket.
   * @returns The original allocation identities, or null if no candidate wins.
   * @remarks Quota, pool and Ticket versions are rechecked in the existing write transaction.
   */
  public async reserveNext(): Promise<TicketReservation | null> {
    const now = this.options.now();
    const tickets = await this.store.queuedTickets(now);
    for (const ticket of tickets) {
      const contract = AcceptedAcquireRequestSchema.parse(
        parseJson(ticket.request_json, "accepted request"),
      );
      const frozen = object(
        parseJson(ticket.accepted_contract_json, "frozen profile selection"),
      );
      const consumerId = String(ticket.consumer_id);
      const imageVersion = String(ticket.image_version_id);
      const candidates: Row[] = await this.matching.findCandidates(
        contract,
        imageVersion,
      );
      const matchingNodes = new Set<string>();
      let environmentMatches = false;
      const reasonCodes = new Set<string>();
      for (const candidate of candidates) {
        const decision = await this.matching.decide(
          candidate,
          contract,
          String(ticket.network_profile_revision_id),
          frozen,
          now,
        );
        environmentMatches ||= decision.environmentMatches;
        if (decision.matches) matchingNodes.add(String(candidate.node_id));
        decision.reasonCodes.forEach((code) => reasonCodes.add(code));
        if (decision.reasonCodes.length) continue;
        const poolId = String(candidate.pool_id);
        const poolVersion = candidate.pool_version;
        const allocId = this.options.id();
        const claimId = this.options.id();
        const generation = 1;
        const quotaRow = await this.store.consumerQuota(consumerId);
        if (typeof quotaRow?.quota_json !== "string") {
          reasonCodes.add("consumer_quota_unavailable");
          continue;
        }
        const quota = object(parseJson(quotaRow.quota_json, "consumer quota"));
        const limits = object(quota.maxResources);
        const maxActive = nonNegativeInteger(
          quota.maxActiveTickets,
          "maxActiveTickets",
        );
        const resourceLimits = {
          cpuMillis: positiveInteger(
            limits.cpuMillis,
            "maxResources.cpuMillis",
          ),
          memoryMiB: positiveInteger(
            limits.memoryMiB,
            "maxResources.memoryMiB",
          ),
          scratchMiB: nonNegativeInteger(
            limits.scratchMiB,
            "maxResources.scratchMiB",
          ),
        };
        const reservationCheck = {
          consumerId,
          ticketId: String(ticket.id),
          nodeId: String(candidate.node_id),
          artifactId: String(candidate.artifact_id),
          requested: contract.resources.request,
          consumerLimits: { maxActiveTickets: maxActive, ...resourceLimits },
        };
        const blockers = await this.store.reservationBlockers(reservationCheck);
        if (blockers.length) {
          blockers.forEach((code) => reasonCodes.add(code));
          continue;
        }
        try {
          const leaseId: string = this.options.id();
          const operationId: string = this.options.id();
          const reservation: ReservationWrite = {
            allocationId: allocId,
            claimId,
            leaseId,
            ticketId: String(ticket.id),
            consumerId,
            consumerVersion: Number(quotaRow.version),
            quotaJson: quotaRow.quota_json,
            nodeId: String(candidate.node_id),
            nodeVersion: Number(candidate.node_version),
            machineId: String(candidate.machine_id),
            machineVersion: Number(candidate.machine_version),
            runtimeIdentityId: String(candidate.runtime_identity_id),
            connectionRevisionId: String(candidate.connection_revision_id),
            executionMode: executionMode(candidate.config_json),
            runtimeConfigJson: String(candidate.config_json),
            operationId,
            installationId: this.options.installationId ?? null,
            controllerEpoch: this.options.controllerEpoch ?? 1,
            artifactId: String(candidate.artifact_id),
            poolId,
            poolVersion: Number(poolVersion),
            ticketVersion: Number(ticket.version),
            generation,
            resourceContractJson: stable(contract.resources),
            requested: contract.resources.request,
            consumerLimits: {
              maxActiveTickets: maxActive,
              ...resourceLimits,
            },
            now,
            deadline: leaseDeadline(
              now,
              contract.lease.provisioningTimeoutSeconds,
            ),
          };
          const begin: NonNullable<
            Parameters<SQLiteTicketStore["reserve"]>[1]
          > = this.contracts.begin.bind(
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
          await this.store.reserve(reservation, begin);
          return {
            ticketId: String(ticket.id),
            allocationId: allocId,
            nodeId: String(candidate.node_id),
          };
        } catch (error) {
          if (
            !(error instanceof StorageError) ||
            error.code !== "STORAGE_CAS_FAILED"
          )
            throw error;
          // Explain a live capacity/quota change using the same rules after an atomic fence loses.
          const currentAdmission = await this.store.machineAdmission(
            candidate,
            now,
            contract.resources.request,
          );
          const currentBlockers =
            await this.store.reservationBlockers(reservationCheck);
          const currentReasons = [
            ...currentAdmission.reasonCodes,
            ...currentBlockers,
          ];
          if (currentReasons.length)
            currentReasons.forEach((code) => reasonCodes.add(code));
          else reasonCodes.add("reservation_conflict");
        }
      }
      await this.store.setSchedulingReason(
        String(ticket.id),
        Number(ticket.version),
        now,
        {
          reasonCodes: reasonCodes.size
            ? [...reasonCodes]
            : ["no_matching_nodes"],
          matchingNodeCount: matchingNodes.size,
          availability: availability(environmentMatches, false),
        },
      );
    }
    return null;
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
