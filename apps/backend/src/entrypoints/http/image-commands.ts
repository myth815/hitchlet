import type { FastifyInstance, FastifyRequest } from "fastify";
import { parseInput, uuidParam } from "./requests.js";
import { AuthFailure } from "./http-authenticator.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  ImageAliasNameSchema,
  ImagePublishRequestSchema,
  ImagePublishReceiptSchema,
  ImageAliasRequestSchema,
  ImageAliasReceiptSchema,
  ImageDraftSchema,
  ImageVersionDraftSchema,
  DraftArtifactSchema,
  ImageValidationRequestSchema,
  CacheArtifactSchema,
  AdminValidationViewSchema,
  DraftCreationReceiptSchema,
  ArtifactReceiptSchema,
  ValidationScheduleReceiptSchema,
  CachePlanReceiptSchema,
} from "@hitchlet/contracts/admin";
import type { ImageValidationRequest } from "@hitchlet/contracts/internal";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { AdminService } from "../../workflows/manage-platform/inventory-admin.js";
import type { ManagementService } from "../../workflows/manage-platform/management.js";

/** Registers image drafts, validations, publication and cache actions. */
export function registerImageCommands(
  app: FastifyInstance,
  identify: IdentifyRequest,
  requireAdmin: IdentifyRequest,
  admin: AdminService,
  managementAuthorization: ManagementService,
) {
  app.post("/v1/images", async (request, reply) => {
    await requireAdmin(request, true);
    const body = parseInput(ImageDraftSchema, request.body);
    const { description, ...draft } = body;
    return reply.code(201).send(
      DraftCreationReceiptSchema.parse(
        await admin.createDraft({
          ...draft,
          ...(typeof description === "string" ? { description } : {}),
        }),
      ),
    );
  });
  app.post<{ Params: { imageId: string } }>(
    "/v1/images/:imageId/versions",
    async (request, reply) => {
      await requireAdmin(request, true);
      const body = parseInput(ImageVersionDraftSchema, request.body);
      return reply.code(201).send(
        DraftCreationReceiptSchema.parse(
          await admin.createVersion({
            imageId: request.params.imageId,
            ...body,
          }),
        ),
      );
    },
  );
  app.post<{ Params: { versionId: string } }>(
    "/v1/image-versions/:versionId/artifacts",
    async (request, reply) => {
      await requireAdmin(request, true);
      const body = parseInput(DraftArtifactSchema, request.body);
      return reply
        .code(201)
        .send(
          ArtifactReceiptSchema.parse(
            await admin.addDraftArtifact(request.params.versionId, body),
          ),
        );
    },
  );
  app.post<{ Params: { versionId: string } }>(
    "/v1/image-versions/:versionId/publish",
    async (request) => {
      await requireAdmin(request, true);
      const body = parseInput(ImagePublishRequestSchema, request.body);
      return ImagePublishReceiptSchema.parse(
        await admin.publishVersion(
          request.params.versionId,
          body.expectedEntityVersion,
        ),
      );
    },
  );
  app.put<{ Params: { imageId: string; alias: string } }>(
    "/v1/images/:imageId/aliases/:alias",
    async (request) => {
      await requireAdmin(request, true);
      const body = parseInput(ImageAliasRequestSchema, request.body);
      const alias = parseInput(ImageAliasNameSchema, request.params.alias);
      return ImageAliasReceiptSchema.parse(
        await admin.moveImageAlias(
          request.params.imageId,
          alias,
          body.versionId,
          body.expectedVersion,
        ),
      );
    },
  );
  app.post<{ Params: { validationId: string } }>(
    "/v1/image-validations/:validationId/cancel",
    async (request) => {
      await requireAdmin(request, true);
      if (!(await admin.getValidation(request.params.validationId)))
        throw new ApplicationError("not_found");
      await admin.cancelValidation(request.params.validationId);
      return AdminValidationViewSchema.parse(
        await admin.getValidation(request.params.validationId),
      );
    },
  );
  app.get<{ Params: { validationId: string } }>(
    "/v1/image-validations/:validationId",
    async (request) => {
      await requireAdmin(request);
      const row = await admin.getValidation(request.params.validationId);
      if (!row) throw new ApplicationError("not_found");
      return AdminValidationViewSchema.parse(row);
    },
  );
  app.post<{ Params: { versionId: string } }>(
    "/v1/image-versions/:versionId/validate",
    async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const body = parseInput(ImageValidationRequestSchema, request.body);
      return reply.code(202).send(
        ValidationScheduleReceiptSchema.parse(
          await admin.scheduleValidation({
            ...(body as ImageValidationRequest),
            versionId: request.params.versionId,
            requestedBy: actor.consumerId,
          }),
        ),
      );
    },
  );
  // Both commands require the same current node and image grants. The cache
  // authorization checks both; a separate admission read would repeat the node check.
  async function cacheTarget(request: FastifyRequest) {
    const actor = await identify(request, true);
    if (
      !["admin", "operator"].includes(actor.role) ||
      !actor.scopes.includes("tickets:revoke")
    )
      throw new AuthFailure("forbidden");
    const nodeId = uuidParam(request.params, "nodeId");
    const { artifactId } = parseInput(CacheArtifactSchema, request.body);
    await managementAuthorization.authorizeCache(actor, nodeId, artifactId);
    return { nodeId, artifactId };
  }

  app.post("/v1/nodes/:nodeId/image-cache/prewarm", async (request, reply) => {
    const plan = await admin.prewarmImageCache(await cacheTarget(request));
    if (plan.state === "conflict") throw new ApplicationError("conflict");
    return reply.code(202).send(CachePlanReceiptSchema.parse(plan));
  });
  app.post("/v1/nodes/:nodeId/image-cache/gc", async (request, reply) => {
    const plan = await admin.planCacheEviction(await cacheTarget(request));
    if (plan.state === "conflict") throw new ApplicationError("conflict");
    return reply.code(202).send(CachePlanReceiptSchema.parse(plan));
  });
}
