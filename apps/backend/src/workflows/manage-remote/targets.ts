import type { Duplex } from "node:stream";
import type { DeviceTargetAccess } from "@hitchlet/device-remote";
import { isLeaseAccessible } from "@hitchlet/access";
import {
  AcceptedAcquireRequestSchema,
  type OpenRemoteSession,
  type RemoteProtocol,
  type RemoteTarget,
} from "@hitchlet/contracts";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { Principal } from "@hitchlet/identity";
import { LeaseTiming } from "@hitchlet/leases";
import { z } from "zod";
import type { LeaseRemoteServices } from "../../bootstrap/remote/lease-remote.js";
import type { TicketQueries } from "../../bootstrap/tickets/queries.js";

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
    private readonly devices: DeviceTargetAccess,
    private readonly tickets: Pick<TicketQueries, "list">,
    private readonly leases: LeaseAccessReadPort,
    private readonly hasLeaseSecrets: boolean,
    private readonly leaseServices?: LeaseRemoteServices,
  ) {}

  async list(actor: Principal): Promise<RemoteTarget[]> {
    const targets = [...(await this.devices.list(actor))];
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
    if (input.kind === "device")
      return await this.devices.resolve(actor, input);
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

  async desktopSetupProtocol(actor: Principal, id: string) {
    return await this.devices.desktopSetupProtocol(actor, id);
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
