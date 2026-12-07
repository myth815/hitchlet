import { EnvironmentListQuerySchema } from "@hitchlet/contracts";
import type { EnvironmentQueryService } from "@hitchlet/contracts/environment-query";
import type { FastifyInstance } from "fastify";
import { ApplicationError } from "../../common/application-error.js";
import {
  normalizeLimitQuery,
  parseInput,
  uuidParam,
} from "../../entrypoints/http/requests.js";
import {
  AuthFailure,
  type IdentifyRequest,
  type Principal,
} from "../../identity/index.js";
import type { ManagementService } from "../../workflows/manage-platform/management.js";

/** Authorization and query dependencies of the environment HTTP routes. */
interface EnvironmentRouteOptions {
  readonly identify: IdentifyRequest;
  readonly hasFullAdminAccess: (principal: Principal) => boolean;
  readonly environmentQueries: EnvironmentQueryService;
  readonly managementAuthorization: Pick<ManagementService, "authorize">;
}

/**
 * Registers environment listing and detail with their original actor projections.
 * @param app - HTTP server carrying the normal management hooks.
 * @param options - Authorization and environment query dependencies.
 */
export function registerEnvironmentRoutes(
  app: FastifyInstance,
  options: EnvironmentRouteOptions,
): void {
  const {
    identify,
    hasFullAdminAccess,
    environmentQueries,
    managementAuthorization,
  }: EnvironmentRouteOptions = options;
  app.get("/v1/environments", async (request, reply) => {
    const actor = await identify(request);
    if (!actor.scopes.includes("tickets:read"))
      throw new AuthFailure("forbidden");
    const query = parseInput(
      EnvironmentListQuerySchema,
      normalizeLimitQuery(request.query),
    );
    const includeTopology = hasFullAdminAccess(actor);
    const managed = query.scope === "managed";
    if (managed && !includeTopology) throw new AuthFailure("forbidden");
    reply.header("Cache-Control", "no-store");
    return environmentQueries.environments(
      managed ? null : actor.consumerId,
      includeTopology,
      query,
    );
  });
  app.get("/v1/environments/:environmentId", async (request, reply) => {
    const actor = await identify(request);
    if (!actor.scopes.includes("tickets:read"))
      throw new AuthFailure("forbidden");
    const includeTopology = hasFullAdminAccess(actor);
    const id = uuidParam(request.params, "environmentId");
    let environment = await environmentQueries.environment(
      includeTopology ? null : actor.consumerId,
      includeTopology,
      id,
    );
    if (
      !environment &&
      actor.consumerStatus === "active" &&
      ["admin", "operator", "viewer"].includes(actor.role)
    ) {
      const ticketId = await environmentQueries.environmentTicket(id);
      if (ticketId) {
        await managementAuthorization.authorize(actor, ticketId);
        environment = await environmentQueries.environment(null, false, id);
      }
    }
    if (!environment) throw new ApplicationError("not_found");
    reply.header("Cache-Control", "no-store");
    return environment;
  });
}
