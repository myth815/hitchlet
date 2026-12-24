import {
  ApiErrorResponseSchema,
  consumerTicketContractHeader,
  type ApiErrorResponse,
  type ResourceEvent,
} from "@hitchlet/contracts";
import type {
  RecoverableTicketCommand,
  PreparedTicketDelegation,
} from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import {
  managementRequestContract,
  PreparedManagementRequestSchema,
  type PreparedManagementRequest,
} from "@hitchlet/contracts/admin";
import {
  applyAuthorization,
  applyCsrfProtection,
  requestCredentials,
  type SdkAuth,
} from "./auth.js";
import {
  eventStreamCredentials,
  eventStreamHeaders,
  readEventStream,
  validateEventCursor,
} from "./event-stream.js";
import { ComputeClientError, createRecoveryReference } from "./recovery.js";
import { freezeDeep } from "./request.js";
import {
  createRequestDeadline,
  maxRequestAttempts,
  shouldRetryServerResponse,
  startRequestAttemptGuard,
  type RequestAttemptGuard,
} from "./timeout.js";

export type { SdkAuth } from "./auth.js";
export { ComputeClientError } from "./recovery.js";
export type { RecoveryReference } from "./recovery.js";

export interface SdkRuntime {
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface SdkOptions extends SdkRuntime {
  readonly auth?: SdkAuth;
  /** Called before a whitelisted non-secret management write is sent. Persist the original body/key for explicit recovery. */
  readonly onManagementPrepared?: (
    request: PreparedManagementRequest,
  ) => void | Promise<void>;
  readonly onManagementSettled?: (key: string) => void | Promise<void>;
}

export interface RequestContext {
  /** Binary source publication with metadata separated from the streamed body. */
  readonly artifactUpload?: { readonly file: Blob; readonly metadata: string };
  /** Selects the consumer Ticket representation; the isolated legacy fixture defaults to legacy when omitted. */
  readonly ticketContract?: "consumer";
  /** Quoted numeric version required by the controller for immutable-revision activation. */
  readonly expectedVersion?: number;
  readonly command?: RecoverableTicketCommand;
  /** Original grant eligible for keyed recovery and a durable admission rejection. */
  readonly preparedDelegation?: PreparedTicketDelegation;
  readonly ticketId?: string;
  readonly renewalId?: string;
  readonly key?: string;
  /** Send the original Idempotency-Key on a read-only receipt lookup. */
  readonly keyOnRead?: boolean;
  /** One-shot bearer credential exchange; omitted from recovery data and never retried. */
  readonly authExchangeToken?: string;
  /** Require the configured cookie-mode CSRF provider, used by session logout. */
  readonly cookieCsrf?: boolean;
  /** Accept a contractually bodyless response such as DELETE /session 204. */
  readonly allowEmptyResponse?: boolean;
  /** Disable retry for credential-sensitive endpoints. */
  readonly retry?: boolean;
  /** Permit parsing a contractually defined non-success body, such as the isolated renewal outcome. */
  readonly acceptedStatuses?: readonly number[];
  /** Bounds local network waiting; abort does not undo a write already accepted by the server. */
  readonly timeoutMilliseconds?: number;
  readonly isCancelled?: () => boolean;
}

export class HttpTransport {
  readonly baseUrl: URL;
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly fetcher: typeof fetch;

  constructor(
    baseUrl: string,
    private readonly options: SdkOptions = {},
  ) {
    this.baseUrl = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async request<T>(
    path: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    body: unknown,
    parse: (value: unknown, response: Response) => T,
    context: RequestContext = {},
  ): Promise<T> {
    const requestDeadline = createRequestDeadline(context.timeoutMilliseconds);
    const url = new URL(path.replace(/^\//, ""), this.baseUrl);
    const recovery = createRecoveryReference({
      command: context.command,
      preparedDelegation: context.preparedDelegation,
      ticketId: context.ticketId,
      renewalId: context.renewalId,
      idempotencyKey: context.key,
    });
    const headers = new Headers({ Accept: "application/json" });
    if (context.ticketContract !== undefined) {
      headers.set(consumerTicketContractHeader, context.ticketContract);
    }
    if (context.expectedVersion !== undefined) {
      if (
        !Number.isSafeInteger(context.expectedVersion) ||
        context.expectedVersion < 1
      )
        throw new ComputeClientError({
          code: "INVALID_REQUEST",
          message: "Expected version must be a positive safe integer.",
        });
      headers.set("If-Match", `"${context.expectedVersion}"`);
    }
    const auth = this.options.auth;
    applyAuthorization(headers, auth, context.authExchangeToken, recovery);
    const sendsJson =
      (method === "POST" ||
        method === "PUT" ||
        method === "PATCH" ||
        (method === "DELETE" && body !== undefined)) &&
      context.authExchangeToken === undefined;
    if (sendsJson) {
      if (context.artifactUpload) {
        headers.set("Content-Type", "application/octet-stream");
        headers.set("X-Hitchlet-Artifact", context.artifactUpload.metadata);
      } else {
        headers.set("Content-Type", "application/json");
      }
      if (!context.key)
        throw new ComputeClientError({
          code: "IDEMPOTENCY_KEY_REQUIRED",
          message: "A prepared idempotency key is required for every write.",
          recovery,
        });
    }
    if (
      context.authExchangeToken === undefined &&
      context.key !== undefined &&
      (sendsJson || context.keyOnRead === true)
    ) {
      headers.set("Idempotency-Key", context.key);
    }
    await applyCsrfProtection(headers, auth, {
      method,
      sendsJson,
      authExchangeToken: context.authExchangeToken,
      cookieCsrf: context.cookieCsrf,
      recovery,
    });
    const init: RequestInit = {
      method,
      headers,
      ...(sendsJson
        ? { body: context.artifactUpload?.file ?? JSON.stringify(body) }
        : {}),
      credentials: requestCredentials(auth, context.authExchangeToken),
    };
    let managementPrepared: PreparedManagementRequest | undefined;
    if (
      this.options.onManagementPrepared &&
      (method === "POST" || method === "PUT") &&
      context.key &&
      managementRequestContract(method, path)
    ) {
      const prepared = freezeDeep(
        PreparedManagementRequestSchema.parse({
          kind: "management",
          method,
          path,
          body: JSON.parse(JSON.stringify(body)) as unknown,
          idempotencyKey: context.key,
          ...(context.expectedVersion === undefined
            ? {}
            : { expectedVersion: context.expectedVersion }),
        }),
      );
      try {
        await this.options.onManagementPrepared(prepared);
      } catch (error) {
        if (
          error instanceof ComputeClientError &&
          error.code === "MANAGEMENT_INTENT_PENDING"
        )
          throw error;
        throw new ComputeClientError({
          code: "PREPARED_MANAGEMENT_SAVE_FAILED",
          message:
            "The management request was not sent because its original command could not be saved.",
          recovery,
        });
      }
      managementPrepared = prepared;
    }
    let response: Response | undefined;
    let networkError: unknown;
    let json: unknown;
    let bodyReadError: unknown;
    let bodyReadFailed = false;
    let responseTimedOut = false;
    let responseCancelled = false;
    // Retry writes with the same body and idempotency key.
    const maxAttempts = maxRequestAttempts(
      context.retry,
      context.authExchangeToken,
    );
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let guard: RequestAttemptGuard | undefined;
      try {
        guard = startRequestAttemptGuard({
          deadline: requestDeadline,
          isCancelled: context.isCancelled,
          onCancelled: () => {
            responseCancelled = true;
          },
        });
        response = await this.fetcher(url, {
          ...init,
          signal: guard.signal,
        });
        networkError = undefined;
        if (shouldRetryServerResponse(response.status, attempt, maxAttempts))
          continue;
        if (response.status === 204 && context.allowEmptyResponse) {
          json = undefined;
          break;
        }
        try {
          json = await response.json();
        } catch (error) {
          bodyReadFailed = true;
          bodyReadError = error;
          responseTimedOut = guard.signal.aborted && !responseCancelled;
        }
        break;
      } catch (error) {
        if (error instanceof ComputeClientError) throw error;
        if (responseCancelled)
          throw new ComputeClientError({
            code: "WAIT_CANCELLED",
            message:
              "Local wait cancelled; the server-side resource was not changed.",
            retryable: false,
            recovery,
            cause: error,
          });
        networkError = error;
        if (attempt + 1 === maxAttempts) {
          throw new ComputeClientError({
            code: "NETWORK_RESULT_UNKNOWN",
            message:
              "The request result is unknown; a timeout or connection failure does not prove the server did not act.",
            retryable: true,
            recovery,
            cause: error,
          });
        }
      } finally {
        guard?.dispose();
      }
    }
    if (networkError !== undefined || response === undefined) {
      throw new ComputeClientError({
        code: "NETWORK_RESULT_UNKNOWN",
        message:
          "The request result is unknown; recover with the original command and idempotency key.",
        retryable: true,
        recovery,
        cause: networkError,
      });
    }
    if (bodyReadFailed) {
      if (responseCancelled)
        throw new ComputeClientError({
          code: "WAIT_CANCELLED",
          message:
            "Local wait cancelled; the server-side resource was not changed.",
          retryable: false,
          recovery,
          cause: bodyReadError,
        });
      if (responseTimedOut)
        throw new ComputeClientError({
          code: "NETWORK_RESULT_UNKNOWN",
          message:
            "The response body timed out; the server may already have completed the request.",
          retryable: true,
          recovery,
          statusCode: response.status,
          cause: bodyReadError,
        });
      throw new ComputeClientError({
        code: response.ok ? "INVALID_RESPONSE" : "HTTP_ERROR",
        message: response.ok
          ? "The server returned invalid JSON."
          : `The server returned HTTP ${response.status} with an unreadable error body.`,
        retryable: !response.ok && response.status >= 500,
        recovery,
        statusCode: response.status,
        cause: bodyReadError,
      });
    }
    if (!response.ok) {
      let payload: ApiErrorResponse["error"] | undefined;
      try {
        payload = parseResponse(ApiErrorResponseSchema, json).error;
      } catch {
        // Keep the existing HTTP_ERROR path for malformed error responses.
      }
      if (payload) {
        throw new ComputeClientError({
          code: payload.code,
          message: payload.message,
          details: payload.details,
          requestId: payload.requestId,
          retryable: payload.retryable,
          statusCode: response.status,
          operationOutcome:
            (path === "/v1/tickets" ||
              context.preparedDelegation !== undefined) &&
            method === "POST" &&
            !!context.key &&
            (payload.operationOutcome === "rejected" ||
              payload.operationOutcome === "closed")
              ? payload.operationOutcome
              : null,
          recovery,
        });
      }
      if (!context.acceptedStatuses?.includes(response.status)) {
        throw new ComputeClientError({
          code: "HTTP_ERROR",
          message: `The server returned HTTP ${response.status} with an invalid error body.`,
          retryable: response.status >= 500,
          recovery,
          statusCode: response.status,
        });
      }
    }
    try {
      const value = parse(json, response);
      if (managementPrepared)
        await this.options.onManagementSettled?.(
          managementPrepared.idempotencyKey,
        );
      return value;
    } catch (error) {
      if (error instanceof ComputeClientError) throw error;
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message:
          "The server returned a response that does not match the public contract.",
        statusCode: response.status,
        recovery,
        cause: error,
      });
    }
  }

  /** One authenticated SSE connection. The caller owns bounded reconnect/backoff and persists only the decimal event cursor. */
  async watchEvents(
    after: string,
    signal: AbortSignal,
    onEvent: (event: ResourceEvent) => void,
    onConnected: () => void,
  ): Promise<void> {
    validateEventCursor(after);
    const headers = eventStreamHeaders(after, this.options.auth);
    const response = await this.fetcher(
      new URL("v1/events/stream", this.baseUrl),
      {
        headers,
        signal,
        credentials: eventStreamCredentials(this.options.auth),
      },
    );
    await readEventStream(response, signal, onEvent, onConnected);
  }
}

export function queryString(
  values: Record<string, string | number | undefined>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}
