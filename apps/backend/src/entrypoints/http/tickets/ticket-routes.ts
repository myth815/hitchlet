import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AcquireReceiptSchema,
  AcquireRequestSchema,
  AcquireDecisionSchema,
  AcquireReceiptQuerySchema,
  ConsumerAcquireReceiptSchema,
  ConsumerTicketEndRequestSchema,
  EventQuerySchema,
  RevokeRequestSchema,
  TicketListQuerySchema,
  TicketDelegationEntrySchema,
  TicketDelegationReceiptSchema,
  TicketDelegationRequestSchema,
  consumerTicketContractHeader,
  consumerTicketContractValue,
} from "@hitchlet/contracts";
import type { TicketDelegations } from "@hitchlet/tickets";
import type { Principal } from "../http-authenticator.js";
import {
  apiError,
  normalizeLimitQuery,
  parseInput,
  uuidParam,
} from "../requests.js";
import type { TicketApplication } from "@hitchlet/contracts/ticket-admission";
import type {
  TicketCleanupProofPort,
  TicketReadOperations,
  TicketReadyInventoryPort,
} from "@hitchlet/contracts/ticket-operations";
import type {
  TicketOperatorEnd,
  TicketOwnerEnd,
} from "@hitchlet/contracts/ticket-lifecycle";
import type { ResourceEventHistoryPort } from "@hitchlet/contracts/resource-events";
import { registerCleanupProofRoute } from "./cleanup-proof-route.js";
import { registerReadyInventoryRoute } from "./ready-inventory-route.js";

const existingTicketRoutes: ReadonlySet<string> = new Set([
  "GET /v1/tickets",
  "POST /v1/tickets",
  "GET /v1/ticket-acquisitions/receipt",
  "POST /v1/ticket-acquisitions/withdraw",
  "GET /v1/tickets/:ticketId",
  "PATCH /v1/tickets/:ticketId",
  "GET /v1/tickets/:ticketId/ready-inventory",
  "GET /v1/tickets/:ticketId/cleanup-proof",
  "GET /v1/tickets/:ticketId/events",
  "POST /v1/tickets/:ticketId/delegations",
  "GET /v1/tickets/:ticketId/delegations",
  "DELETE /v1/tickets/:ticketId/delegations/:childTicketId",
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
  /** Application submission and preview. */
  readonly applications: TicketApplication;
  /** Explicit issuance and recall of direct child Tickets. */
  readonly delegations: Pick<TicketDelegations, "grant" | "list" | "recall">;
  /** Owner and operator termination commands. */
  readonly endings: TicketOwnerEnd & TicketOperatorEnd;
  /** Owner-scoped Ticket projections. */
  readonly queries: TicketReadOperations;
  /** Isolated protocol fixture for lifecycle regressions. */
  readonly fixturePresentation?: true;
  /** Committed handoff and cleanup evidence. */
  readonly readyInventory: TicketReadyInventoryPort;
  readonly cleanupProof: TicketCleanupProofPort;
  /** Application authentication and disabled-consumer policy. */
  readonly identify: (
    request: FastifyRequest,
    write?: boolean,
  ) => Promise<Principal>;
  /** Durable Ticket events. */
  readonly eventReader: Pick<ResourceEventHistoryPort, "page">;
  /** Current readiness of the controller's recovery process. */
  readonly recoveryState?: () => "ready" | "recovering" | "unavailable";
}

/**
 * Registers consumer Tickets, administrator revocation, and Ticket evidence.
 * @param app - The controller's HTTP server.
 * @param options - Assembled Ticket and Lease operations, authentication, and Controller state.
 */
export function registerTicketRoutes(
  app: FastifyInstance,
  options: TicketRouteOptions,
): void {
  const {
    applications,
    delegations,
    endings,
    queries,
    fixturePresentation,
    identify,
    eventReader,
  } = options;

  /**
   * Selects a Ticket representation from the request's contract preference.
   * @param request - The current HTTP request.
   * @returns Whether the consumer contract applies to the request.
   */
  function consumerContract(request: FastifyRequest): boolean {
    const contract = request.headers[consumerTicketContractHeader];
    if (contract === undefined) return fixturePresentation === undefined;
    if (contract === consumerTicketContractValue) return true;
    if (contract === "legacy" && fixturePresentation) return false;
    throw new RangeError("Invalid Ticket contract");
  }

  registerReadyInventoryRoute(app, identify, options.readyInventory);
  registerCleanupProofRoute(app, identify, options.cleanupProof);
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
    const result = await applications.acquire(actor.consumerId, key, body, {
      automaticLease,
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
              ticket: queries.forConsumer(ticket),
              idempotencyKey: key,
            })
          : AcquireReceiptSchema.parse({ ticket, idempotencyKey: key }),
      );
  });
  app.get("/v1/ticket-acquisitions/receipt", async (request, reply) => {
    const actor = await identify(request);
    if (!actor.scopes.includes("tickets:read"))
      return reply.code(403).send(apiError(request.id, "forbidden", false));
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !key || key.length > 200)
      return reply
        .code(422)
        .send(apiError(request.id, "invalid_idempotency_key", false));
    const query = parseInput(AcquireReceiptQuerySchema, request.query);
    const decision = await applications.lookupAcquire(
      actor.consumerId,
      key,
      query.requestHash,
    );
    return reply
      .header("Cache-Control", "no-store")
      .send(AcquireDecisionSchema.parse(decision));
  });
  app.post("/v1/ticket-acquisitions/withdraw", async (request, reply) => {
    const actor = await identify(request, true);
    if (actor.role === "viewer" || !actor.scopes.includes("tickets:write"))
      return reply.code(403).send(apiError(request.id, "forbidden", false));
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !key || key.length > 200)
      return reply
        .code(422)
        .send(apiError(request.id, "invalid_idempotency_key", false));
    const body = parseInput(AcquireRequestSchema, request.body);
    const decision = await applications.withdrawAcquire(
      actor.consumerId,
      key,
      body,
    );
    return reply
      .header("Cache-Control", "no-store")
      .send(AcquireDecisionSchema.parse(decision));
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
      const view = consumerContract(request)
        ? queries.forConsumer(ticket)
        : ticket;
      const etag = `"${createHash("sha256").update(JSON.stringify(view)).digest("hex")}"`;
      reply.header("ETag", etag).header("Vary", consumerTicketContractHeader);
      if (request.headers["if-none-match"] === etag)
        return reply.code(304).send();
      return view;
    },
  );
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/delegations",
    async (request, reply) => {
      if ((options.recoveryState?.() ?? "ready") !== "ready")
        return reply
          .code(503)
          .send(apiError(request.id, "recovery_in_progress", true));
      const actor: Principal = await identify(request, true);
      if (actor.role === "viewer" || !actor.scopes.includes("tickets:write"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const parentTicketId: string = uuidParam(request.params, "ticketId");
      const key = TicketDelegationReceiptSchema.shape.idempotencyKey.safeParse(
        request.headers["idempotency-key"],
      );
      if (!key.success)
        return reply
          .code(422)
          .send(apiError(request.id, "invalid_idempotency_key", false));
      const body = parseInput(TicketDelegationRequestSchema, request.body);
      const receipt = await delegations.grant(
        actor.consumerId,
        parentTicketId,
        key.data,
        body,
        actor.consumerStatus === "disabled",
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(receipt.replayed ? 200 : 202)
        .send(
          TicketDelegationReceiptSchema.parse({
            ...receipt,
            idempotencyKey: key.data,
          }),
        );
    },
  );
  app.get<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/delegations",
    async (request, reply) => {
      const actor: Principal = await identify(request);
      if (!actor.scopes.includes("tickets:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const parentTicketId: string = uuidParam(request.params, "ticketId");
      const entries = await delegations.list(actor.consumerId, parentTicketId);
      return reply
        .header("Cache-Control", "no-store")
        .send(TicketDelegationEntrySchema.array().parse(entries));
    },
  );
  app.delete<{ Params: { ticketId: string; childTicketId: string } }>(
    "/v1/tickets/:ticketId/delegations/:childTicketId",
    async (request, reply) => {
      const actor: Principal = await identify(request, true);
      if (actor.role === "viewer" || !actor.scopes.includes("tickets:write"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const parentTicketId: string = uuidParam(request.params, "ticketId");
      const childTicketId: string = uuidParam(request.params, "childTicketId");
      const child = await delegations.recall(
        actor.consumerId,
        parentTicketId,
        childTicketId,
        request.id,
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(child.phase === "released" ? 200 : 202)
        .send(TicketDelegationEntrySchema.parse(child));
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
      const ticket = await endings.requestConsumerEnd({
        consumerId: actor.consumerId,
        ticketId,
        key,
        body,
      });
      return reply
        .code(ticket.phase === "released" ? 200 : 202)
        .header("location", `/v1/tickets/${ticketId}`)
        .send(queries.forConsumer(ticket));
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
      const ticket = await endings.requestRevoke({
        consumerId: actor.consumerId,
        ticketId: request.params.ticketId,
        key,
        body,
        admin: actor.role === "admin",
        actorId: actor.principalId,
        requestId: request.id,
      });
      return reply.code(ticket.phase === "released" ? 200 : 202).send(ticket);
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
      return eventReader.page(actor.consumerId, {
        ...query,
        ticketId: request.params.ticketId,
      });
    },
  );
}
