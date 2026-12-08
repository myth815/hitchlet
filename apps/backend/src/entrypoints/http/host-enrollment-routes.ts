import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  HostEnrollmentAttachmentSchema,
  HostEnrollmentSshSchema,
  HostEnrollmentStartSchema,
} from "@hitchlet/contracts/admin";
import { HostEnrollment, HostEnrollmentError } from "@hitchlet/inventory";
import { renderEnrollmentScript } from "@hitchlet/provider-ssh";
import { apiError, parseInput } from "./requests.js";

interface Options {
  readonly service: HostEnrollment;
  readonly origin: string;
  readonly sshSource: string;
  readonly requireAdmin: (
    request: FastifyRequest,
    write?: boolean,
  ) => Promise<{ consumerId: string }>;
}

const routeId = z.object({ id: z.uuid() });
const scriptParams = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  script: z.enum(["RegisterMachine.sh", "RegisterMachine.cmd"]),
});

function bearer(request: FastifyRequest): string {
  return (
    request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1] ??
    ""
  );
}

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
    const status =
      error.code === "not_found" ? 404 : error.code === "expired" ? 410 : 409;
    return reply
      .code(status)
      .send(
        apiError(request.id, status === 404 ? "not_found" : "conflict", false),
      );
  }
}

/** Installs administrator-only enrollment actions and invitation-scoped bootstrap routes. */
export function registerHostEnrollmentRoutes(
  app: FastifyInstance,
  options: Options,
): void {
  const { service, requireAdmin, origin, sshSource } = options;
  app.post("/v1/host-enrollments", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    return enrollmentReply(request, reply, () =>
      service.start(
        parseInput(HostEnrollmentStartSchema, request.body),
        actor.consumerId,
      ),
    );
  });
  app.get("/v1/host-enrollments/:id", async (request, reply) => {
    await requireAdmin(request);
    return enrollmentReply(request, reply, () =>
      service.status(parseInput(routeId, request.params).id),
    );
  });
  app.post("/v1/host-enrollments/:id/run", async (request, reply) => {
    await requireAdmin(request, true);
    return enrollmentReply(request, reply, () =>
      service.run(
        parseInput(routeId, request.params).id,
        parseInput(HostEnrollmentSshSchema, request.body),
      ),
    );
  });
  app.post("/v1/host-enrollments/:id/verify", async (request, reply) => {
    await requireAdmin(request, true);
    return enrollmentReply(request, reply, () =>
      service.verify(parseInput(routeId, request.params).id),
    );
  });
  app.get(
    "/join/:token/:script",
    { logLevel: "silent" },
    async (request, reply) => {
      return enrollmentReply(request, reply, async () => {
        const { token, script } = parseInput(scriptParams, request.params);
        const name = await service.download(token);
        reply.type("text/plain; charset=utf-8");
        return renderEnrollmentScript(
          script === "RegisterMachine.sh" ? "sh" : "cmd",
          { origin, token, sshSource, name },
        );
      });
    },
  );
  app.post(
    "/v1/host-enrollments/bootstrap",
    { bodyLimit: 1024 },
    async (request, reply) => {
      return enrollmentReply(request, reply, async () => {
        const identity = parseInput(
          z.string().trim().pipe(z.uuid()),
          request.body,
        );
        const publicKey = await service.claim(bearer(request), identity);
        return reply.type("text/plain; charset=utf-8").send(publicKey);
      });
    },
  );
  app.post(
    "/v1/host-enrollments/ready",
    { bodyLimit: 2048 },
    async (request, reply) => {
      return enrollmentReply(request, reply, async () => {
        const [identity, host, port, hostKey, name] = parseInput(
          z.string(),
          request.body,
        )
          .trimEnd()
          .split(/\r?\n/);
        return service.ready(
          bearer(request),
          parseInput(HostEnrollmentAttachmentSchema, {
            identity,
            host,
            port: Number(port),
            hostKey,
            name,
          }),
        );
      });
    },
  );
}
