import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  CancelRequestSchema,
  LeaseRenewalViewSchema,
  ReleaseRequestSchema,
  RenewReceiptSchema,
  RenewRequestSchema,
} from "@hitchlet/contracts";
import type {
  LeaseEnrollment,
  LeaseOperations,
} from "@hitchlet/contracts/lease-environment";
import type { LegacyTicketOwnerEnd } from "@hitchlet/contracts/ticket-lifecycle";
import { apiError, parseInput } from "../../src/entrypoints/http/requests.js";
import type { Principal } from "../../src/entrypoints/http/http-authenticator.js";
import type { TicketProtocolFixture } from "../../src/bootstrap/app.js";
import type { Storage } from "@hitchlet/sqlite";
import { createLeaseService } from "../../src/bootstrap/tickets/leases.js";
import { createTicketService } from "../../src/bootstrap/tickets/tickets.js";
import { SQLiteRenewalStore } from "@hitchlet/sqlite/tickets";

const legacyTicketFixtureRoutes: ReadonlySet<string> = new Set([
  "POST /v1/tickets/:ticketId/release",
  "POST /v1/tickets/:ticketId/cancel",
  "POST /v1/tickets/:ticketId/renew",
  "GET /v1/tickets/:ticketId/renewals/:renewalId",
]);

/**
 * Recognizes an already registered low-level route in the test fixture.
 * @param method - HTTP request method.
 * @param route - Fastify route template.
 * @returns Whether the route is part of the legacy fixture.
 */
function isLegacyTicketFixtureRoute(
  method: string,
  route: string | undefined,
): boolean {
  return legacyTicketFixtureRoutes.has(`${method} ${route}`);
}

/** Internal protocol fixture for regression coverage of lower-level Lease effects. */
interface LegacyTicketFixture {
  /** Lower-level owner termination effects. */
  readonly endings: LegacyTicketOwnerEnd;
  /** Explicit Lease commands used by the fixture. */
  readonly leases: Pick<LeaseOperations, "renew" | "get">;
  /** Prevents fixture commands from mutating automatically managed Tickets. */
  readonly enrollment: LeaseEnrollment;
}

/**
 * Registers explicit owner lifecycle routes for the in-process test fixture.
 * @param app - Isolated HTTP fixture.
 * @param identify - Principal lookup used by the fixture.
 * @param fixture - Lower-level effects under test.
 */
function registerLegacyTicketFixtureRoutes(
  app: FastifyInstance,
  identify: (request: FastifyRequest, write?: boolean) => Promise<Principal>,
  fixture: LegacyTicketFixture,
): void {
  const { endings, leases, enrollment }: LegacyTicketFixture = fixture;
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/release",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (
        await enrollment.isAutomaticTicket(
          actor.consumerId,
          request.params.ticketId,
        )
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const body = parseInput(ReleaseRequestSchema, request.body);
      const ticket = await endings.requestRelease({
        consumerId: actor.consumerId,
        ticketId: request.params.ticketId,
        key,
        body,
      });
      return reply.code(ticket.phase === "released" ? 200 : 202).send(ticket);
    },
  );
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/cancel",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (
        await enrollment.isAutomaticTicket(
          actor.consumerId,
          request.params.ticketId,
        )
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const { reason } = parseInput(CancelRequestSchema, request.body ?? {});
      const ticket = await endings.requestCancel({
        consumerId: actor.consumerId,
        ticketId: request.params.ticketId,
        key,
        body: reason === undefined ? {} : { reason },
      });
      return reply.code(ticket.phase === "released" ? 200 : 202).send(ticket);
    },
  );
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/renew",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (
        await enrollment.isAutomaticTicket(
          actor.consumerId,
          request.params.ticketId,
        )
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const parsed = parseInput(RenewRequestSchema, request.body);
      const requestBody = {
        generation: parsed.generation,
        expectedLeaseVersion: parsed.expectedLeaseVersion,
        ...(parsed.requestedTtlSec !== undefined
          ? { requestedTtlSec: parsed.requestedTtlSec }
          : {}),
      };
      const result = await leases.renew(
        actor.consumerId,
        request.params.ticketId,
        key,
        requestBody,
      );
      if (result.outcome === "confirmed")
        return reply.code(200).send(RenewReceiptSchema.parse(result.receipt));
      if (result.outcome === "pending") {
        const location: string = `/v1/tickets/${request.params.ticketId}/renewals/${result.renewal.id}`;
        return reply
          .code(202)
          .header("location", location)
          .send({
            ...result,
            location,
          });
      }
      return reply.code(409).send(result);
    },
  );
  app.get<{ Params: { ticketId: string; renewalId: string } }>(
    "/v1/tickets/:ticketId/renewals/:renewalId",
    async (request, reply) => {
      const actor = await identify(request);
      if (!actor.scopes.includes("tickets:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (
        await enrollment.isAutomaticTicket(
          actor.consumerId,
          request.params.ticketId,
        )
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const renewal = await leases.get(
        actor.consumerId,
        request.params.ticketId,
        request.params.renewalId,
      );
      return renewal
        ? LeaseRenewalViewSchema.parse(renewal)
        : reply.code(404).send(apiError(request.id, "not_found", false));
    },
  );
}

/**
 * Supplies the lower-level protocol to an isolated controller.
 * @param storage - The existing test ledger.
 * @returns Transport hooks for the regression fixture.
 */
export function createLegacyTicketProtocolFixture(
  storage: Storage,
): TicketProtocolFixture {
  const effects: LegacyTicketFixture = {
    endings: createTicketService({ storage }),
    leases: createLeaseService(storage),
    enrollment: new SQLiteRenewalStore(storage),
  };
  return {
    isExistingRoute: isLegacyTicketFixtureRoute,
    register(
      app: FastifyInstance,
      identify: (
        request: FastifyRequest,
        write?: boolean,
      ) => Promise<Principal>,
    ): void {
      registerLegacyTicketFixtureRoutes(app, identify, effects);
    },
  };
}
