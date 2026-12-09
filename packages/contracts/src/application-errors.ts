export type ApplicationErrorCode =
  | "management_result_unknown"
  | "agent_epoch_conflict"
  | "environment_unsupported"
  | "invalid_request"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "queue_limit_exceeded"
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

/** Constructed only after the original acquire key is durably fenced as rejected. */
export class AcquireRejectedError extends ApplicationError {
  readonly operationOutcome = "rejected" as const;
  constructor(
    code:
      | "invalid_request"
      | "environment_unsupported"
      | "not_found"
      | "queue_limit_exceeded",
    message?: string,
  ) {
    super(code);
    this.name = "AcquireRejectedError";
    if (message) this.message = message;
  }
}
