import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { ConsoleCredentialService } from "@hitchlet/access";
import type { OpenRemoteSession, RemoteTarget } from "@hitchlet/contracts";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { DeviceDesktopAccess } from "@hitchlet/device-remote";
import type { Principal } from "@hitchlet/identity";
import type { LeaseAccessGrant } from "@hitchlet/access";
import type { LeaseRemoteServices } from "@hitchlet/lease-remote";
import { address } from "./address.js";
import {
  canUseConsumerRemote,
  type RemoteEndpoint,
} from "@hitchlet/lease-remote";
import type { RemoteTargets } from "./targets.js";

/** Lifetime of a pending session before a browser socket attaches. */
export const REMOTE_SESSION_TIMEOUT_MS = 45_000;
/** Interval used by the route to recheck an attached browser session. */
export const REMOTE_SESSION_RECHECK_INTERVAL_MS = 2_500;

/** Authenticated browser session actor; the route validates the CSRF hash. */
export type RemoteBrowserActor = Principal & { csrfHash: string };

/** Targets used by remote session orchestration. */
export type RemoteTargetAccess = Pick<
  RemoteTargets,
  "list" | "resolve" | "desktopSetupProtocol"
>;

/** Administrative desktop operations used by remote session orchestration. */
export type RemoteDesktopAccess = Pick<
  DeviceDesktopAccess,
  | "configuredProtocol"
  | "openDesktop"
  | "credentials"
  | "terminal"
  | "tunnelVnc"
>;

/** Minimal socket lifecycle needed by the workflow. */
export interface RemoteSessionSocket {
  close(code: number, reason?: string): void;
  terminate?(): void;
}

/** Credentials returned to the browser for a desktop session. */
export interface RemoteSessionCredentials {
  readonly username: string;
  readonly password: string;
}

/** SSH credentials returned to the terminal transport. */
export interface RemoteSessionTerminalCredentials {
  readonly username: string;
  readonly privateKey: string;
}

/** One pending or attached remote session. */
export interface RemoteSession {
  readonly id: string;
  readonly owner: string;
  readonly browser: string;
  readonly input: OpenRemoteSession;
  readonly endpoint: RemoteEndpoint;
  readonly timeout: NodeJS.Timeout;
  socket?: RemoteSessionSocket;
}

/** Result of opening a remote session. */
export interface OpenedRemoteSession {
  readonly session: RemoteSession;
  readonly credentials?: RemoteSessionCredentials;
  readonly destination?: string;
}

export function sameEndpoint(
  previous: RemoteEndpoint,
  current: RemoteEndpoint | undefined,
): boolean {
  return (
    current !== undefined &&
    previous.binding === current.binding &&
    previous.generation === current.generation &&
    previous.host === current.host &&
    previous.port === current.port &&
    previous.hostKeyFingerprint === current.hostKeyFingerprint &&
    previous.username === current.username
  );
}

/** Owns pending remote session authorization, endpoint binding and cleanup. */
export class RemoteSessions {
  private readonly pending = new Map<string, RemoteSession>();

  constructor(
    private readonly targets: RemoteTargetAccess,
    private readonly access: {
      get(
        consumerId: string,
        ticketId: string,
        key: string,
        generation: number,
      ): Promise<LeaseAccessGrant>;
    },
    private readonly desktop?: RemoteDesktopAccess,
    private readonly consoleCredentials?: Pick<
      ConsoleCredentialService,
      "prepare"
    >,
    private readonly leaseServices?: LeaseRemoteServices,
  ) {}

  async listTargets(actor: Principal): Promise<RemoteTarget[]> {
    const authorised = await this.targets.list(actor);
    return await Promise.all(
      authorised.map(async (target) => {
        if (target.kind === "lease") return target;
        const graphical = await this.desktop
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
  }

  async openSession(
    actor: RemoteBrowserActor,
    input: OpenRemoteSession,
  ): Promise<OpenedRemoteSession> {
    let endpoint: RemoteEndpoint | undefined;
    if (input.desktop && input.kind === "lease") {
      if (!this.leaseServices || !canUseConsumerRemote(actor)) throw notFound();
      endpoint = await this.leaseServices.openManaged(
        actor.consumerId,
        input.id,
        "vnc",
        input.desktop,
      );
    } else if (input.desktop && input.kind === "device") {
      if (
        !this.desktop ||
        (await this.targets.desktopSetupProtocol(actor, input.id)) !== "vnc"
      )
        throw notFound();
      const binding = await this.desktop.openDesktop(input.id, input.desktop);
      if (!binding) throw conflict("access_material_unavailable");
      endpoint = await this.targets.resolve(actor, input);
      if (endpoint?.binding !== binding) throw notFound();
    } else {
      endpoint = await this.targets.resolve(actor, input);
      if (
        (!endpoint || endpoint.credentials) &&
        input.kind === "lease" &&
        input.protocol === "ssh" &&
        this.leaseServices &&
        canUseConsumerRemote(actor)
      )
        endpoint = await this.leaseServices.openManaged(
          actor.consumerId,
          input.id,
          "ssh",
        );
    }
    if (!endpoint) throw notFound();
    const id = randomUUID();
    let credentials: RemoteSessionCredentials | undefined;
    if (input.protocol !== "ssh") {
      if (endpoint.credentials && input.protocol === "vnc") {
        const granted = await endpoint.credentials();
        if (granted.protocol === "vnc" && endpoint.username)
          credentials = {
            username: endpoint.username,
            password: granted.password,
          };
      } else if (input.kind === "device") {
        credentials = await this.desktop?.credentials(input.id, input.protocol);
      } else if (
        input.protocol === "rdp" &&
        endpoint.generation !== undefined
      ) {
        credentials = (
          await this.consoleCredentials?.prepare(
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
        const grant = await this.access.get(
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
      if (!sameEndpoint(endpoint, await this.targets.resolve(actor, input)))
        throw notFound();
    }
    const session: RemoteSession = {
      id,
      owner: actor.principalId,
      browser: actor.csrfHash,
      input,
      endpoint,
      timeout: setTimeout(
        () => this.pending.delete(id),
        REMOTE_SESSION_TIMEOUT_MS,
      ).unref(),
    };
    this.pending.set(id, session);
    return {
      session,
      ...(credentials ? { credentials } : {}),
      ...(input.protocol === "rdp" ? { destination: address(endpoint) } : {}),
    };
  }

  closeSession(actor: RemoteBrowserActor, id: string): void {
    const session = this.pending.get(id);
    if (
      session?.owner === actor.principalId &&
      session.browser === actor.csrfHash
    )
      this.remove(session);
  }

  async authorizeSocket(
    actor: RemoteBrowserActor,
    id: string,
  ): Promise<RemoteSession> {
    const session = this.pending.get(id);
    if (
      !session ||
      session.socket ||
      session.owner !== actor.principalId ||
      session.browser !== actor.csrfHash ||
      !sameEndpoint(
        session.endpoint,
        await this.targets.resolve(actor, session.input),
      )
    ) {
      throw notFound();
    }
    return session;
  }

  attachSocket(session: RemoteSession, socket: RemoteSessionSocket): boolean {
    if (session.socket || this.pending.get(session.id) !== session)
      return false;
    session.socket = socket;
    clearTimeout(session.timeout);
    return true;
  }

  async recheck(
    actor: RemoteBrowserActor,
    session: RemoteSession,
  ): Promise<boolean> {
    if (
      actor.principalId !== session.owner ||
      actor.csrfHash !== session.browser
    )
      return false;
    return sameEndpoint(
      session.endpoint,
      await this.targets.resolve(actor, session.input),
    );
  }

  /**
   * Resolves terminal credentials for an attached SSH session.
   * Device sessions use the desktop grant directly; lease sessions lazily
   * re-authenticate the browser actor before issuing or reading credentials.
   */
  async terminalCredentials(
    session: RemoteSession,
    signal: AbortSignal,
    resolveActor: () => Promise<RemoteBrowserActor>,
  ): Promise<RemoteSessionTerminalCredentials> {
    if (session.input.kind === "device") {
      if (!this.desktop) throw notFound();
      return await this.desktop.terminal(session.input.id, signal);
    }
    const actor = await resolveActor();
    const { generation, username, credentials } = session.endpoint;
    if (generation === undefined || !username) throw notFound();
    if (credentials) {
      const granted = await credentials();
      if (granted.protocol !== "ssh") throw notFound();
      return { username, privateKey: granted.privateKey };
    }
    const grant = await this.access.get(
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
      grant.access.hostKeyFingerprint !== session.endpoint.hostKeyFingerprint ||
      grant.authentication.kind !== "ephemeral_private_key"
    )
      throw notFound();
    return { username, privateKey: grant.authentication.privateKey };
  }

  tunnelVnc(
    session: RemoteSession,
  ):
    | ((
        bridge: (channel: Duplex) => Promise<void>,
        signal: AbortSignal,
      ) => Promise<boolean>)
    | undefined {
    if (
      session.input.kind !== "device" ||
      session.input.protocol !== "vnc" ||
      !this.desktop
    )
      return undefined;
    const desktop = this.desktop;
    const id = session.input.id;
    return (bridge, signal) => desktop.tunnelVnc(id, bridge, signal);
  }

  remove(session: RemoteSession): void {
    this.pending.delete(session.id);
    clearTimeout(session.timeout);
    session.socket?.close(1000, "Remote session ended");
  }

  closeAll(): void {
    for (const session of this.pending.values()) {
      session.socket?.terminate?.();
      this.remove(session);
    }
  }
}
