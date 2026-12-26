import { parseResponse } from "./response.js";
import { AuthenticatedPrincipalSchema } from "@hitchlet/contracts";
import type { AuthenticatedPrincipal } from "@hitchlet/contracts/public";
import type { HttpTransport } from "./transport.js";

/** Browser session operations. The caller owns credential storage and cookie lifecycle. */
export class SessionCommands {
  constructor(private readonly http: HttpTransport) {}

  /** Read the principal associated with the configured bearer or cookie credentials. */
  async me(): Promise<AuthenticatedPrincipal> {
    return this.http.request("/v1/auth/me", "GET", undefined, (value) =>
      parseResponse(AuthenticatedPrincipalSchema, value),
    );
  }

  /** End the cookie session; local cookie and CSRF providers remain application-owned. */
  async logout(): Promise<void> {
    return this.http.request(
      "/v1/auth/session",
      "DELETE",
      undefined,
      (value, response) => {
        if (response.status !== 204 || value !== undefined)
          throw new Error(
            "Session logout must return HTTP 204 without a body.",
          );
      },
      { cookieCsrf: true, allowEmptyResponse: true, retry: false },
    );
  }
}
