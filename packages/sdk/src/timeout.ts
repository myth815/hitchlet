import { ComputeClientError } from "./recovery.js";

const DEFAULT_REQUEST_TIMEOUT_MILLISECONDS = 30_000;

/**
 * Validates the optional per-request local timeout.
 * @param timeoutMilliseconds - Caller-supplied timeout, when present.
 * @returns A positive safe integer timeout in milliseconds.
 */
export function resolveRequestTimeout(
  timeoutMilliseconds: number | undefined,
): number {
  const timeout = timeoutMilliseconds ?? DEFAULT_REQUEST_TIMEOUT_MILLISECONDS;
  if (!Number.isSafeInteger(timeout) || timeout < 1)
    throw new ComputeClientError({
      code: "INVALID_REQUEST_TIMEOUT",
      message: "The request timeout must be a positive integer.",
    });
  return timeout;
}

/**
 * Computes the absolute local deadline for one request attempt sequence.
 * @param timeoutMilliseconds - Caller-supplied timeout, when present.
 * @param now - Wall-clock source used for the deadline.
 * @returns Absolute deadline in milliseconds.
 */
export function createRequestDeadline(
  timeoutMilliseconds: number | undefined,
  now: () => number = Date.now,
): number {
  const timeout = resolveRequestTimeout(timeoutMilliseconds);
  return now() + timeout;
}

/**
 * Computes how many attempts a request may use.
 * @param retry - Explicit retry disable flag.
 * @param authExchangeToken - One-shot credential exchange marker.
 * @returns One attempt for sensitive or explicitly non-retried requests, otherwise two.
 */
export function maxRequestAttempts(
  retry: boolean | undefined,
  authExchangeToken: string | undefined,
): number {
  return retry === false || authExchangeToken !== undefined ? 1 : 2;
}

/**
 * Decides whether a server error response should be retried.
 * @param status - HTTP status code.
 * @param attempt - Zero-based attempt index.
 * @param maxAttempts - Total allowed attempts.
 * @returns Whether another attempt is permitted.
 */
export function shouldRetryServerResponse(
  status: number,
  attempt: number,
  maxAttempts: number,
): boolean {
  return status >= 500 && attempt + 1 < maxAttempts;
}

export interface RequestAttemptGuard {
  readonly signal: AbortSignal;
  dispose(): void;
}

/**
 * Starts the local deadline timer and cancellation poller for one attempt.
 * @param options - Deadline, cancellation callback, and clock source.
 * @returns Guard containing the aborted-by-deadline/cancel signal and cleanup hook.
 */
export function startRequestAttemptGuard(options: {
  readonly deadline: number;
  readonly isCancelled?: (() => boolean) | undefined;
  readonly onCancelled?: (() => void) | undefined;
  readonly now?: (() => number) | undefined;
}): RequestAttemptGuard {
  const now = options.now ?? Date.now;
  const remaining = options.deadline - now();
  if (remaining <= 0)
    throw new DOMException("Request deadline exceeded", "TimeoutError");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
  const cancelTimer =
    options.isCancelled === undefined
      ? undefined
      : setInterval(() => {
          if (options.isCancelled?.()) {
            options.onCancelled?.();
            controller.abort();
          }
        }, 50);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      if (cancelTimer !== undefined) clearInterval(cancelTimer);
    },
  };
}
