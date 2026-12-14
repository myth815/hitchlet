import { createHash } from "node:crypto";
import { AcquireRequestSchema, type AcquireRequest } from "@hitchlet/contracts";
import {
  AcquireRejectedError,
  AdmissionLimitError,
  type AdmissionLimit,
  ApplicationError,
} from "@hitchlet/contracts/application-errors";
import { availability } from "@hitchlet/scheduling";
import type {
  AcquireOptions,
  AcquirePreview,
  AcquireReceipt,
  AcquireResult,
  AdmissionCandidate,
  AdmissionCommitOutcome,
  AdmissionPersistence,
  PlacementCandidateFacts,
  PreparedAdmission,
  RequestAdmissionPort,
  TicketApplication,
  TicketPlacementMatcher,
} from "@hitchlet/contracts/ticket-admission";
import { leaseDeadline } from "../policy/lifecycle.js";
import type { IssuedTicket } from "@hitchlet/contracts/ticket-lifecycle";
import { TicketLifecycle } from "../lifecycle/ticket-lifecycle.js";
import { delegationAdmissionKeyPrefix } from "../lifecycle/command-content.js";
import {
  prepareAdmission,
  type AdmissionPreparationOptions,
} from "./prepare.js";
export {
  prepareAdmission,
  type AdmissionPreparationOptions,
} from "./prepare.js";
export type {
  AcquireOptions,
  AcquirePreview,
  AcquireReceipt,
  AcquireResult,
  AdmissionCandidate,
  AdmissionCommitCommand,
  AdmissionCommitFacts,
  AdmissionCommitOutcome,
  AdmissionFactsPort,
  ConsumerAdmissionFacts,
  DirectoryAdmissionFact,
  ImageAdmissionFacts,
  NetworkAdmissionFacts,
  PreparedAdmission,
  RequestAdmissionPort,
  StorageAdmissionFacts,
} from "@hitchlet/contracts/ticket-admission";

/** Admission defaults and post-commit notification for an installed Ticket application. */
export interface TicketApplicationOptions extends AdmissionPreparationOptions {
  /** Publishes a newly queued Ticket eligible for automatic use. */
  readonly onQueued: (ticketId: string) => void;
}

/** Application handling and advisory placement preview, independent of storage technology. */
export class RequestAdmission implements TicketApplication {
  /**
   * Uses a prepared request and receipt port for this application.
   * @param port - Authorization, candidate and transaction operations.
   */
  public constructor(private readonly port: RequestAdmissionPort) {}

  /**
   * Composes admission policy with the installed business ports.
   * @param store - Current authorization facts and atomic application persistence.
   * @param matching - Candidate assessment shared with scheduling.
   * @param options - Clock, IDs, admission defaults and queued notification.
   * @returns The application and advisory preview operations.
   */
  public static from(
    store: AdmissionPersistence,
    matching: TicketPlacementMatcher,
    options: TicketApplicationOptions,
  ): RequestAdmission {
    return new RequestAdmission({
      now: options.now,
      id: options.id,
      prepare: (
        consumerId: string,
        request: AcquireRequest,
      ): Promise<PreparedAdmission> =>
        prepareAdmission(consumerId, request, store, options),
      receipt: store.admissionReceipt.bind(store),
      reject: store.rejectApplication.bind(store),
      candidates: assessApplication.bind(undefined, matching),
      commit: ({ command }): Promise<AdmissionCommitOutcome> =>
        store.admit(command),
      queued: options.onQueued,
    });
  }

  public async acquire(
    consumerId: string,
    key: string,
    input: unknown,
    options: AcquireOptions = {},
  ): Promise<AcquireResult> {
    if (
      !key ||
      key.length > 200 ||
      (!options.delegation && key.startsWith(delegationAdmissionKeyPrefix))
    )
      throw new RangeError("Invalid idempotency key");
    const request = AcquireRequestSchema.parse(
      input,
    ) as unknown as AcquireRequest;
    const automaticLease: boolean = options.automaticLease === true;
    const receiptOwnerId: string = options.delegation?.issuerId ?? consumerId;
    const mayReportQuota = receiptOwnerId === consumerId;
    const requestHash: string =
      options.delegation?.requestHash ?? hashRequest(request, automaticLease);
    if (options.replayOnly) {
      const prior = await this.port.receipt(receiptOwnerId, key);
      if (!prior) throw new ApplicationError("not_found");
      return replay(prior, requestHash);
    }

    let prepared: PreparedAdmission;
    try {
      const prior = await this.port.receipt(receiptOwnerId, key);
      if (prior) return replay(prior, requestHash);
      if ((request.resources.accelerators?.length ?? 0) > 0)
        throw new RangeError("Accelerator requests are not supported");
      prepared = await this.port.prepare(consumerId, request);
      const candidates = await this.port.candidates(prepared);
      if (!candidates.some(({ decision }) => decision.environmentMatches))
        throw new ApplicationError("environment_unsupported");
    } catch (error) {
      return this.rejectError(
        receiptOwnerId,
        key,
        requestHash,
        error,
        mayReportQuota,
      );
    }

    const issued: IssuedTicket = TicketLifecycle.issue(this.port.id());
    const frozenSelection = automaticLease
      ? {
          ...prepared.frozen,
          automaticLease,
          ...(prepared.commitFacts.automaticLeaseHorizonSeconds === undefined
            ? {}
            : {
                automaticLeaseHorizonSeconds:
                  prepared.commitFacts.automaticLeaseHorizonSeconds,
              }),
        }
      : prepared.frozen;
    const { queueTimeoutSeconds } = prepared.contract.lease;
    const maxQueued = prepared.commitFacts.maxQueued;
    let committed: AdmissionCommitOutcome;
    try {
      committed = await this.port.commit({
        command: {
          consumerId,
          receiptOwnerId,
          key,
          requestHash,
          issued,
          prepared,
          frozenSelection,
          ...(request.delegable === true ? { delegable: true } : {}),
          ...(options.delegation ? { delegation: options.delegation } : {}),
          queueDeadlineMs:
            queueTimeoutSeconds === null
              ? null
              : leaseDeadline(prepared.observedAtMs, queueTimeoutSeconds),
        },
      });
    } catch (error) {
      return this.rejectError(
        receiptOwnerId,
        key,
        requestHash,
        error,
        mayReportQuota,
      );
    }
    if (committed.kind === "receipt")
      return replay(committed.receipt, requestHash);
    if (committed.kind === "write_failed") {
      if (committed.consumerActive === false) {
        return this.rejectCode(receiptOwnerId, key, requestHash, "not_found");
      }
      if (
        maxQueued !== null &&
        committed.queuedCount !== undefined &&
        committed.queuedCount >= maxQueued
      ) {
        return this.rejectCode(
          receiptOwnerId,
          key,
          requestHash,
          "queue_limit_exceeded",
        );
      }
      return this.rejectError(
        receiptOwnerId,
        key,
        requestHash,
        committed.error,
        mayReportQuota,
      );
    }
    if (automaticLease) this.port.queued(committed.ticketId);
    return {
      ticketId: committed.ticketId,
      phase: issued.phase,
      replayed: false,
    };
  }

  public async preview(
    consumerId: string,
    input: unknown,
  ): Promise<AcquirePreview> {
    const request = AcquireRequestSchema.parse(
      input,
    ) as unknown as AcquireRequest;
    if ((request.resources.accelerators?.length ?? 0) > 0)
      throw new RangeError("Accelerator requests are not supported");
    const prepared = await this.port.prepare(consumerId, request);
    const candidates = await this.port.candidates(prepared);
    const eligibleNodeIds = candidates
      .filter(({ decision }) => decision.reasonCodes.length === 0)
      .map(({ nodeId }) => nodeId);
    const reasons = new Set<string>();
    for (const { decision } of candidates)
      decision.reasonCodes.forEach((code) => reasons.add(code));
    const environmentMatches = candidates.some(
      ({ decision }) => decision.environmentMatches,
    );
    return {
      observedAtMs: prepared.observedAtMs,
      capacityGuaranteed: false,
      availability: availability(
        environmentMatches,
        eligibleNodeIds.length > 0,
      ),
      eligibleNodeIds: [...new Set(eligibleNodeIds)],
      reasons: [
        ...(eligibleNodeIds.length
          ? []
          : reasons.size
            ? [...reasons]
            : ["no_matching_nodes"]),
        "Eligibility snapshot only; live aggregate quota and capacity are checked atomically when reserving. No capacity is reserved.",
      ],
    };
  }

  private rejectError(
    consumerId: string,
    key: string,
    requestHash: string,
    error: unknown,
    mayReportQuota: boolean,
  ): Promise<AcquireResult> {
    if (error instanceof AcquireRejectedError) throw error;
    const code = rejectionCode(error);
    if (!code) throw error;
    return this.rejectCode(
      consumerId,
      key,
      requestHash,
      code,
      error instanceof RangeError ? error.message : undefined,
      mayReportQuota && error instanceof AdmissionLimitError
        ? error.limit
        : undefined,
    );
  }

  private async rejectCode(
    consumerId: string,
    key: string,
    requestHash: string,
    code: (typeof rejectionCodes)[number],
    message?: string,
    admissionLimit?: AdmissionLimit,
  ): Promise<AcquireResult> {
    const receipt = await this.port.reject(
      consumerId,
      key,
      requestHash,
      code,
      this.port.now(),
      admissionLimit,
    );
    return replay(receipt, requestHash, message);
  }
}

/**
 * Assesses inventory using the same exact accepted selection used later by placement.
 * @param matching - Candidate discovery and matching operations.
 * @param application - Original prepared request and frozen authorizations.
 * @returns Current admission decisions in inventory order.
 */
async function assessApplication(
  matching: TicketPlacementMatcher,
  application: PreparedAdmission,
): Promise<readonly AdmissionCandidate[]> {
  const candidates: readonly PlacementCandidateFacts[] =
    await matching.findCandidates(application.contract, application.versionId);
  return Promise.all(
    candidates.map(
      assessApplicationCandidate.bind(undefined, matching, application),
    ),
  );
}

/**
 * Applies the shared matching decision to one admission candidate.
 * @param matching - Candidate assessment operations.
 * @param application - Original prepared request and frozen authorizations.
 * @param candidate - One candidate from the authorized inventory.
 * @returns The current decision for this Node.
 */
async function assessApplicationCandidate(
  matching: TicketPlacementMatcher,
  application: PreparedAdmission,
  candidate: PlacementCandidateFacts,
): Promise<AdmissionCandidate> {
  return {
    nodeId: candidate.nodeId,
    decision: await matching.decide(
      candidate,
      application.contract,
      application.networkRevisionId,
      application.frozen,
      application.observedAtMs,
    ),
  };
}

function hashRequest(request: AcquireRequest, automaticLease: boolean): string {
  const serialized = stable(
    automaticLease ? { request, automaticLease } : request,
  );
  return createDigest(serialized);
}

function replay(
  row: AcquireReceipt,
  requestHash: string,
  message?: string,
): AcquireResult {
  if (row.requestHash !== requestHash)
    throw new ApplicationError("idempotency_key_reused");
  if (row.ticketId)
    return { ticketId: row.ticketId, phase: "queued", replayed: true };
  if (
    row.rejectedCode &&
    rejectionCodes.includes(row.rejectedCode as (typeof rejectionCodes)[number])
  )
    throw new AcquireRejectedError(
      row.rejectedCode as (typeof rejectionCodes)[number],
      message,
      row.admissionLimit,
    );
  if (message) throw new RangeError(message);
  throw new Error("Idempotent response is incomplete");
}

const rejectionCodes = [
  "invalid_request",
  "environment_unsupported",
  "not_found",
  "queue_limit_exceeded",
] as const;

function rejectionCode(
  error: unknown,
): (typeof rejectionCodes)[number] | undefined {
  if (error instanceof RangeError) return "invalid_request";
  if (
    error instanceof ApplicationError &&
    rejectionCodes.includes(error.code as (typeof rejectionCodes)[number])
  )
    return error.code as (typeof rejectionCodes)[number];
  return undefined;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined)
    throw new Error("Value is not JSON serializable");
  return serialized;
}

function createDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
