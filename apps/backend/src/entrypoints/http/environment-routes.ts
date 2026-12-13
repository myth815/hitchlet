import {
  DockerInspectionSchema,
  EnvironmentListQuerySchema,
  type DockerInspection,
} from "@hitchlet/contracts";
import type { EnvironmentQueryService } from "@hitchlet/contracts/environment-query";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { normalizeLimitQuery, parseInput, uuidParam } from "./requests.js";
import {
  AuthFailure,
  type IdentifyRequest,
  type Principal,
} from "./http-authenticator.js";
import type { ManagementService } from "../../workflows/manage-platform/management.js";

/** Authorization and query dependencies of the environment HTTP routes. */
interface EnvironmentRouteOptions {
  readonly identify: IdentifyRequest;
  readonly hasFullAdminAccess: (principal: Principal) => boolean;
  readonly inspectDocker: (id: string) => Promise<DockerInspection>;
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
  async function visibleEnvironment(request: FastifyRequest) {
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
    return environment;
  }
  app.get("/v1/environments/:environmentId", async (request, reply) => {
    const environment = await visibleEnvironment(request);
    reply.header("Cache-Control", "no-store");
    return environment;
  });
  app.get("/v1/environments/:environmentId/docker", async (request, reply) => {
    const environment = await visibleEnvironment(request);
    if (
      environment.provider !== "docker" ||
      environment.environmentType !== "container"
    )
      throw new ApplicationError("not_found");
    reply.header("Cache-Control", "no-store");
    return DockerInspectionSchema.parse(
      await options.inspectDocker(environment.id),
    );
  });
}
