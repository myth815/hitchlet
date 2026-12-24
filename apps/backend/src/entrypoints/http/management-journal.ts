import type { FastifyInstance } from "fastify";
import { parseInput, uuidParam } from "./requests.js";
import { AuthFailure } from "./http-authenticator.js";
import {
  managementRequestContract,
  CacheArtifactSchema,
  MaintenanceHoldInputSchema,
} from "@hitchlet/contracts/admin";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { MaintenanceHoldService } from "@hitchlet/maintenance";
import type { ManagementService } from "../../workflows/manage-platform/management.js";
import type { AdminCommandJournal } from "../../bootstrap/admin-command-journal.js";
/** Binds each recoverable management action to its authorized receipt for this request. */
export function registerManagementJournal(
  app: FastifyInstance,
  identify: IdentifyRequest,
  requireAdmin: IdentifyRequest,
  maintenanceHolds: MaintenanceHoldService,
  managementAuthorization: ManagementService,
  managementJournal: AdminCommandJournal,
) {
  const journalRequests = new Map<
    string,
    { consumerId: string; key: string; path: string }
  >();
  // Contracts own the recoverable-write allowlist; server keeps only current authorization dispatch.
  const journalOperatorRoutes = new Set([
    "POST /v1/nodes/:nodeId/image-cache/prewarm",
    "POST /v1/nodes/:nodeId/image-cache/gc",
    "POST /v1/admin/operations/:operationId/retry",
    "PUT /v1/nodes/:id/admission",
    "PUT /v1/machines/:id/admission",
  ]);
  const collaboratorHoldRoutes = new Set([
    "PUT /v1/machines/:machineId/maintenance-holds/:holdId",
    "POST /v1/machines/:machineId/maintenance-holds/:holdId/release",
  ]);
  app.addHook("preHandler", async (request, reply) => {
    const template = `${request.method} ${request.routeOptions.url}`;
    const path = request.url.split("?")[0]!;
    if (
      !managementRequestContract(request.method, path) ||
      template === "POST /v1/tickets/:ticketId/revoke"
    )
      return; // Ticket revoke has its own atomic idempotency boundary.
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string") return; // Existing HTTP clients may omit it; SDK management writes always provide it.
    const actor =
      journalOperatorRoutes.has(template) ||
      collaboratorHoldRoutes.has(template)
        ? await identify(request, true)
        : await requireAdmin(request, true);
    if (collaboratorHoldRoutes.has(template)) {
      if (
        !["admin", "operator", "consumer"].includes(actor.role) ||
        !actor.scopes.includes("tickets:write")
      )
        throw new AuthFailure("forbidden");
      const machineId = uuidParam(request.params, "machineId"),
        holdId = uuidParam(request.params, "holdId"),
        holdActor = { consumerId: actor.consumerId, scopes: actor.scopes };
      if (request.method === "PUT")
        await maintenanceHolds.authorizeAcquire({
          machineId,
          holdId,
          body: parseInput(MaintenanceHoldInputSchema, request.body),
          actor: holdActor,
        });
      else
        await maintenanceHolds.authorizeRelease({
          machineId,
          holdId,
          actor: holdActor,
        });
    }
    if (journalOperatorRoutes.has(template)) {
      if (
        !["admin", "operator"].includes(actor.role) ||
        !actor.scopes.includes("tickets:revoke")
      )
        throw new AuthFailure("forbidden");
      if (template.includes(":operationId")) {
        await managementAuthorization.operationById(
          actor,
          uuidParam(request.params, "operationId"),
        );
      } else if (template.includes("/image-cache/"))
        await managementAuthorization.authorizeCache(
          actor,
          uuidParam(request.params, "nodeId"),
          parseInput(CacheArtifactSchema, request.body).artifactId,
        );
      else
        await managementAuthorization.authorizeAdmission(
          actor,
          template.includes("/nodes/") ? "nodes" : "machines",
          uuidParam(request.params, "id"),
        );
    }
    const commandPath = `${request.method} ${request.url.split("?")[0]!}`;
    const prepared = await managementJournal.prepare(
      actor.consumerId,
      key,
      commandPath,
      { body: request.body, ifMatch: request.headers["if-match"] ?? null },
    );
    if (!prepared.fresh)
      return reply
        .code(prepared.status)
        .header("Cache-Control", "no-store")
        .send(prepared.body);
    journalRequests.set(request.id, {
      consumerId: actor.consumerId,
      key,
      path: commandPath,
    });
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const command = journalRequests.get(request.id);
    if (!command) return payload;
    journalRequests.delete(request.id);
    if (typeof payload === "string")
      await managementJournal.complete(
        command.consumerId,
        command.key,
        command.path,
        reply.statusCode,
        JSON.parse(payload) as unknown,
      );
    return payload;
  });
  return (requestId: string) => journalRequests.get(requestId);
}
