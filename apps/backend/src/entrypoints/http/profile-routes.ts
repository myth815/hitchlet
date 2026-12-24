import type { FastifyInstance } from "fastify";
import { ifMatchVersion, parseInput, uuidParam } from "./requests.js";
import {
  ProfileRevisionViewSchema,
  ProfileGrantRevokeRequestSchema,
  RevocationImpactSchema,
  ProfileGrantRevocationSchema,
  NetworkProfileInputSchema,
  NetworkProfileRevisionSchema,
  StorageProfileInputSchema,
  StorageProfileRevisionSchema,
  AdminProfileViewSchema,
  ProfileWriteReceiptSchema,
} from "@hitchlet/contracts/admin";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { AdminService } from "../../workflows/manage-platform/inventory-admin.js";

/** Registers network and storage revisions and the authorized revocation receipt. */
export function registerProfileRoutes(
  app: FastifyInstance,
  requireAdmin: IdentifyRequest,
  admin: AdminService,
  journalFor: (
    id: string,
  ) => { consumerId: string; key: string; path: string } | undefined,
) {
  app.post("/v1/network-profiles", async (request, reply) => {
    await requireAdmin(request, true);
    const body = parseInput(NetworkProfileInputSchema, request.body);
    return reply.code(201).send(
      ProfileWriteReceiptSchema.parse(
        await admin.createProfile("network", {
          name: body.name,
          config: body.policy,
          authorizedConsumerIds: body.authorizedConsumerIds,
        }),
      ),
    );
  });
  app.post("/v1/storage-profiles", async (request, reply) => {
    await requireAdmin(request, true);
    const body = parseInput(StorageProfileInputSchema, request.body);
    return reply.code(201).send(
      ProfileWriteReceiptSchema.parse(
        await admin.createProfile("storage", {
          name: body.name,
          protocol: body.protocol,
          config: body.config,
          secretVersionRef: body.secretVersionRef,
          authorizedConsumerIds: body.authorizedConsumerIds,
        }),
      ),
    );
  });
  app.post<{ Params: { profileId: string } }>(
    "/v1/network-profiles/:profileId/revisions",
    async (request, reply) => {
      await requireAdmin(request, true);
      const expected = ifMatchVersion(request.headers["if-match"]);
      const body = parseInput(NetworkProfileRevisionSchema, request.body);
      return reply
        .code(201)
        .send(
          ProfileWriteReceiptSchema.parse(
            await admin.newProfileRevision(
              "network",
              request.params.profileId,
              expected,
              { config: body.policy },
            ),
          ),
        );
    },
  );
  app.post<{ Params: { profileId: string } }>(
    "/v1/storage-profiles/:profileId/revisions",
    async (request, reply) => {
      await requireAdmin(request, true);
      const expected = ifMatchVersion(request.headers["if-match"]);
      const body = parseInput(StorageProfileRevisionSchema, request.body);
      return reply
        .code(201)
        .send(
          ProfileWriteReceiptSchema.parse(
            await admin.newProfileRevision(
              "storage",
              request.params.profileId,
              expected,
              body,
            ),
          ),
        );
    },
  );
  app.get("/v1/network-profiles", async (request) => {
    await requireAdmin(request);
    return AdminProfileViewSchema.array().parse(
      await admin.listProfiles("network"),
    );
  });
  app.get("/v1/storage-profiles", async (request) => {
    await requireAdmin(request);
    return AdminProfileViewSchema.array().parse(
      await admin.listProfiles("storage"),
    );
  });
  for (const kind of ["network", "storage"] as const) {
    app.get(`/v1/${kind}-profiles/:profileId/revisions`, async (request) => {
      await requireAdmin(request);
      return ProfileRevisionViewSchema.array().parse(
        await admin.profileRevisions(
          kind,
          uuidParam(request.params, "profileId"),
        ),
      );
    });
  }
  app.post("/v1/admin/profile-grants/revoke/preview", async (request) => {
    await requireAdmin(request, true);
    return RevocationImpactSchema.parse(
      await admin.previewGrantRevocation(
        parseInput(ProfileGrantRevokeRequestSchema, request.body),
      ),
    );
  });
  app.post("/v1/admin/profile-grants/revoke", async (request) => {
    const actor = await requireAdmin(request, true);
    const journal = journalFor(request.id);
    if (!journal)
      throw new RangeError("Idempotency-Key is required for grant revocation");
    return ProfileGrantRevocationSchema.parse(
      await admin.revokeGrants(
        parseInput(ProfileGrantRevokeRequestSchema, request.body),
        actor.consumerId,
        request.id,
        journal,
      ),
    );
  });
}
