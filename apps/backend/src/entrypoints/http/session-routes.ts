import type { FastifyInstance } from "fastify";
import { AuthenticatedPrincipalSchema } from "@hitchlet/contracts";
import {
  AuthFailure,
  type IdentifyRequest,
  type Authenticator,
} from "./http-authenticator.js";

const transactionCookie = "__Host-hitchlet_login";
const attributes = "Path=/; Secure; HttpOnly; SameSite=Lax";
const clearTransaction = `${transactionCookie}=; ${attributes}; Max-Age=0`;
const sessionAttributes = "Path=/; Secure; SameSite=Strict";
const maxAge = 8 * 60 * 60;

export function registerSessionRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  auth: Authenticator,
): void {
  const { logto } = auth;
  if (!logto) {
    app.get("/v1/auth/login", async (_request, reply) => {
      return reply.redirect("/?signIn=unavailable", 303);
    });
  } else {
    app.get("/v1/auth/login", async (request, reply) => {
      const query = new URL(request.url, logto.origin).searchParams;
      try {
        const flow = await logto.begin(query.get("returnTo") ?? "/");
        return reply
          .header("Cache-Control", "no-store")
          .header("Referrer-Policy", "no-referrer")
          .header(
            "Set-Cookie",
            `${transactionCookie}=${encodeURIComponent(flow.transaction)}; ${attributes}; Max-Age=600`,
          )
          .redirect(flow.authorization.href, 303);
      } catch {
        return reply.redirect(logto.origin + "/?signIn=unavailable", 303);
      }
    });
    app.get("/v1/auth/callback", async (request, reply) => {
      reply
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer");
      const cookie = request.headers.cookie
        ?.split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(transactionCookie + "="));
      let completed;
      try {
        if (!cookie) throw new Error("Login transaction missing");
        completed = await logto.complete(
          new URL(request.url, logto.origin).search,
          decodeURIComponent(cookie.slice(transactionCookie.length + 1)),
        );
        if (!completed.consumerId) throw new AuthFailure("forbidden");
        const session = await auth.createSession(completed.consumerId);
        reply.header("Set-Cookie", [
          clearTransaction,
          `hitchlet_session=${session.token}; ${sessionAttributes}; HttpOnly; Max-Age=${maxAge}`,
          `hitchlet_csrf=${session.csrfToken}; ${sessionAttributes}; Max-Age=${maxAge}`,
        ]);
        return reply.redirect(logto.origin + completed.returnTo, 303);
      } catch (error) {
        reply.header("Set-Cookie", clearTransaction);
        return reply.redirect(
          logto.origin +
            (error instanceof AuthFailure
              ? "/?signIn=forbidden"
              : "/?signIn=failed"),
          303,
        );
      }
    });
  }
  app.get("/v1/auth/me", async (request, reply) => {
    const actor = await identify(request);
    reply.header("Cache-Control", "no-store");
    return AuthenticatedPrincipalSchema.parse({
      consumerId: actor.consumerId,
      role: actor.role,
      scopes: actor.scopes,
      source: actor.source,
    });
  });
  app.delete("/v1/auth/session", async (request, reply) => {
    const actor = await identify(request, true);
    if (actor.source !== "session") throw new AuthFailure("forbidden");
    await auth.revokeSession(request);
    reply.header("Set-Cookie", [
      `hitchlet_session=; ${sessionAttributes}; HttpOnly; Max-Age=0`,
      `hitchlet_csrf=; ${sessionAttributes}; Max-Age=0`,
    ]);
    return reply.code(204).send();
  });
}
