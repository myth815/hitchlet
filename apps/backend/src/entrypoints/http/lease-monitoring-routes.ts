import { LeaseMonitoringSettingsSchema } from "@hitchlet/contracts/lease-monitoring";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { LeaseMonitoringService } from "../../workflows/manage-environment/lease-monitoring.js";
import {
  AuthFailure,
  type IdentifyRequest,
  type Principal,
} from "./http-authenticator.js";
import { parseInput } from "./requests.js";

type TicketRoute = { Params: { ticketId: string } };

const date = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const range = z
  .object({ since: date.optional(), until: date.optional() })
  .strict();

/** Installs the consumer and administrator projections of the same Lease data. */
export function registerLeaseMonitoringRoutes(
  app: FastifyInstance,
  service: LeaseMonitoringService,
  identify: IdentifyRequest,
  hasFullAdminAccess: (principal: Principal) => boolean,
): void {
  // The outer onClose hook owns SQLite. Drain accepted telemetry before it runs.
  app.addHook("preClose", () => service.close());
  const path = "/v1/tickets/:ticketId/monitoring";
  app.get<TicketRoute>(path, async (request, reply) => {
    const actor = await identify(request);
    if (!actor.scopes.includes("tickets:read"))
      throw new AuthFailure("forbidden");
    reply.header("Cache-Control", "no-store");
    return service.view(
      parseInput(z.uuid(), request.params.ticketId),
      hasFullAdminAccess(actor) ? undefined : actor.consumerId,
    );
  });
  app.put<TicketRoute>(path, async (request, reply) => {
    const actor = await identify(request, true);
    if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
      throw new AuthFailure("forbidden");
    reply.header("Cache-Control", "no-store");
    return service.configure(
      parseInput(z.uuid(), request.params.ticketId),
      actor.consumerId,
      parseInput(LeaseMonitoringSettingsSchema, request.body),
    );
  });
  app.get<TicketRoute>(path + "/samples", async (request, reply) => {
    const actor = await identify(request);
    if (!actor.scopes.includes("tickets:read"))
      throw new AuthFailure("forbidden");
    const query = parseInput(range, request.query);
    const until = query.until ?? Date.now();
    const since = query.since ?? Math.max(0, until - 60 * 60_000);
    if (since > until) throw new RangeError("Invalid profile time window");
    reply.header("Cache-Control", "no-store");
    return service.history(
      parseInput(z.uuid(), request.params.ticketId),
      hasFullAdminAccess(actor) ? undefined : actor.consumerId,
      since,
      until,
    );
  });
}
