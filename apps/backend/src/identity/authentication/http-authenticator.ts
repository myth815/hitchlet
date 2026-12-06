import type { FastifyRequest } from "fastify";
import {
  IdentityAuthenticator,
  IdentityFailure,
  type IdentityRequest,
  type Principal,
} from "@hitchlet/identity";
import { AuthFailure } from "../../common/application-error.js";
import { SQLiteIdentityStore } from "../storage/identity-store.js";

/** Resolves the caller from a Fastify HTTP request at the backend boundary. */
export type IdentifyRequest = (
  request: FastifyRequest,
  write?: boolean,
) => Promise<Principal>;

/** Resolves identities exclusively from persisted credential and session records. */
export class Authenticator {
  private readonly authenticator: IdentityAuthenticator;

  public constructor(
    storage: import("../../persistence/index.js").Storage,
    now: () => number = Date.now,
  ) {
    this.authenticator = new IdentityAuthenticator(
      new SQLiteIdentityStore(storage, now),
      now,
    );
  }

  public createSession(consumerId: string, credentialId: string) {
    return this.translate(() =>
      this.authenticator.createSession(consumerId, credentialId),
    );
  }

  public revokeSession(request: FastifyRequest) {
    return this.translate(() =>
      this.authenticator.revokeSession(request.headers.cookie),
    );
  }

  public bearerPrincipal(
    request: FastifyRequest,
    allowDisabled = false,
  ): Promise<Principal> {
    return this.translate(() =>
      this.authenticator.bearerPrincipal(
        request.headers.authorization,
        allowDisabled,
      ),
    );
  }

  public authenticate(
    request: FastifyRequest,
    write: boolean,
    allowDisabled = false,
  ): Promise<Principal> {
    const identityRequest: IdentityRequest = {
      ...(request.headers.authorization
        ? { authorization: request.headers.authorization }
        : {}),
      ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
      ...(typeof request.headers["x-csrf-token"] === "string"
        ? { csrfToken: request.headers["x-csrf-token"] }
        : {}),
    };
    return this.translate(() =>
      this.authenticator.authenticate(identityRequest, write, allowDisabled),
    );
  }

  private async translate<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof IdentityFailure) throw new AuthFailure(error.code);
      throw error;
    }
  }
}

export { AuthFailure };
export type { Principal };
