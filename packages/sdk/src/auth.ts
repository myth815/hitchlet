import { ComputeClientError, type RecoveryReference } from "./recovery.js";

export type SdkAuth =
  | {
      readonly kind: "bearer";
      readonly token: string | (() => Promise<string>);
    }
  | {
      readonly kind: "cookie";
      /** CSRF token supplied by the host application; never placed in a URL. */
      readonly csrfToken?: string | (() => string | Promise<string>);
    };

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
    readonly cookieCsrf: boolean | undefined;
    readonly recovery: RecoveryReference;
  },
): Promise<void> {
  if (
    (options.sendsJson || options.method === "DELETE") &&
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

/** Returns the fetch credentials mode for the chosen authentication. */
export function requestCredentials(
  auth: SdkAuth | undefined,
): RequestCredentials {
  return auth?.kind === "cookie" ? "include" : "omit";
}

/** Applies the configured service credential to a request or event stream. */
export async function applyAuthorization(
  headers: Headers,
  auth: SdkAuth | undefined,
  recovery: RecoveryReference,
): Promise<void> {
  if (auth?.kind !== "bearer") return;
  let token: string;
  try {
    token = typeof auth.token === "function" ? await auth.token() : auth.token;
  } catch {
    throw new ComputeClientError({
      code: "AUTH_CONFIGURATION_ERROR",
      message: "The bearer credential provider did not return an access token.",
      recovery,
    });
  }
  if (typeof token !== "string" || token.trim().length === 0)
    throw new ComputeClientError({
      code: "AUTH_CONFIGURATION_ERROR",
      message: "A bearer access token is required.",
      recovery,
    });
  setCredentialHeader(headers, "Authorization", `Bearer ${token}`, recovery);
}
