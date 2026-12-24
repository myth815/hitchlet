import type { ApiErrorResponse } from "@hitchlet/contracts";
import type {
  RecoverableTicketCommand,
  PreparedTicketDelegation,
} from "@hitchlet/contracts/public";

/** Recovery data attached to SDK failures without carrying credentials. */
export interface RecoveryReference {
  readonly command: RecoverableTicketCommand | null;
  /** Original grant, including its key and target, when recovering a delegation. */
  readonly preparedDelegation?: PreparedTicketDelegation;
  readonly ticketId: string | null;
  readonly renewalId: string | null;
  readonly idempotencyKey: string | null;
}

export interface RecoveryReferenceInput {
  readonly command?: RecoverableTicketCommand | null | undefined;
  readonly preparedDelegation?: PreparedTicketDelegation | undefined;
  readonly ticketId?: string | null | undefined;
  readonly renewalId?: string | null | undefined;
  readonly idempotencyKey?: string | null | undefined;
}

/**
 * Builds the standard recovery reference while omitting absent optional details.
 * @param input - Recovery fields supplied by the caller or request context.
 * @returns A recovery reference with null defaults for required slots.
 */
export function createRecoveryReference(
  input: RecoveryReferenceInput = {},
): RecoveryReference {
  return {
    command: input.command ?? null,
    ...(input.preparedDelegation === undefined
      ? {}
      : { preparedDelegation: input.preparedDelegation }),
    ticketId: input.ticketId ?? null,
    renewalId: input.renewalId ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
  };
}

export class ComputeClientError extends Error {
  readonly code: string;
  readonly requestId: string | null;
  readonly retryable: boolean;
  readonly statusCode: number | null;
  readonly operationOutcome: "rejected" | "closed" | null;
  readonly details: ApiErrorResponse["error"]["details"];
  readonly recovery: RecoveryReference;

  constructor(args: {
    code: string;
    message: string;
    requestId?: string | null;
    statusCode?: number | null;
    operationOutcome?: "rejected" | "closed" | null;
    details?: ApiErrorResponse["error"]["details"];
    retryable?: boolean;
    recovery?: Partial<RecoveryReference>;
    cause?: unknown;
  }) {
    super(args.message, { cause: args.cause });
    this.name = "ComputeClientError";
    this.code = args.code;
    this.requestId = args.requestId ?? null;
    this.statusCode = args.statusCode ?? null;
    this.operationOutcome = args.operationOutcome ?? null;
    this.details = Object.freeze({ ...args.details });
    this.retryable = args.retryable ?? false;
    this.recovery = Object.freeze({
      command: args.recovery?.command ?? null,
      ...(args.recovery?.preparedDelegation === undefined
        ? {}
        : { preparedDelegation: args.recovery.preparedDelegation }),
      ticketId: args.recovery?.ticketId ?? null,
      renewalId: args.recovery?.renewalId ?? null,
      idempotencyKey: args.recovery?.idempotencyKey ?? null,
    });
  }
}
