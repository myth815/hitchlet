import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AcquireReceiptSchema,
  AcquireRequestSchema,
  CancelRequestSchema,
  ConsumerAcquireReceiptSchema,
  ConsumerTicketEndRequestSchema,
  EventQuerySchema,
  LeaseRenewalViewSchema,
  ReleaseRequestSchema,
  RenewReceiptSchema,
  RenewRequestSchema,
  ResourceEventPageSchema,
  RevokeRequestSchema,
  TicketListQuerySchema,
  consumerTicketContractHeader,
  consumerTicketContractValue,
} from "@hitchlet/contracts";
import { ApplicationError } from "../../common/application-error.js";
import type { Principal } from "../../identity/index.js";
import {
  apiError,
  normalizeLimitQuery,
  parseInput,
  safeJson,
  uuidParam,
} from "../../entrypoints/http/requests.js";
import type { ExecutionSelection } from "../../execution/dispatch/execution-registry.js";
import type { Storage } from "../../persistence/index.js";
import type { ResourceEventReader } from "../../audit/resource-history/resource-event-reader.js";
import type { TicketLifecycleEvents } from "../events/ticket-lifecycle-events.js";
import { TicketCleanupProofReader } from "../fulfillment/ticket-cleanup-proof.js";
import { TicketReadyInventoryReader } from "../fulfillment/ticket-ready-inventory.js";
import { TicketCommandService } from "@hitchlet/ticket-lifecycle/commands";
import { SQLiteTicketCommandJournal } from "@hitchlet/sqlite/tickets";
import { isAutomaticConsumerTicket } from "../lifecycle/consumer-ticket-lifecycle.js";
import { createLeaseService, type LeaseService } from "../lifecycle/leases.js";
import { TicketService } from "../lifecycle/tickets.js";
import { TicketQueries, consumerTicket } from "../read/queries.js";
import { registerCleanupProofRoute } from "./cleanup-proof-route.js";
import { registerReadyInventoryRoute } from "./ready-inventory-route.js";

const existingTicketRoutes: ReadonlySet<string> = new Set([
  "GET /v1/tickets",
  "POST /v1/tickets",
  "GET /v1/tickets/:ticketId",
  "PATCH /v1/tickets/:ticketId",
  "GET /v1/tickets/:ticketId/ready-inventory",
  "GET /v1/tickets/:ticketId/cleanup-proof",
  "POST /v1/tickets/:ticketId/release",
  "POST /v1/tickets/:ticketId/cancel",
  "POST /v1/tickets/:ticketId/renew",
  "GET /v1/tickets/:ticketId/renewals/:renewalId",
  "GET /v1/tickets/:ticketId/events",
]);

/**
 * Identifies routes that preserve the owner's access to existing Tickets.
 * @param method - Incoming HTTP method.
 * @param route - Fastify's registered route template.
 * @returns Whether the owner's existing Ticket permissions apply.
 */
export function isExistingTicketRoute(
  method: string,
  route: string | undefined,
): boolean {
  return existingTicketRoutes.has(`${method} ${route}`);
}

interface TicketRouteOptions {
  /** Ticket storage shared with the controller's workers. */
  readonly storage: Storage;
  /** Execution modes permitted for new acquisitions. */
  readonly enabledExecutionMode: ExecutionSelection;
  /** Contract used by requests without an explicit mode header. */
  readonly consumerTicketsByDefault: boolean;
  /** Application authentication and disabled-consumer policy. */
  readonly identify: (
    request: FastifyRequest,
    write?: boolean,
  ) => Promise<Principal>;
  /** Shared reader for resource events, scoped to the current Ticket here. */
  readonly eventReader: Pick<ResourceEventReader, "events">;
  /** Optional notifications to the reconciliation workers. */
  readonly ticketEvents?: TicketLifecycleEvents;
  /** Current readiness of the controller's recovery process. */
  readonly recoveryState?: () => "ready" | "recovering" | "unavailable";
}

/**
 * Registers consumer Tickets, legacy lifecycle commands, and Ticket evidence.
 * @param app - The controller's HTTP server.
 * @param options - Storage, authentication, and controller state used by the routes.
 */
export function registerTicketRoutes(
  app: FastifyInstance,
  options: TicketRouteOptions,
): void {
  const { storage, identify, eventReader } = options;
  const commands: TicketService = new TicketService({
    storage,
    enabledExecutionMode: options.enabledExecutionMode,
    ...(options.ticketEvents === undefined
      ? {}
      : { events: options.ticketEvents }),
  });
  const queries: TicketQueries = new TicketQueries(storage);
  const ticketCommands: TicketCommandService = new TicketCommandService(
    new SQLiteTicketCommandJournal(storage),
    queries,
  );
  const leases: LeaseService = createLeaseService(storage);

  /**
   * Selects a Ticket representation from the request's contract preference.
   * @param request - The current HTTP request.
   * @returns Whether the consumer contract applies to the request.
   */
  function consumerContract(request: FastifyRequest): boolean {
    const contract = request.headers[consumerTicketContractHeader];
    if (contract === undefined) return options.consumerTicketsByDefault;
    if (contract === consumerTicketContractValue) return true;
    if (contract === "legacy") return false;
    throw new RangeError("Invalid Ticket contract");
  }

  /**
   * Checks whether automatic lease processing owns this Ticket's lifecycle.
   * @param owner - The authenticated consumer that owns the Ticket.
   * @param ticketId - The original Ticket identifier.
   * @returns Whether automatic lifecycle processing is enabled for the Ticket.
   */
  function usesInternalLifecycle(
    owner: string,
    ticketId: string,
  ): Promise<boolean> {
    return isAutomaticConsumerTicket(storage, owner, ticketId);
  }

  registerReadyInventoryRoute(
    app,
    identify,
    new TicketReadyInventoryReader(storage),
  );
  registerCleanupProofRoute(
    app,
    identify,
    new TicketCleanupProofReader(storage),
  );
  app.get("/v1/tickets", async (request, reply) => {
    const actor = await identify(request);
    if (actor.scopes.includes("tickets:read")) {
      const query = parseInput(
        TicketListQuerySchema,
        normalizeLimitQuery(request.query),
      );
      reply.header("Vary", consumerTicketContractHeader);
      return consumerContract(request)
        ? queries.listConsumer(actor.consumerId, query)
        : queries.list(actor.consumerId, query);
    }
    return reply.code(403).send(apiError(request.id, "forbidden", false));
  });
  app.post("/v1/tickets", async (request, reply) => {
    if ((options.recoveryState?.() ?? "ready") !== "ready")
      return reply
        .code(503)
        .send(apiError(request.id, "recovery_in_progress", true));
    const actor = await identify(request, true);
    if (actor.role === "viewer" || !actor.scopes.includes("tickets:write"))
      return reply.code(403).send(apiError(request.id, "forbidden", false));
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !key || key.length > 200)
      return reply
        .code(422)
        .send(apiError(request.id, "invalid_idempotency_key", false));
    const body = parseInput(AcquireRequestSchema, request.body);
    const automaticLease = consumerContract(request);
    const result = await commands.acquire(actor.consumerId, key, body, {
      automaticLease,
      replayOnly: options.consumerTicketsByDefault && !automaticLease,
    });
    const ticket = await queries.get(actor.consumerId, result.ticketId);
    if (!ticket) throw new Error("Accepted ticket is unavailable");
    return reply
      .code(202)
      .header("location", `/v1/tickets/${ticket.id}`)
      .header("Vary", consumerTicketContractHeader)
      .send(
        automaticLease
          ? ConsumerAcquireReceiptSchema.parse({
              ticket: consumerTicket(ticket),
              idempotencyKey: key,
            })
          : AcquireReceiptSchema.parse({ ticket, idempotencyKey: key }),
      );
  });
  app.get<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId",
    async (request, reply) => {
      const actor = await identify(request);
      if (!actor.scopes.includes("tickets:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const ticket = await queries.get(
        actor.consumerId,
        request.params.ticketId,
      );
      if (!ticket)
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const view = consumerContract(request) ? consumerTicket(ticket) : ticket;
      const etag = `"${createHash("sha256").update(JSON.stringify(view)).digest("hex")}"`;
      reply.header("ETag", etag).header("Vary", consumerTicketContractHeader);
      if (request.headers["if-none-match"] === etag)
        return reply.code(304).send();
      return view;
    },
  );
  app.patch<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (actor.role === "viewer" || !actor.scopes.includes("tickets:write"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const ticketId = uuidParam(request.params, "ticketId");
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        return reply
          .code(422)
          .send(apiError(request.id, "invalid_idempotency_key", false));
      const body = parseInput(ConsumerTicketEndRequestSchema, request.body);
      const ticket = await commands.requestConsumerEnd({
        consumerId: actor.consumerId,
        ticketId,
        key,
        body,
      });
      return reply
        .code(ticket.phase === "released" ? 200 : 202)
        .header("location", `/v1/tickets/${ticketId}`)
        .send(consumerTicket(ticket));
    },
  );
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/release",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (
        await usesInternalLifecycle(actor.consumerId, request.params.ticketId)
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const body = parseInput(ReleaseRequestSchema, request.body);
      const ticket = await ticketCommands.idempotent(
        {
          consumerId: actor.consumerId,
          ticketId: request.params.ticketId,
          scope: "tickets.release",
          key,
          body,
        },
        async (current, completion) => {
          if (!current.lease || current.lease.generation !== body.generation)
            throw new ApplicationError("generation_conflict");
          await commands.cancel(
            request.params.ticketId,
            actor.consumerId,
            "consumer_release",
            { expectedGeneration: body.generation, completion },
          );
        },
      );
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
        await usesInternalLifecycle(actor.consumerId, request.params.ticketId)
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const body = parseInput(CancelRequestSchema, request.body ?? {});
      const ticket = await ticketCommands.idempotent(
        {
          consumerId: actor.consumerId,
          ticketId: request.params.ticketId,
          scope: "tickets.cancel",
          key,
          body,
        },
        async (_current, completion) => {
          await commands.cancel(
            request.params.ticketId,
            actor.consumerId,
            "consumer_cancel",
            { completion },
          );
        },
      );
      return reply.code(ticket.phase === "released" ? 200 : 202).send(ticket);
    },
  );
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/revoke",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (
        (actor.role !== "operator" && actor.role !== "admin") ||
        !actor.scopes.includes("tickets:revoke")
      )
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const body = parseInput(RevokeRequestSchema, request.body);
      await commands.authorizeRevoke(
        request.params.ticketId,
        actor.consumerId,
        actor.role === "admin",
      );
      const ticket = await ticketCommands.idempotent(
        {
          consumerId: actor.consumerId,
          anyOwner: true,
          ticketId: request.params.ticketId,
          scope: "tickets.revoke",
          key,
          body,
        },
        async (current, completion) => {
          await commands.revoke(current.id, {
            operatorId: actor.consumerId,
            admin: actor.role === "admin",
            termination: {
              expectedTicketVersion: body.expectedTicketVersion,
              expectedGeneration: body.generation,
              audit: {
                actorId: actor.principalId,
                requestId: request.id,
                reason: body.reason,
              },
              completion,
            },
          });
        },
      );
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
        await usesInternalLifecycle(actor.consumerId, request.params.ticketId)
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
      if (result.outcome === "pending")
        return reply.code(202).header("location", result.location).send(result);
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
        await usesInternalLifecycle(actor.consumerId, request.params.ticketId)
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
  app.get<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/events",
    async (request, reply) => {
      const actor = await identify(request);
      if (!actor.scopes.includes("events:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (!(await queries.get(actor.consumerId, request.params.ticketId)))
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const query = parseInput(
        EventQuerySchema,
        normalizeLimitQuery(request.query),
      );
      const rows = await eventReader.events(
        actor.consumerId,
        BigInt(query.after ?? "0"),
        request.params.ticketId,
        (query.limit ?? 50) + 1,
      );
      const limit = query.limit ?? 50;
      const items = rows.slice(0, limit).map((row) => ({
        id: String(row.id),
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        aggregateVersion: Number(row.aggregate_version),
        eventType: row.event_type,
        occurredAt: new Date(Number(row.occurred_at_ms)).toISOString(),
        payload: safeJson(row.payload_json),
      }));
      return ResourceEventPageSchema.parse({
        items,
        nextCursor:
          rows.length > limit && items.length
            ? String(rows[limit - 1]!.id)
            : null,
      });
    },
  );
}
