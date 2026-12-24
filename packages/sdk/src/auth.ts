import { ComputeClientError, type RecoveryReference } from "./recovery.js";

export type SdkAuth =
  | { readonly kind: "bearer"; readonly token: string }
  | {
      readonly kind: "cookie";
      /** CSRF token supplied by the host application; never placed in a URL. */
      readonly csrfToken?: string | (() => string | Promise<string>);
    };

/**
 * Validates one-shot or caller-supplied bearer token material.
 * @param token - Candidate bearer token.
 * @param message - Public error message for an invalid token.
 * @returns The validated token string.
 */
export function requireBearerToken(token: unknown, message: string): string {
  if (typeof token !== "string" || token.trim().length === 0)
    throw new ComputeClientError({ code: "INVALID_REQUEST", message });
  return token;
}

/**
 * Sets a credential header without exposing rejected material through Headers errors.
 * @param headers - Request headers receiving the credential.
 * @param name - Header name.
 * @param value - Candidate header value.
 * @param recovery - Safe recovery reference attached to configuration errors.
 */
function setCredentialHeader(
  headers: Headers,
  name: string,
  value: unknown,
  recovery: RecoveryReference,
): void {
  if (typeof value !== "string")
    throw new ComputeClientError({
      code: "AUTH_CONFIGURATION_ERROR",
      message: "Authentication material must be a valid HTTP header value.",
      recovery,
    });
  try {
    headers.set(name, value);
  } catch {
    // Headers implementations include the rejected value in TypeError messages.
    // Do not attach that exception as cause because it may contain a credential.
    throw new ComputeClientError({
      code: "AUTH_CONFIGURATION_ERROR",
      message: "Authentication material must be a valid HTTP header value.",
      recovery,
    });
  }
}

/**
 * Applies one-shot exchange or configured bearer authentication to request headers.
 * @param headers - Request headers receiving Authorization.
 * @param auth - Configured SDK authentication mode.
 * @param authExchangeToken - One-shot bearer exchange credential, when present.
 * @param recovery - Safe recovery reference attached to validation errors.
 */
export function applyAuthorization(
  headers: Headers,
  auth: SdkAuth | undefined,
  authExchangeToken: string | undefined,
  recovery: RecoveryReference,
): void {
  if (authExchangeToken !== undefined) {
    requireBearerToken(
      authExchangeToken,
      "A non-empty bearer token is required for session exchange.",
    );
    setCredentialHeader(
      headers,
      "Authorization",
      `Bearer ${authExchangeToken}`,
      recovery,
    );
  } else if (auth?.kind === "bearer")
    setCredentialHeader(
      headers,
      "Authorization",
      `Bearer ${auth.token}`,
      recovery,
    );
}

/**
 * Applies cookie-session CSRF protection exactly where the request contract requires it.
 * @param headers - Request headers receiving X-CSRF-Token.
 * @param auth - Configured SDK authentication mode.
 * @param options - Write method and CSRF requirements for this request.
 */
export async function applyCsrfProtection(
  headers: Headers,
  auth: SdkAuth | undefined,
  options: {
    readonly method: string;
    readonly sendsJson: boolean;
    readonly authExchangeToken: string | undefined;
    readonly cookieCsrf: boolean | undefined;
    readonly recovery: RecoveryReference;
  },
): Promise<void> {
  if (
    (options.sendsJson || options.method === "DELETE") &&
    options.authExchangeToken === undefined &&
    (options.cookieCsrf || auth?.kind === "cookie")
  ) {
    if (auth?.kind !== "cookie" || auth.csrfToken === undefined) {
      if (options.cookieCsrf || options.method === "DELETE")
        throw new ComputeClientError({
          code: "AUTH_CONFIGURATION_ERROR",
          message:
            "Cookie session writes require a configured CSRF token provider.",
          recovery: options.recovery,
        });
    } else {
      let token: string;
      try {
        token =
          typeof auth.csrfToken === "function"
            ? await auth.csrfToken()
            : auth.csrfToken;
      } catch {
        throw new ComputeClientError({
          code: "AUTH_CONFIGURATION_ERROR",
          message: "The CSRF token provider failed before the write was sent.",
          recovery: options.recovery,
        });
      }
      setCredentialHeader(headers, "X-CSRF-Token", token, options.recovery);
    }
  }
}

/**
 * Resolves fetch credential handling for a request.
 * @param auth - Configured SDK authentication mode.
 * @param authExchangeToken - One-shot bearer exchange credential, when present.
 * @returns Whether the fetch implementation should include browser credentials.
 */
export function requestCredentials(
  auth: SdkAuth | undefined,
  authExchangeToken: string | undefined,
): RequestCredentials {
  return authExchangeToken !== undefined || auth?.kind === "cookie"
    ? "include"
    : "omit";
}

/**
 * Applies bearer authentication to the long-lived event stream.
 * @param headers - Event stream request headers.
 * @param auth - Configured SDK authentication mode.
 * @param recovery - Empty recovery reference for configuration errors.
 */
export function applyEventStreamAuthorization(
  headers: Headers,
  auth: SdkAuth | undefined,
  recovery: RecoveryReference,
): void {
  if (auth?.kind === "bearer")
    setCredentialHeader(
      headers,
      "Authorization",
      `Bearer ${auth.token}`,
      recovery,
    );
}
