import type { FastifyInstance } from "fastify";
import { PageQuerySchema, ImageSummaryPageSchema } from "@hitchlet/contracts";
import {
  apiError,
  normalizeLimitQuery,
  parseInput,
  uuidParam,
} from "./requests.js";
import { AuthFailure } from "./http-authenticator.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  AdminImageVersionSummarySchema,
  AdminValidationHistoryItemSchema,
  AdminImageAliasViewSchema,
  AdminCacheOperationReceiptSchema,
  DraftVersionViewSchema,
} from "@hitchlet/contracts/admin";
import { z } from "zod";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { AdminService } from "../../workflows/manage-platform/inventory-admin.js";
import type { ManagementService } from "../../workflows/manage-platform/management.js";
import type { ImageQueries } from "@hitchlet/images";
/** Builds authorized image pages and administrative evidence views. */
export function registerImageQueries(
  app: FastifyInstance,
  identify: IdentifyRequest,
  requireAdmin: IdentifyRequest,
  admin: AdminService,
  managementAuthorization: ManagementService,
  imageQueries: ImageQueries,
) {
  app.get("/v1/images", async (request, reply) => {
    const actor = await identify(request);
    if (!actor.scopes.includes("images:read"))
      return reply.code(403).send(apiError(request.id, "forbidden", false));
    const query = parseInput(
      PageQuerySchema,
      normalizeLimitQuery(request.query),
    );
    const cursor = decodeCursor(query.cursor);
    if (query.cursor && !cursor) throw new RangeError("Invalid page cursor");
    const limit = query.limit ?? 50;
    const rows = await imageQueries.images(
      actor.consumerId,
      cursor?.id ?? null,
      limit + 1,
    );
    const items = rows.slice(0, limit);
    const nextCursor =
      rows.length > limit && items.length
        ? encodeCursor(String(items.at(-1)!.id))
        : null;
    return ImageSummaryPageSchema.parse({ items, nextCursor });
  });
  app.get<{ Params: { versionId: string } }>(
    "/v1/admin/image-versions/:versionId",
    async (request) => {
      await requireAdmin(request);
      const draft = await admin.getDraftVersion(request.params.versionId);
      if (!draft) throw new ApplicationError("not_found");
      return DraftVersionViewSchema.parse(draft);
    },
  );
  app.get("/v1/admin/image-versions", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    return z
      .array(AdminImageVersionSummarySchema)
      .parse(await admin.listImageVersions());
  });
  app.get<{ Params: { versionId: string } }>(
    "/v1/admin/image-versions/:versionId/validations",
    async (request, reply) => {
      await requireAdmin(request);
      const items = await admin.listValidationHistory(request.params.versionId);
      if (!items) throw new ApplicationError("not_found");
      reply.header("Cache-Control", "no-store");
      return z.array(AdminValidationHistoryItemSchema).parse(items);
    },
  );
  app.get<{ Params: { imageId: string } }>(
    "/v1/admin/images/:imageId/aliases",
    async (request, reply) => {
      await requireAdmin(request);
      const items = await admin.listImageAliases(request.params.imageId);
      if (!items) throw new ApplicationError("not_found");
      reply.header("Cache-Control", "no-store");
      return z.array(AdminImageAliasViewSchema).parse(items);
    },
  );
  app.get<{ Params: { nodeId: string; operationId: string } }>(
    "/v1/nodes/:nodeId/image-cache/operations/:operationId",
    async (request, reply) => {
      const actor = await identify(request);
      if (
        !["admin", "operator", "viewer"].includes(actor.role) ||
        !actor.scopes.includes("tickets:read") ||
        !actor.scopes.includes("images:read")
      )
        throw new AuthFailure("forbidden");
      await managementAuthorization.authorizeAdmission(
        actor,
        "nodes",
        uuidParam(request.params, "nodeId"),
      );
      const receipt = await admin.cacheOperationReceipt(
        uuidParam(request.params, "nodeId"),
        uuidParam(request.params, "operationId"),
      );
      if (!receipt) throw new ApplicationError("not_found");
      await managementAuthorization.authorizeCache(
        actor,
        uuidParam(request.params, "nodeId"),
        receipt.artifactId,
      );
      reply.header("Cache-Control", "no-store");
      return AdminCacheOperationReceiptSchema.parse(receipt);
    },
  );
  app.get<{ Params: { versionId: string } }>(
    "/v1/image-versions/:versionId",
    async (request, reply) => {
      const actor = await identify(request);
      if (!actor.scopes.includes("images:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const result = await imageQueries.imageVersion(
        actor.consumerId,
        request.params.versionId,
      );
      if (!result)
        return reply.code(404).send(apiError(request.id, "not_found", false));
      return result;
    },
  );
}
function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id })).toString("base64url");
}
function decodeCursor(value?: string): { id: string } | null {
  if (!value) return null;
  try {
    const item: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
    if (
      typeof item === "object" &&
      item !== null &&
      "id" in item &&
      typeof item.id === "string"
    )
      return { id: item.id };
  } catch {
    /* malformed opaque cursors are rejected by the caller */
  }
  return null;
}
