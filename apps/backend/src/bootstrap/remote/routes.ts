import type { ConsoleCredentialService } from "@hitchlet/access";
import {
  DisableRemoteDesktopSchema,
  EnableRemoteDesktopSchema,
  LeaseRemoteChangeSchema,
  OpenRemoteSessionSchema,
  RemoteDesktopStatusSchema,
  ConfiguredDesktopSchema,
} from "@hitchlet/contracts";
import { AuthFailure, notFound } from "@hitchlet/contracts/application-errors";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  IdentifyRequest,
  Principal,
} from "../../entrypoints/http/http-authenticator.js";
import { parseInput } from "../../entrypoints/http/requests.js";
import type { AccessService } from "../access/ssh-access.js";
import type { DeviceDesktopAccess } from "@hitchlet/device-remote";
import { canUseConsumerRemote } from "@hitchlet/lease-remote";
import type { RemoteTargets } from "../../workflows/manage-remote/targets.js";
import {
  RemoteSessions,
  REMOTE_SESSION_RECHECK_INTERVAL_MS,
  type RemoteSession,
} from "../../workflows/manage-remote/sessions.js";
import type { LeaseRemoteServices } from "@hitchlet/lease-remote";
import { uuidParam } from "../../entrypoints/http/requests.js";
import { remoteDesktop, sshTerminal } from "./transports.js";

function browserActor(actor: Principal): Principal & { csrfHash: string } {
  if (actor.source !== "session" || !actor.csrfHash)
    throw new AuthFailure("forbidden");
  return { ...actor, csrfHash: actor.csrfHash };
}

function sameOrigin(request: FastifyRequest): boolean {
  if (!request.headers.origin) return false;
  try {
    const origin = new URL(request.headers.origin);
    return (
      (origin.protocol === "http:" || origin.protocol === "https:") &&
      origin.host === request.host
    );
  } catch {
    return false;
  }
}

export function registerRemoteRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  targets: Pick<RemoteTargets, "list" | "resolve" | "desktopSetupProtocol">,
  access: Pick<AccessService, "get">,
  desktop?: Pick<
    DeviceDesktopAccess,
    | "openDesktop"
    | "enable"
    | "disable"
    | "credentials"
    | "terminal"
    | "tunnelVnc"
    | "configuredProtocol"
    | "configuration"
  >,
  consoleCredentials?: Pick<ConsoleCredentialService, "prepare">,
  leaseServices?: LeaseRemoteServices,
) {
  const sessions = new RemoteSessions(
    targets,
    access,
    desktop,
    consoleCredentials,
    leaseServices,
  );
  const attach = new WeakMap<FastifyRequest, RemoteSession>();

  app.get<{ Params: { id: string } }>(
    "/v1/admin/devices/:id/remote-desktop",
    async (request, reply) => {
      const actor = browserActor(await identify(request));
      const input = parseInput(OpenRemoteSessionSchema, {
        kind: "device",
        id: request.params.id,
        protocol: "ssh",
      });
      const allowed = await targets.desktopSetupProtocol(actor, input.id);
      if (allowed === undefined) throw notFound();
      const configuration =
        desktop && allowed
          ? await desktop.configuration(input.id, allowed)
          : {
              protocol: null,
              setupProtocol: null,
              reason: "account_unavailable",
            };
      return reply
        .header("Cache-Control", "no-store")
        .send(ConfiguredDesktopSchema.parse(configuration));
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/admin/devices/:id/remote-desktop",
    async (request, reply) => {
      const actor = browserActor(await identify(request, true));
      const target = parseInput(OpenRemoteSessionSchema, {
        kind: "device",
        id: request.params.id,
        protocol: "ssh",
      });
      if (!desktop || !(await targets.desktopSetupProtocol(actor, target.id)))
        throw notFound();
      const { desktop: selected } = parseInput(
        EnableRemoteDesktopSchema,
        request.body,
      );
      const result = selected
        ? await desktop.enable(target.id, selected)
        : await desktop.enable(target.id);
      return reply
        .header("Cache-Control", "no-store")
        .send(RemoteDesktopStatusSchema.parse(result));
    },
  );

  app.delete("/v1/admin/devices/:id/remote-desktop", async (request, reply) => {
    const actor = browserActor(await identify(request, true));
    const id = uuidParam(request.params, "id");
    if (!desktop || (await targets.desktopSetupProtocol(actor, id)) !== "vnc")
      throw notFound();
    const { desktop: selected } = parseInput(
      DisableRemoteDesktopSchema,
      request.query,
    );
    const configuration = await desktop.disable(id, selected);
    return reply
      .header("Cache-Control", "no-store")
      .send(ConfiguredDesktopSchema.parse(configuration));
  });

  if (leaseServices) {
    const path = "/v1/tickets/:ticketId/remote-services";
    app.get(path, async (request, reply) => {
      const actor = browserActor(await identify(request));
      if (!canUseConsumerRemote(actor)) throw new AuthFailure("forbidden");
      reply.header("Cache-Control", "no-store");
      return leaseServices.status(
        actor.consumerId,
        uuidParam(request.params, "ticketId"),
      );
    });
    app.put(path, async (request, reply) => {
      const actor = browserActor(await identify(request, true));
      if (!canUseConsumerRemote(actor)) throw new AuthFailure("forbidden");
      const { protocol, enabled, desktop } = parseInput(
        LeaseRemoteChangeSchema,
        request.body,
      );
      reply.header("Cache-Control", "no-store");
      return leaseServices.change(
        actor.consumerId,
        uuidParam(request.params, "ticketId"),
        protocol,
        enabled,
        desktop,
      );
    });
    let cleanup: Promise<void> | undefined;
    const reconcile = () => {
      cleanup ??= leaseServices
        .reconcile()
        .catch((error: unknown) =>
          app.log.warn(
            { errorName: error instanceof Error ? error.name : "Error" },
            "Lease remote cleanup failed",
          ),
        )
        .finally(() => {
          cleanup = undefined;
        });
    };
    const timer = setInterval(reconcile, 2500).unref();
    app.addHook("preClose", async () => {
      clearInterval(timer);
      await cleanup;
    });
  }

  app.get("/v1/remote/targets", async (request, reply) => {
    const actor = browserActor(await identify(request));
    const available = await sessions.listTargets(actor);
    return reply.header("Cache-Control", "no-store").send(available);
  });

  app.post("/v1/remote/sessions", async (request, reply) => {
    const actor = browserActor(await identify(request, true));
    const input = parseInput(OpenRemoteSessionSchema, request.body);
    const { session, credentials, destination } = await sessions.openSession(
      actor,
      input,
    );
    return reply
      .code(201)
      .header("Cache-Control", "no-store")
      .send({
        id: session.id,
        ...(credentials ? { desktop: credentials } : {}),
        ...(destination ? { destination } : {}),
      });
  });

  app.delete<{ Params: { id: string } }>(
    "/v1/remote/sessions/:id",
    async (request, reply) => {
      const actor = browserActor(await identify(request, true));
      sessions.closeSession(actor, request.params.id);
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { id: string } }>(
    "/v1/remote/sessions/:id/ws",
    {
      websocket: true,
      preValidation: async (request) => {
        if (!sameOrigin(request)) throw new AuthFailure("forbidden");
        const actor = browserActor(await identify(request));
        const session = await sessions.authorizeSocket(
          actor,
          request.params.id,
        );
        attach.set(request, session);
      },
    },
    (socket, request) => {
      const session = attach.get(request);
      attach.delete(request);
      if (!session || !sessions.attachSocket(session, socket)) {
        socket.close(1008, "Remote session unavailable");
        return;
      }
      const abort = new AbortController();
      const stop = () => abort.abort();
      socket.once("close", stop);
      socket.once("error", stop);

      let checking = false;
      const check = setInterval(() => {
        if (checking) return;
        checking = true;
        void (async () => {
          const actor = browserActor(await identify(request));
          if (!(await sessions.recheck(actor, session))) stop();
        })()
          .catch(stop)
          .finally(() => {
            checking = false;
          });
      }, REMOTE_SESSION_RECHECK_INTERVAL_MS).unref();

      const operation =
        session.input.protocol === "ssh"
          ? sshTerminal(socket, session.endpoint, abort.signal, () =>
              sessions.terminalCredentials(session, abort.signal, async () =>
                browserActor(await identify(request)),
              ),
            )
          : remoteDesktop(
              socket,
              session.endpoint,
              session.id,
              session.input.protocol,
              abort.signal,
              sessions.tunnelVnc(session),
            );

      void operation
        .catch(() => {
          if (!abort.signal.aborted)
            socket.close(1011, "Remote connection failed");
        })
        .finally(() => {
          clearInterval(check);
          abort.abort();
          sessions.remove(session);
        });
    },
  );

  app.addHook("preClose", async () => {
    sessions.closeAll();
  });
}
