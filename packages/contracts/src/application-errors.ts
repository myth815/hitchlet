import { z } from "zod";
import type {
  AcquireClosedFacts,
  AcquireRejectionCode,
} from "./ticket-acquisition.js";
import type { ExecutionRestoreFailure } from "./storage.js";

export type ApplicationErrorCode =
  | "management_result_unknown"
  | "storage_unavailable"
  | "storage_content_unsupported"
  | "storage_range_unsupported"
  | "storage_range_not_satisfiable"
  | "agent_epoch_conflict"
  | "environment_unsupported"
  | "execution_restore_unavailable"
  | "invalid_request"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "queue_limit_exceeded"
  | "acquire_closed"
  | "idempotency_key_reused"
  | "lease_not_renewable"
  | "profile_grant_revoked"
  | "execution_mode_unsupported"
  | "generation_conflict"
  | "lease_version_conflict"
  | "ticket_version_conflict"
  | "lease_expired"
  | "claim_deadline_expired"
  | "lease_lifetime_exhausted"
  | "renewal_deadline_expired"
  | "renewal_in_progress"
  | "lease_not_accessible"
  | "access_material_unavailable"
  | "access_not_applicable"
  | "tool_pack_unsupported"
  | "tool_busy"
  | "tool_pack_mount_conflict"
  | "tool_pack_transition_pending"
  | "memory_expansion_in_progress"
  | "memory_ceiling_exceeded"
  | "memory_capacity_unavailable"
  | "console_credentials_disabled";
export class ApplicationError extends Error {
  constructor(readonly code: ApplicationErrorCode) {
    super(code);
    this.name = "ApplicationError";
  }
}

/** Authentication or request authorization failure understood by the serving boundary. */
export class AuthFailure extends Error {
  /**
   * Creates an authentication or authorization error.
   * @param code - Reason to report at the serving boundary.
   */
  constructor(readonly code: "unauthenticated" | "forbidden" | "csrf_failed") {
    super(code);
  }
}
export const notFound = () => new ApplicationError("not_found");
export const conflict = (code: ApplicationErrorCode = "conflict") =>
  new ApplicationError(code);
export const queueLimitExceeded = () =>
  new ApplicationError("queue_limit_exceeded");
export const preconditionFailed = (
  code:
    | "generation_conflict"
    | "lease_version_conflict"
    | "ticket_version_conflict" = "lease_version_conflict",
) => new ApplicationError(code);

/** Safe feedback derived from the caller's request and applicable limits. */
export const AdmissionLimitSchema = z
  .object({
    field: z.enum([
      "lease.requestedSeconds",
      "lease.maximumLifetimeSeconds",
      "lease.queueTimeoutSeconds",
      "lease.provisioningTimeoutSeconds",
      "resources.cpuMillis",
      "resources.memoryMiB",
      "resources.scratchMiB",
      "resources.cpuLimitMillis",
      "resources.memoryLimitMiB",
    ]),
    reason: z.enum(["above_maximum", "below_initial_request"]),
    requested: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
  })
  .strict();
export type AdmissionLimit = z.infer<typeof AdmissionLimitSchema>;

export class AdmissionLimitError extends RangeError {
  constructor(readonly limit: AdmissionLimit) {
    super(describeAdmissionLimit(limit));
    this.name = "AdmissionLimitError";
  }
}

function describeAdmissionLimit({
  field,
  reason,
  requested,
  limit,
}: AdmissionLimit): string {
  const name = field.slice(field.indexOf(".") + 1);
  if (reason === "below_initial_request")
    return `An execution ceiling cannot be below the initial request (${name}: requested ${requested}, minimum ${limit})`;
  return `${name} exceeds the authorized maximum (requested ${requested}, maximum ${limit})`;
}

/** Constructed only after the original acquire key is durably fenced as rejected. */
export class AcquireRejectedError extends ApplicationError {
  readonly operationOutcome = "rejected" as const;
  constructor(
    code: AcquireRejectionCode,
    message?: string,
    readonly admissionLimit?: AdmissionLimit,
    readonly executionReason?: ExecutionRestoreFailure,
  ) {
    super(code);
    this.name = "AcquireRejectedError";
    if (admissionLimit) this.message = describeAdmissionLimit(admissionLimit);
    else if (message) this.message = message;
  }
}

/** Raised when a late acquisition replay reaches an original key that is terminally closed. */
export class AcquireClosedError extends ApplicationError {
  readonly operationOutcome = "closed" as const;
  constructor(readonly closed: AcquireClosedFacts) {
    super("acquire_closed");
    this.name = "AcquireClosedError";
  }
}
