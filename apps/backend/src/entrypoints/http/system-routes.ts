import {
  DiagnosticsSchema,
  CredentialListSchema,
  CredentialQuerySchema,
  SystemHealthSchema,
  AdmissionPauseSchema,
  BackupViewSchema,
  BackupListSchema,
  BackupCreateSchema,
  CredentialRotationSchema,
  CredentialReceiptSchema,
  RecoveryApprovalSchema,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance } from "fastify";
import { parseInput } from "./requests.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { MaintenanceService } from "../../workflows/maintain-controller/maintenance.js";

/** Credential operations used by the administrator-facing system routes. */
export interface CredentialActions {
  credentials(
    consumerId?: string,
  ): Promise<ReturnType<typeof CredentialListSchema.parse>>;
  rotateCredential(
    consumerId: string,
    credentialId: string,
    actor: string,
    requestId: string,
  ): Promise<ReturnType<typeof CredentialReceiptSchema.parse>>;
}

/** Exposes operational maintenance and credential commands to administrators. */
export function registerSystemRoutes(
  app: FastifyInstance,
  requireAdmin: IdentifyRequest,
  management: {
    maintenance: Pick<
      MaintenanceService,
      "diagnostics" | "health" | "backups" | "backup" | "pause" | "resume"
    >;
    identities: CredentialActions;
    approveRecovery(
      actor: string,
      requestId: string,
      reason: string,
    ): Promise<unknown>;
  },
) {
  const { maintenance, identities } = management;
  app.get("/v1/system/diagnostics", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    return DiagnosticsSchema.parse(await maintenance.diagnostics());
  });
  app.get("/v1/system/health", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    return SystemHealthSchema.parse(await maintenance.health());
  });
  app.get("/v1/system/backups", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    return BackupListSchema.parse(await maintenance.backups());
  });
  app.post("/v1/system/backups", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    parseInput(BackupCreateSchema, request.body);
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !key || key.length > 200)
      throw new RangeError("Idempotency-Key required");
    reply.header("Cache-Control", "no-store");
    return BackupViewSchema.parse(
      await maintenance.backup(key, actor.consumerId, request.id),
    );
  });
  app.post("/v1/system/admission/pause", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    reply.header("Cache-Control", "no-store");
    return SystemHealthSchema.parse(
      await maintenance.pause(
        parseInput(AdmissionPauseSchema, request.body).reason,
        actor.consumerId,
        request.id,
      ),
    );
  });
  app.post("/v1/system/admission/resume", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    reply.header("Cache-Control", "no-store");
    return SystemHealthSchema.parse(
      await maintenance.resume(
        parseInput(AdmissionPauseSchema, request.body).reason,
        actor.consumerId,
        request.id,
      ),
    );
  });
  app.post("/v1/system/recovery/approve", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(RecoveryApprovalSchema, request.body);
    await management.approveRecovery(actor.consumerId, request.id, body.reason);
    reply.header("Cache-Control", "no-store");
    return SystemHealthSchema.parse(await maintenance.health());
  });
  app.get("/v1/system/credentials", async (request, reply) => {
    await requireAdmin(request);
    const query = parseInput(CredentialQuerySchema, request.query);
    reply.header("Cache-Control", "no-store");
    return CredentialListSchema.parse(
      await identities.credentials(query.consumerId),
    );
  });
  app.post("/v1/system/credentials/rotate", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(CredentialRotationSchema, request.body);
    reply.header("Cache-Control", "no-store");
    return CredentialReceiptSchema.parse(
      await identities.rotateCredential(
        body.consumerId,
        body.credentialId,
        actor.consumerId,
        request.id,
      ),
    );
  });
}
