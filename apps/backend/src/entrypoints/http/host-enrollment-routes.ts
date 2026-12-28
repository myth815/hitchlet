import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  HostRetirementRequestSchema,
  HostRetirementSchema,
  HostRetirementsSchema,
} from "@hitchlet/contracts/admin";
import { HostEnrollmentError } from "@hitchlet/inventory";
import { renderHostCleanupScript } from "@hitchlet/provider-ssh";
import { apiError, parseInput } from "./requests.js";
import type { HostRetirementService } from "../../workflows/manage-platform/host-retirement.js";

interface Options {
  readonly deviceEnabled: boolean;
  readonly insecureWs: boolean;
  readonly controllerOrigin: () => Promise<string | undefined>;
  readonly retirement: HostRetirementService | undefined;
  readonly installationId: () => Promise<string>;
  readonly requireAdmin: (
    request: FastifyRequest,
    write?: boolean,
  ) => Promise<{ consumerId: string }>;
}

const routeId = z.object({ id: z.uuid() });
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
    deviceEnabled,
    controllerOrigin,
    requireAdmin,
    retirement,
    installationId,
  } = options;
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
    if (!origin || !deviceEnabled)
      return reply
        .code(503)
        .send(apiError(request.id, "host_enrollment_not_configured", false));
    return {
      deviceOrigin: origin,
      ...(options.insecureWs ? { insecureWs: true } : {}),
      ...(retirement
        ? {
            cleanup: {
              sh: origin + "/join/CleanMachine.sh",
              cmd: origin + "/join/CleanMachine.cmd",
            },
          }
        : {}),
    };
  });
  if (!retirement) return;
  app.get("/join/:script", async (request, reply) => {
    const { script } = parseInput(
      z.object({ script: z.string() }),
      request.params,
    );
    if (script !== "CleanMachine.sh" && script !== "CleanMachine.cmd")
      return reply.code(404).send(apiError(request.id, "not_found", false));
    const { machineId } = parseInput(cleanupQuery, request.query);
    if (machineId) await requireAdmin(request);
    const target = machineId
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
    return renderHostCleanupScript(script.endsWith(".sh") ? "sh" : "cmd", {
      origin,
      controllerId: await installationId(),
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
      const history = await retirement.store.cleanupHistory(identity);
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
}
