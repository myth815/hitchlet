import type { ConsoleCredentialService } from "@hitchlet/access";
import { randomUUID } from "node:crypto";
import {
  DisableRemoteDesktopSchema,
  EnableRemoteDesktopSchema,
  LeaseRemoteChangeSchema,
  OpenRemoteSessionSchema,
  RemoteDesktopStatusSchema,
  ConfiguredDesktopSchema,
  type OpenRemoteSession,
} from "@hitchlet/contracts";
import {
  AuthFailure,
  conflict,
  notFound,
} from "@hitchlet/contracts/application-errors";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import type {
  IdentifyRequest,
  Principal,
} from "../../entrypoints/http/http-authenticator.js";
import { parseInput } from "../../entrypoints/http/requests.js";
import type { AccessService } from "../access/ssh-access.js";
import type { DeviceDesktop } from "./device-desktop.js";
import {
  canUseConsumerRemote,
  type RemoteEndpoint,
  type RemoteTargets,
} from "./targets.js";
import type { LeaseRemoteServices } from "./lease-remote.js";
import { uuidParam } from "../../entrypoints/http/requests.js";
import { address } from "./network.js";
import { remoteDesktop, sshTerminal } from "./transports.js";

interface Session {
  id: string;
  owner: string;
  browser: string;
  input: OpenRemoteSession;
  endpoint: RemoteEndpoint;
  timeout: NodeJS.Timeout;
  socket?: WebSocket;
}

function sameEndpoint(
  previous: RemoteEndpoint,
  current: RemoteEndpoint | undefined,
) {
  return (
    current &&
    previous.binding === current.binding &&
    previous.generation === current.generation &&
    previous.host === current.host &&
    previous.port === current.port &&
    previous.hostKeyFingerprint === current.hostKeyFingerprint &&
    previous.username === current.username
  );
}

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
    DeviceDesktop,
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
  const pending = new Map<string, Session>();
  const attach = new WeakMap<FastifyRequest, Session>();

  function remove(session: Session) {
    pending.delete(session.id);
    clearTimeout(session.timeout);
    session.socket?.close(1000, "Remote session ended");
  }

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
    const authorised = await targets.list(actor);
    const available = await Promise.all(
      authorised.map(async (target) => {
        if (target.kind === "lease") return target;
        const graphical = await desktop
          ?.configuredProtocol(target.id)
          .catch(() => null);
        return {
          ...target,
          protocols: target.protocols.filter(
            (protocol) => protocol === "ssh" || protocol === graphical,
          ),
        };
      }),
    );
    return reply.header("Cache-Control", "no-store").send(available);
  });

  app.post("/v1/remote/sessions", async (request, reply) => {
    const actor = browserActor(await identify(request, true));
    const input = parseInput(OpenRemoteSessionSchema, request.body);
    let endpoint: RemoteEndpoint | undefined;
    if (input.desktop && input.kind === "lease") {
      if (!leaseServices || !canUseConsumerRemote(actor)) throw notFound();
      endpoint = await leaseServices.openManaged(
        actor.consumerId,
        input.id,
        "vnc",
        input.desktop,
      );
    } else if (input.desktop && input.kind === "device") {
      if (
        !desktop ||
        (await targets.desktopSetupProtocol(actor, input.id)) !== "vnc"
      )
        throw notFound();
      const binding = await desktop.openDesktop(input.id, input.desktop);
      if (!binding) throw conflict("access_material_unavailable");
      endpoint = await targets.resolve(actor, input);
      if (endpoint?.binding !== binding) throw notFound();
    } else {
      endpoint = await targets.resolve(actor, input);
      if (
        (!endpoint || endpoint.credentials) &&
        input.kind === "lease" &&
        input.protocol === "ssh" &&
        leaseServices &&
        canUseConsumerRemote(actor)
      )
        endpoint = await leaseServices.openManaged(
          actor.consumerId,
          input.id,
          "ssh",
        );
    }
    if (!endpoint) throw notFound();
    const id = randomUUID();
    let credentials;
    if (input.protocol !== "ssh") {
      if (endpoint.credentials && input.protocol === "vnc") {
        const granted = await endpoint.credentials();
        if (granted.protocol === "vnc" && endpoint.username)
          credentials = {
            username: endpoint.username,
            password: granted.password,
          };
      } else if (input.kind === "device") {
        credentials = await desktop?.credentials(input.id, input.protocol);
      } else if (
        input.protocol === "rdp" &&
        endpoint.generation !== undefined
      ) {
        credentials = (
          await consoleCredentials?.prepare(
            actor.consumerId,
            input.id,
            endpoint.generation,
            id,
          )
        )?.authentication;
      } else if (
        input.protocol === "vnc" &&
        endpoint.generation !== undefined
      ) {
        const grant = await access.get(
          actor.consumerId,
          input.id,
          id,
          endpoint.generation,
        );
        if (
          grant.access.protocol === "vnc" &&
          grant.authentication.kind === "ephemeral_password" &&
          grant.access.host === endpoint.host &&
          grant.access.port === endpoint.port
        ) {
          credentials = {
            username: grant.access.username,
            password: grant.authentication.password,
          };
        }
      }
      if (!credentials) throw conflict("access_material_unavailable");
      if (!sameEndpoint(endpoint, await targets.resolve(actor, input)))
        throw notFound();
    }
    const session: Session = {
      id,
      owner: actor.principalId,
      browser: actor.csrfHash,
      input,
      endpoint,
      timeout: setTimeout(() => pending.delete(id), 45000).unref(),
    };
    pending.set(id, session);
    return reply
      .code(201)
      .header("Cache-Control", "no-store")
      .send({
        id,
        ...(credentials
          ? {
              desktop: {
                username: credentials.username,
                password: credentials.password,
              },
            }
          : {}),
        ...(input.protocol === "rdp" ? { destination: address(endpoint) } : {}),
      });
  });

  app.delete<{ Params: { id: string } }>(
    "/v1/remote/sessions/:id",
    async (request, reply) => {
      const actor = browserActor(await identify(request, true));
      const session = pending.get(request.params.id);
      if (
        session?.owner === actor.principalId &&
        session.browser === actor.csrfHash
      )
        remove(session);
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
        const session = pending.get(request.params.id);
        if (
          !session ||
          session.socket ||
          session.owner !== actor.principalId ||
          session.browser !== actor.csrfHash ||
          !sameEndpoint(
            session.endpoint,
            await targets.resolve(actor, session.input),
          )
        ) {
          throw notFound();
        }
        attach.set(request, session);
      },
    },
    (socket, request) => {
      const session = attach.get(request);
      if (
        !session ||
        session.socket ||
        pending.get(request.params.id) !== session
      ) {
        socket.close(1008, "Remote session unavailable");
        return;
      }
      attach.delete(request);
      session.socket = socket;
      clearTimeout(session.timeout);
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
          if (
            actor.principalId !== session.owner ||
            actor.csrfHash !== session.browser ||
            !sameEndpoint(
              session.endpoint,
              await targets.resolve(actor, session.input),
            )
          )
            stop();
        })()
          .catch(stop)
          .finally(() => {
            checking = false;
          });
      }, 2500).unref();

      const operation =
        session.input.protocol === "ssh"
          ? sshTerminal(socket, session.endpoint, abort.signal, async () => {
              if (session.input.kind === "device") {
                if (!desktop) throw notFound();
                return desktop.terminal(session.input.id, abort.signal);
              }
              const actor = browserActor(await identify(request));
              const { generation, username, credentials } = session.endpoint;
              if (generation === undefined || !username) throw notFound();
              if (credentials) {
                const granted = await credentials();
                if (granted.protocol !== "ssh") throw notFound();
                return { username, privateKey: granted.privateKey };
              }
              const grant = await access.get(
                actor.consumerId,
                session.input.id,
                randomUUID(),
                generation,
              );
              if (
                grant.access.protocol !== "ssh" ||
                grant.access.host !== session.endpoint.host ||
                grant.access.port !== session.endpoint.port ||
                grant.access.username !== username ||
                grant.access.hostKeyFingerprint !==
                  session.endpoint.hostKeyFingerprint ||
                grant.authentication.kind !== "ephemeral_private_key"
              )
                throw notFound();
              return {
                username,
                privateKey: grant.authentication.privateKey,
              };
            })
          : remoteDesktop(
              socket,
              session.endpoint,
              session.id,
              session.input.protocol,
              abort.signal,
              session.input.kind === "device" &&
                session.input.protocol === "vnc" &&
                desktop
                ? (bridge, signal) =>
                    desktop.tunnelVnc(session.input.id, bridge, signal)
                : undefined,
            );

      void operation
        .catch(() => {
          if (!abort.signal.aborted)
            socket.close(1011, "Remote connection failed");
        })
        .finally(() => {
          clearInterval(check);
          abort.abort();
          remove(session);
        });
    },
  );

  app.addHook("preClose", async () => {
    for (const session of pending.values()) {
      session.socket?.terminate();
      remove(session);
    }
  });
}
