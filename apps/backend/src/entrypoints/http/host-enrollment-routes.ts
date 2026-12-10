import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  HostEnrollmentAttachmentSchema,
  HostEnrollmentResultSchema,
  HostRetirementRequestSchema,
  HostRetirementSchema,
  HostRetirementsSchema,
} from "@hitchlet/contracts/admin";
import { HostEnrollment, HostEnrollmentError } from "@hitchlet/inventory";
import { renderEnrollmentScript } from "@hitchlet/provider-ssh";
import { apiError, parseInput } from "./requests.js";
import type { HostRetirementService } from "../../workflows/manage-platform/host-retirement.js";

interface EnrollmentSetup {
  readonly service: HostEnrollment;
  readonly sshSource: string;
}

interface Options {
  readonly enrollment: EnrollmentSetup | undefined;
  readonly deviceEnabled: boolean;
  readonly controllerOrigin: () => Promise<string | undefined>;
  readonly retirement: HostRetirementService | undefined;
  readonly installationId: () => Promise<string>;
  readonly requireAdmin: (
    request: FastifyRequest,
    write?: boolean,
  ) => Promise<{ consumerId: string }>;
}

const routeId = z.object({ id: z.uuid() });
const scriptParams = z.object({
  script: z.enum([
    "RegisterMachine.sh",
    "RegisterMachine.cmd",
    "CleanMachine.sh",
    "CleanMachine.cmd",
  ]),
});
const cleanupQuery = z.object({ machineId: z.uuid().optional() });

async function enrollmentReply<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  action: () => Promise<T>,
) {
  reply.header("Cache-Control", "no-store");
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof HostEnrollmentError)) throw error;
    const status = error.code === "not_found" ? 404 : 409;
    return reply
      .code(status)
      .send(
        apiError(request.id, status === 404 ? "not_found" : "conflict", false),
      );
  }
}

/** Registers enrollment, including the administrator response for an unconfigured installation. */
export function registerHostEnrollmentRoutes(
  app: FastifyInstance,
  options: Options,
): void {
  const {
    enrollment,
    deviceEnabled,
    controllerOrigin,
    requireAdmin,
    retirement,
    installationId,
  } = options;
  const cleanupAvailable = Boolean(retirement || enrollment);
  if (retirement) {
    app.get("/v1/host-retirements", async (request, reply) => {
      await requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return HostRetirementsSchema.parse(await retirement.store.list());
    });
    app.post("/v1/machines/:id/retire", async (request, reply) => {
      const { consumerId } = await requireAdmin(request, true);
      const { id } = parseInput(routeId, request.params);
      const { mode } = parseInput(HostRetirementRequestSchema, request.body);
      return enrollmentReply(request, reply, async () =>
        HostRetirementSchema.parse(
          await retirement.request(id, mode, consumerId, request.id),
        ),
      );
    });
  }
  app.get("/v1/host-enrollments/setup", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    const origin = await controllerOrigin();
    if (!origin || (!deviceEnabled && !enrollment))
      return reply
        .code(503)
        .send(apiError(request.id, "host_enrollment_not_configured", false));
    return {
      ...(deviceEnabled
        ? { deviceOrigin: origin }
        : {
            scripts: {
              sh: origin + "/join/RegisterMachine.sh",
              cmd: origin + "/join/RegisterMachine.cmd",
            },
          }),
      ...(cleanupAvailable
        ? {
            cleanup: {
              sh: origin + "/join/CleanMachine.sh",
              cmd: origin + "/join/CleanMachine.cmd",
            },
          }
        : {}),
    };
  });
  if (!cleanupAvailable) return;
  app.get("/join/:script", async (request, reply) => {
    const { script } = parseInput(scriptParams, request.params);
    const clean = script.startsWith("Clean");
    if (!(clean || enrollment))
      return reply.code(404).send(apiError(request.id, "not_found", false));
    const { machineId } = parseInput(cleanupQuery, request.query);
    if (clean && machineId) await requireAdmin(request);
    const target =
      clean && machineId && retirement
        ? await retirement.store.cleanupTarget(machineId)
        : undefined;
    if (machineId && !target)
      return reply.code(404).send(apiError(request.id, "not_found", false));
    const origin = await controllerOrigin();
    if (!origin)
      return reply
        .code(503)
        .send(apiError(request.id, "host_enrollment_not_configured", false));
    reply.header("Cache-Control", "no-store").type("text/plain; charset=utf-8");
    return renderEnrollmentScript(script.endsWith(".sh") ? "sh" : "cmd", {
      origin,
      sshSource: enrollment?.sshSource ?? "",
      controllerId: await installationId(),
      clean,
      ...(target ? { target } : {}),
    });
  });
  app.post(
    "/v1/host-enrollments/retired-grants",
    { bodyLimit: 1024 },
    async (request, reply) => {
      const identity = parseInput(
        z.string().trim().pipe(z.uuid()),
        request.body,
      );
      const history = (await retirement?.store.cleanupHistory(identity)) ?? [];
      reply
        .header("Cache-Control", "no-store")
        .type("text/plain; charset=utf-8");
      return history
        .flatMap((target) =>
          target.publicKeys.map((key) =>
            [
              target.account?.username ?? "",
              target.account?.platform ?? "",
              target.account?.principal ?? "",
              target.account?.marker ?? "",
              key,
            ].join("|"),
          ),
        )
        .join("\n");
    },
  );
  if (!enrollment) return;
  const { service } = enrollment;
  app.get("/v1/machines/:id/ssh-inventory", async (request, reply) => {
    await requireAdmin(request);
    return enrollmentReply(request, reply, () =>
      service.readInventory(parseInput(routeId, request.params).id),
    );
  });
  app.post("/v1/machines/:id/ssh-inventory/refresh", async (request, reply) => {
    await requireAdmin(request, true);
    return enrollmentReply(request, reply, () =>
      service.refreshInventory(parseInput(routeId, request.params).id),
    );
  });
  app.post(
    "/v1/host-enrollments/bootstrap",
    { bodyLimit: 1024 },
    async (request, reply) => {
      return enrollmentReply(request, reply, async () => {
        const identity = parseInput(
          z.string().trim().pipe(z.uuid()),
          request.body,
        );
        const publicKey = await service.claim(identity);
        return reply.type("text/plain; charset=utf-8").send(publicKey);
      });
    },
  );
  app.post(
    "/v1/host-enrollments/ready",
    { bodyLimit: 2048 },
    async (request, reply) => {
      return enrollmentReply(request, reply, async () => {
        const [
          identity,
          host,
          port,
          hostKey,
          name,
          username,
          platform,
          principal,
          marker,
        ] = parseInput(z.string(), request.body).trimEnd().split(/\r?\n/);
        const { machineId, error } = await service.ready(
          parseInput(HostEnrollmentAttachmentSchema, {
            identity,
            host,
            port: Number(port),
            hostKey,
            name: name?.trim() || undefined,
            ...(username
              ? { account: { username, platform, principal, marker } }
              : {}),
          }),
        );
        return HostEnrollmentResultSchema.parse({ machineId, error });
      });
    },
  );
}
