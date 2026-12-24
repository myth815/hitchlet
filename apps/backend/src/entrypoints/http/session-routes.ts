import { roleScopes } from "@hitchlet/access";
import type { FastifyInstance } from "fastify";
import { AuthenticatedPrincipalSchema } from "@hitchlet/contracts";
import { apiError } from "./requests.js";
import { AuthFailure } from "./http-authenticator.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { Authenticator } from "./http-authenticator.js";
/** Exchanges bearer credentials for browser sessions and owns the local login window. */
export function registerSessionRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  auth: Authenticator,
  cookieSecure: boolean,
) {
  const loginFailures = new Map<string, { count: number; since: number }>();
  app.post("/v1/auth/session", async (request, reply) => {
    const ip = request.ip;
    const now = Date.now();
    const failures = loginFailures.get(ip);
    if (failures && now - failures.since < 10 * 60_000 && failures.count >= 5)
      return reply
        .code(429)
        .header("Retry-After", "600")
        .send(apiError(request.id, "login_rate_limited", true));
    let actor;
    try {
      actor = await auth.bearerPrincipal(request, true);
    } catch (error) {
      const active =
        failures && now - failures.since < 10 * 60_000
          ? failures
          : { count: 0, since: now };
      active.count++;
      loginFailures.set(ip, active);
      if (loginFailures.size > 1000) {
        for (const [key, value] of loginFailures)
          if (now - value.since >= 10 * 60_000) loginFailures.delete(key);
        if (loginFailures.size > 1000)
          loginFailures.delete(loginFailures.keys().next().value!);
      }
      throw error;
    }
    loginFailures.delete(ip);
    const expected = roleScopes(actor.role);
    if (
      expected.length !== actor.scopes.length ||
      expected.some((scope) => !actor.scopes.includes(scope))
    )
      throw new AuthFailure("forbidden");
    const session = await auth.createSession(
      actor.consumerId,
      actor.principalId,
    );
    const secure = cookieSecure ? "; Secure" : "";
    const maxAge = 8 * 60 * 60;
    reply.header("Set-Cookie", [
      `hitchlet_session=${encodeURIComponent(session.token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`,
      `hitchlet_csrf=${encodeURIComponent(session.csrfToken)}; Path=/; Max-Age=${maxAge}; SameSite=Strict${secure}`,
    ]);
    reply
      .header("Cache-Control", "no-store")
      .header("X-CSRF-Token", session.csrfToken);
    return reply.code(201).send(
      AuthenticatedPrincipalSchema.parse({
        consumerId: actor.consumerId,
        role: actor.role,
        scopes: actor.scopes,
        source: "session",
      }),
    );
  });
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
    const secure = cookieSecure ? "; Secure" : "";
    reply.header("Set-Cookie", [
      `hitchlet_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure}`,
      `hitchlet_csrf=; Path=/; Max-Age=0; SameSite=Strict${secure}`,
    ]);
    return reply.code(204).send();
  });
}
