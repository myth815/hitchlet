import type { Duplex } from "node:stream";
import type { LeaseRemoteServices } from "./lease-remote.js";
import { protocolFor, type DeviceDesktop } from "./device-desktop.js";
import type { HostEnrollmentRecord } from "@hitchlet/inventory";
import { createHash } from "node:crypto";
import { isLeaseAccessible } from "@hitchlet/access";
import {
  AcceptedAcquireRequestSchema,
  type OpenRemoteSession,
  type RemoteProtocol,
  type RemoteTarget,
} from "@hitchlet/contracts";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { Principal } from "../../entrypoints/http/http-authenticator.js";
import { LeaseTiming } from "@hitchlet/leases";
import type {
  SQLiteHostEnrollmentStore,
  SQLiteHostRetirementStore,
} from "@hitchlet/sqlite/inventory";
import { z } from "zod";
import type { TicketQueries } from "../tickets/queries.js";

function devicePlatform(record: HostEnrollmentRecord) {
  return record.attachment?.account?.platform ?? record.platform;
}
function deviceProtocols(record: HostEnrollmentRecord): RemoteProtocol[] {
  const platform = devicePlatform(record);
  return [
    ...(record.attachment ? (["ssh"] as const) : []),
    ...(platform && (record.attachment || record.deviceService)
      ? [protocolFor(platform)]
      : []),
  ];
}
const delivery = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).optional(),
  hostKeyFingerprint: z.string().nullable().optional(),
});
const timing = new LeaseTiming();

export interface RemoteEndpoint {
  host: string;
  port: number;
  binding: string;
  hostKeyFingerprint?: string;
  username?: string;
  generation?: number;
  dial?: (signal: AbortSignal) => Promise<Duplex>;
  relay?: (
    use: (socket: Duplex) => Promise<void>,
    signal: AbortSignal,
  ) => Promise<void>;
  credentials?: () => Promise<
    | { protocol: "ssh"; privateKey: string }
    | { protocol: "vnc"; password: string }
  >;
}

export class RemoteTargets {
  constructor(
    private readonly devices: Pick<SQLiteHostEnrollmentStore, "find">,
    private readonly retirement: Pick<SQLiteHostRetirementStore, "list">,
    private readonly tickets: Pick<TicketQueries, "list">,
    private readonly leases: LeaseAccessReadPort,
    private readonly isAdmin: (actor: Principal) => boolean,
    private readonly hasLeaseSecrets: boolean,
    private readonly deviceDesktop?: Pick<DeviceDesktop, "configuredEndpoint"> &
      Partial<Pick<DeviceDesktop, "relay">>,
    private readonly leaseServices?: LeaseRemoteServices,
  ) {}

  async list(actor: Principal): Promise<RemoteTarget[]> {
    const targets: RemoteTarget[] = [];
    if (this.isAdmin(actor)) {
      for (const device of await this.retirement.list()) {
        if (device.state !== "registered") continue;
        const record = await this.devices.find(device.machineId, "machine");
        if (!record || record.retirement) continue;
        const protocols = deviceProtocols(record);
        if (!protocols.length) continue;
        targets.push({
          kind: "device",
          id: device.machineId,
          name: device.name,
          protocols,
        });
      }
    }
    if (canUseConsumerRemote(actor)) {
      let cursor: string | undefined;
      do {
        const page = await this.tickets.list(actor.consumerId, {
          phase: "ready",
          limit: 100,
          cursor,
        });
        const candidates = await Promise.all(
          page.items.map(async (ticket) => {
            const [entry, enabled] = await Promise.all([
              this.lease(actor, ticket.id),
              this.leaseServices?.available(actor.consumerId, ticket.id) ?? [],
            ]);
            const protocols = [
              ...new Set<RemoteProtocol>([
                ...enabled,
                ...(entry ? [entry.protocol] : []),
              ]),
            ];
            if (!protocols.length) return;
            return {
              kind: "lease",
              id: ticket.id,
              name: "Ticket " + ticket.id.slice(0, 8),
              protocols,
            } satisfies RemoteTarget;
          }),
        );
        targets.push(...candidates.filter((target) => target !== undefined));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
    return targets;
  }

  async resolve(
    actor: Principal,
    input: OpenRemoteSession,
  ): Promise<RemoteEndpoint | undefined> {
    if (input.kind === "lease") {
      if (canUseConsumerRemote(actor) && input.protocol !== "rdp") {
        const managed = await this.leaseServices?.endpoint(
          actor.consumerId,
          input.id,
          input.protocol,
          input.desktop,
        );
        if (managed) return managed;
      }
      if (input.desktop) return;
      const entry = await this.lease(actor, input.id);
      return entry?.protocol === input.protocol ? entry.endpoint : undefined;
    }
    const record = await this.findDevice(actor, input.id);
    if (!record || !deviceProtocols(record).includes(input.protocol)) return;
    const desktop = this.deviceDesktop;
    const configured =
      input.protocol === "ssh"
        ? undefined
        : await desktop?.configuredEndpoint(input.id);
    if (input.desktop && configured?.desktop !== input.desktop) return;
    if (
      configured?.account &&
      configured.protocol === input.protocol &&
      configured.binding &&
      desktop?.relay
    )
      return {
        host: "127.0.0.1",
        port: configured.port,
        binding: configured.binding,
        relay: (use, signal) =>
          desktop.relay!(record.id, configured.port, signal, use),
      };
    if (!record.attachment) return;
    const { host, port: sshPort, hostKey } = record.attachment;
    const port =
      input.protocol === "ssh"
        ? sshPort
        : configured?.protocol === input.protocol
          ? configured.port
          : input.protocol === "vnc"
            ? 5900
            : this.deviceDesktop
              ? undefined
              : 3389;
    if (!port) return;
    const hostKeyFingerprint =
      "SHA256:" +
      createHash("sha256")
        .update(Buffer.from(hostKey.split(" ")[1] ?? "", "base64"))
        .digest("base64")
        .replace(/=+$/, "");
    return {
      host,
      port,
      binding:
        configured?.protocol === input.protocol
          ? (configured.binding ?? record.id)
          : record.id,
      hostKeyFingerprint,
    };
  }

  async desktopSetupProtocol(actor: Principal, id: string) {
    const device = await this.findDevice(actor, id);
    if (!device) return undefined;
    return (
      deviceProtocols(device).find((protocol) => protocol !== "ssh") ?? null
    );
  }

  private async findDevice(actor: Principal, id: string) {
    if (!this.isAdmin(actor)) return;
    const record = await this.devices.find(id, "machine");
    if (record?.machineId === id && !record.retirement) return record;
  }

  private async lease(actor: Principal, id: string) {
    if (!canUseConsumerRemote(actor)) return;
    const context = await this.leases.readLeaseAccessContext(
      id,
      actor.consumerId,
    );
    const generation = context?.facts.generation;
    if (
      !context ||
      generation == null ||
      !["docker", "tart", "hyperv"].includes(context.executionMode ?? "") ||
      !isLeaseAccessible(context.facts, generation, Date.now(), timing)
    )
      return;
    const request = AcceptedAcquireRequestSchema.safeParse(
      context.readAcceptedRequest(),
    );
    if (!request.success) return;
    const protocol = request.data.access.protocol;
    if (protocol === "none") return;
    if (
      protocol === "vnc" &&
      (context.executionMode !== "docker" ||
        !this.hasLeaseSecrets ||
        !context.accessSecretRef)
    )
      return;
    const parsed = delivery.safeParse(context.readDeliveryAccess());
    if (!parsed.success) return;
    const { host, port, username, hostKeyFingerprint } = parsed.data;
    if (
      protocol === "ssh" &&
      (!this.hasLeaseSecrets ||
        !context.accessSecretRef ||
        !hostKeyFingerprint ||
        !username)
    )
      return;
    const endpoint: RemoteEndpoint = {
      host,
      port,
      binding: context.leaseId,
      generation,
      ...(hostKeyFingerprint ? { hostKeyFingerprint } : {}),
      ...(username ? { username } : {}),
    };
    return { protocol, endpoint };
  }
}

export function canUseConsumerRemote(actor: Principal): boolean {
  return (
    actor.consumerStatus === "active" &&
    actor.role !== "viewer" &&
    actor.scopes.includes("tickets:write")
  );
}
