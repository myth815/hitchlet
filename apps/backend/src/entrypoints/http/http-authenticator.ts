import type { Logto } from "./identity/logto.js";
import type { FastifyRequest } from "fastify";
import {
  IdentityAuthenticator,
  IdentityFailure,
  type IdentityCredentialStore,
  type IdentityRequest,
  type Principal,
} from "@hitchlet/identity";
import { AuthFailure } from "@hitchlet/contracts/application-errors";

/** Resolves the caller from a Fastify HTTP request at the backend boundary. */
export type IdentifyRequest = (
  request: FastifyRequest,
  write?: boolean,
) => Promise<Principal>;

/** Resolves identities exclusively from persisted credential and session records. */
export class Authenticator {
  private readonly authenticator: IdentityAuthenticator;

  public constructor(
    credentials: IdentityCredentialStore,
    public readonly logto: Logto | undefined,
    now: () => number = Date.now,
  ) {
    this.authenticator = new IdentityAuthenticator(credentials, now);
  }

  public createSession(consumerId: string) {
    return this.translate(() => this.authenticator.createSession(consumerId));
  }

  public revokeSession(request: FastifyRequest) {
    return this.translate(() =>
      this.authenticator.revokeSession(request.headers.cookie),
    );
  }

  public async authenticate(
    request: FastifyRequest,
    write: boolean,
    allowDisabled = false,
  ): Promise<Principal> {
    if (!this.logto) throw new AuthFailure("unauthenticated");
    const authorization = request.headers.authorization;
    if (authorization !== undefined) {
      const token = /^Bearer (\S+)$/iu.exec(authorization)?.[1];
      const identity = token && (await this.logto.machine(token));
      if (!identity) throw new AuthFailure("unauthenticated");
      return this.translate(() =>
        this.authenticator.bearerPrincipal(identity, allowDisabled),
      );
    }
    const identityRequest: IdentityRequest = {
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
