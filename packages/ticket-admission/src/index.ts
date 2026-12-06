import { createHash } from "node:crypto";
import {
  AcceptedAcquireRequestSchema,
  AcquireRequestSchema,
  type AcquireRequest,
} from "@hitchlet/contracts";
import {
  AcquireRejectedError,
  ApplicationError,
} from "@hitchlet/contracts/application-errors";
import { availability, type CandidateDecision } from "@hitchlet/scheduling";
import type { AdmissionCommitFacts } from "./prepare.js";
export {
  prepareAdmission,
  type AdmissionCommitFacts,
  type AdmissionFactsPort,
  type AdmissionPreparationOptions,
  type ConsumerAdmissionFacts,
  type DirectoryAdmissionFact,
  type ImageAdmissionFacts,
  type NetworkAdmissionFacts,
  type StorageAdmissionFacts,
} from "./prepare.js";

/** Request-specific controls for the selected consumer contract. */
export interface AcquireOptions {
  /** Whether Hitchlet should automatically accept and renew eligible leases. */
  readonly automaticLease?: boolean;
  /** Whether the caller may recover an existing application without starting a new one. */
  readonly replayOnly?: boolean;
}

/** Accepted application receipt returned after an atomic write or replay. */
export interface AcquireResult {
  /** Original Ticket identifier. */
  readonly ticketId: string;
  /** Phase at acceptance. */
  readonly phase: "queued";
  /** Whether the original application was already recorded. */
  readonly replayed: boolean;
}

/** Eligibility snapshot with no claim reserved. */
export interface AcquirePreview {
  readonly observedAtMs: number;
  readonly capacityGuaranteed: false;
  readonly availability: ReturnType<typeof availability>;
  readonly eligibleNodeIds: string[];
  readonly reasons: string[];
}

/** Durable outcome for an application key, independent of its storage representation. */
export interface AcquireReceipt {
  readonly requestHash: string;
  readonly ticketId: string | null;
  readonly rejectedCode?: string;
}

/** Candidate accepted request and frozen grants passed to the persistence adapter. */
export interface AdmissionCommitCommand {
  readonly consumerId: string;
  readonly key: string;
  readonly requestHash: string;
  readonly ticketId: string;
  readonly prepared: PreparedAdmission;
  readonly frozenSelection: Record<string, unknown>;
}

/** Persistence result keeps transaction details behind the application boundary. */
export type AdmissionCommitOutcome =
  | { readonly kind: "created"; readonly ticketId: string }
  | { readonly kind: "receipt"; readonly receipt: AcquireReceipt }
  | {
      readonly kind: "rejected";
      readonly code: "not_found" | "queue_limit_exceeded";
    };

/** Prepared admission facts consumed by the atomic persistence operation. */
export interface PreparedAdmission {
  readonly contract: ReturnType<typeof AcceptedAcquireRequestSchema.parse>;
  readonly versionId: string;
  readonly networkRevisionId: string;
  readonly frozen: Record<string, unknown>;
  readonly observedAtMs: number;
  readonly commitFacts: AdmissionCommitFacts;
}

/** Semantic application boundary. Implementations map their own persistence model. */
export interface RequestAdmissionPort {
  readonly now: () => number;
  readonly id: () => string;
  prepare(
    consumerId: string,
    request: AcquireRequest,
  ): Promise<PreparedAdmission>;
  receipt(consumerId: string, key: string): Promise<AcquireReceipt | undefined>;
  reject(
    consumerId: string,
    key: string,
    requestHash: string,
    code: string,
    status: number,
    now: number,
  ): Promise<AcquireReceipt>;
  candidates(
    prepared: PreparedAdmission,
  ): Promise<readonly AdmissionCandidate[]>;
  commit(input: {
    readonly command: AdmissionCommitCommand;
  }): Promise<AdmissionCommitOutcome>;
  queued(ticketId: string): void;
}

/** Candidate facts needed to make an admission decision. */
export interface AdmissionCandidate {
  readonly nodeId: string;
  readonly decision: CandidateDecision;
}

/** Application handling and advisory placement preview, independent of storage technology. */
export class RequestAdmission {
  public constructor(private readonly port: RequestAdmissionPort) {}

  public async acquire(
    consumerId: string,
    key: string,
    input: unknown,
    options: AcquireOptions = {},
  ): Promise<AcquireResult> {
    if (!key || key.length > 200)
      throw new RangeError("Invalid idempotency key");
    const request = AcquireRequestSchema.parse(
      input,
    ) as unknown as AcquireRequest;
    const automaticLease = options.automaticLease === true;
    const requestHash = hashRequest(request, automaticLease);
    if (options.replayOnly) {
      const prior = await this.port.receipt(consumerId, key);
      if (!prior) throw new ApplicationError("invalid_request");
      return replay(prior, requestHash);
    }

    let prepared: PreparedAdmission;
    try {
      const prior = await this.port.receipt(consumerId, key);
      if (prior) return replay(prior, requestHash);
      if ((request.resources.accelerators?.length ?? 0) > 0)
        throw new RangeError("Accelerator requests are not supported");
      prepared = await this.port.prepare(consumerId, request);
      const candidates = await this.port.candidates(prepared);
      if (!candidates.some(({ decision }) => decision.environmentMatches))
        throw new ApplicationError("environment_unsupported");
    } catch (error) {
      return this.rejectError(consumerId, key, requestHash, error);
    }

    const ticketId = this.port.id();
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
    let committed: AdmissionCommitOutcome;
    try {
      committed = await this.port.commit({
        command: {
          consumerId,
          key,
          requestHash,
          ticketId,
          prepared,
          frozenSelection,
        },
      });
    } catch (error) {
      return this.rejectError(consumerId, key, requestHash, error);
    }
    if (committed.kind === "receipt")
      return replay(committed.receipt, requestHash);
    if (committed.kind === "rejected")
      return this.rejectCode(
        consumerId,
        key,
        requestHash,
        committed.code,
        committed.code === "not_found" ? 404 : 429,
      );
    if (automaticLease) this.port.queued(committed.ticketId);
    return {
      ticketId: committed.ticketId,
      phase: "queued",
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
  ): Promise<AcquireResult> {
    if (error instanceof AcquireRejectedError) throw error;
    const code = rejectionCode(error);
    if (!code) throw error;
    const status =
      code === "not_found" ? 404 : code === "queue_limit_exceeded" ? 429 : 422;
    return this.rejectCode(
      consumerId,
      key,
      requestHash,
      code,
      status,
      error instanceof RangeError ? error.message : undefined,
    );
  }

  private async rejectCode(
    consumerId: string,
    key: string,
    requestHash: string,
    code: (typeof rejectionCodes)[number],
    status: number,
    message?: string,
  ): Promise<AcquireResult> {
    const receipt = await this.port.reject(
      consumerId,
      key,
      requestHash,
      code,
      status,
      this.port.now(),
    );
    return replay(receipt, requestHash, message);
  }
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
