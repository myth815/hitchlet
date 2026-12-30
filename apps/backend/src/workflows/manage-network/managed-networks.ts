import { isIPv4 } from "node:net";
import { randomUUID } from "node:crypto";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
  ManagedNetworkSelection,
  ManagedNetworkView,
} from "@hitchlet/contracts";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";
import type { OwnedResource } from "@hitchlet/execution-contract";
import type {
  ManagedNetwork,
  ManagedNetworkGateway,
  ManagedNetworkStore,
  NetworkAccess,
} from "@hitchlet/resources/managed-network";
/** Owns the network lifetime independently of the leases associated with it. */
export class ManagedNetworks {
  private readonly writes = new Map<string, Promise<void>>();

  constructor(
    private readonly store: ManagedNetworkStore,
    private readonly gateway?: ManagedNetworkGateway,
  ) {}

  async list(consumerId: string): Promise<ManagedNetworkView[] | undefined> {
    const access = await this.gateway?.authorize(consumerId);
    return access ? this.store.list(consumerId, access) : undefined;
  }

  async select(
    consumerId: string,
    selection?: ManagedNetworkSelection,
  ): Promise<NetworkAdmission | undefined> {
    const access = await this.gateway?.authorize(
      consumerId,
      selection === undefined,
    );
    if (!access || !this.gateway) {
      if (selection) throw new ApplicationError("environment_unsupported");
      return undefined;
    }
    const nodeIds = this.gateway.nodes(access);
    if (!selection || selection.mode === "new")
      return {
        networkId: randomUUID(),
        ownerId: consumerId,
        access,
        nodeIds,
        create: {
          name: selection?.name ?? "Workspace",
          lifetime: selection?.lifetime ?? "while_in_use",
        },
      };
    const previous = await this.store.get(selection.networkId, consumerId);
    if (!previous || previous.state !== "open")
      throw new ApplicationError("not_found");
    if (!matchesScope(previous.access, access))
      throw new ApplicationError("environment_unsupported");
    return { networkId: previous.id, ownerId: consumerId, access, nodeIds };
  }

  async bridgeIngress(
    ticketId: string,
    nodeId: string,
  ): Promise<string | undefined> {
    const gateway = this.gateway;
    const ingress = gateway?.dockerRoutingInterface?.(nodeId);
    if (!gateway || !ingress) return undefined;
    const member = await this.store.member(ticketId);
    if (!member?.network.shareable) return undefined;
    const access = member.network.access;
    if (
      member.state === "detached" ||
      member.network.state !== "open" ||
      !gateway.canRoute(access, nodeId) ||
      !matchesScope(access, await gateway.authorize(member.consumerId))
    )
      throw new Error("managed_network_access_changed");
    return ingress;
  }

  async attach(
    ticketId: string,
    nodeId: string,
    resources: readonly OwnedResource[],
    assertActive: () => Promise<void>,
  ): Promise<void> {
    const original = await this.store.member(ticketId);
    if (!original) return;
    await this.exclusive(original.network.id, async () => {
      const member = await this.store.member(ticketId);
      if (!member || !this.gateway || member.network.state !== "open")
        throw new Error("managed_network_unavailable");
      const gateway = this.gateway;
      const access = member.network.access;
      // A queued member can outlive a configuration reload. Never transfer an
      // old route to a new group, or publish it on behalf of the first applicant.
      if (!matchesScope(access, await gateway.authorize(member.consumerId)))
        throw new Error("managed_network_access_changed");
      const bridges = resources.filter(
        (r) => r.kind === "network_policy" && r.ownership === "owned",
      );
      // The native create request records the choice for this generation.
      // Enabling a node later must not retrofit earlier bridges.
      if (
        bridges.some(
          (b) =>
            b.details?.requestedIngress !== undefined ||
            b.details?.routingInterface !== undefined,
        )
      ) {
        const ingress = gateway.dockerRoutingInterface?.(nodeId);
        if (
          !member.network.shareable ||
          bridges.length !== 1 ||
          !ingress ||
          bridges[0]?.details?.requestedIngress !== ingress ||
          bridges[0]?.details?.routingInterface !== ingress
        )
          throw new Error("managed_network_ingress_unverified");
      }
      const candidates = workloadAddresses(resources).filter((ip) =>
        gateway.canRoute(access, nodeId, ip),
      );
      if (candidates.length !== 1)
        throw new Error("managed_network_workload_address_unverified");
      const address = candidates[0]!;
      await assertActive();
      await this.store.beginAttach(ticketId, address);
      const id = await gateway.ensureNetwork(member.network);
      await this.store.bindNetwork(member.network.id, id);
      await assertActive();
      const route = await gateway.ensureRoute(
        { ...member.network, upstreamId: id },
        ticketId,
        address,
      );
      await this.store.bindRoute(ticketId, route);
    });
  }

  async detach(ticketId: string): Promise<void> {
    const original = await this.store.member(ticketId);
    if (!original) return;
    await this.exclusive(original.network.id, async () => {
      const member = await this.store.member(ticketId);
      if (!member) return;
      if (member.state === "attaching" || member.state === "attached") {
        if (!this.gateway || !member.address)
          throw new Error("managed_network_cleanup_unavailable");
        await this.gateway.removeRoute(
          member.network,
          ticketId,
          member.address,
          member.routeId ?? undefined,
        );
      }
      await this.store.detached(ticketId);
    });
  }

  async close(consumerId: string, id: string): Promise<void> {
    await this.exclusive(id, async () => {
      const network = await this.store.get(id, consumerId);
      if (!network || network.ownerId !== consumerId)
        throw new ApplicationError("not_found");
      if (network.state === "closed") return;
      if (!(await this.store.beginClose(id, consumerId)))
        throw new ApplicationError("conflict");
      await this.remove({ ...network, state: "closing" });
    });
  }

  async reconcile(): Promise<void> {
    for (const candidate of await this.store.closing()) {
      await this.exclusive(candidate.id, async () => {
        const network = await this.store.get(candidate.id);
        if (network?.state === "closing") await this.remove(network);
      }).catch(() => undefined);
    }
  }

  private async remove(network: ManagedNetwork): Promise<void> {
    if (network.upstreamId !== null || network.attempted.length) {
      if (!this.gateway) throw new Error("managed_network_cleanup_unavailable");
      await this.gateway.removeNetwork(network);
    }
    await this.store.closed(network.id);
  }

  private async exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const current = (this.writes.get(id) ?? Promise.resolve()).then(work);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.writes.set(id, tail);
    try {
      return await current;
    } finally {
      if (this.writes.get(id) === tail) this.writes.delete(id);
    }
  }
}

function matchesScope(
  frozen: NetworkAccess,
  current: NetworkAccess | undefined,
): boolean {
  return (
    current?.gatewayId === frozen.gatewayId &&
    current.groupId === frozen.groupId
  );
}

function workloadAddresses(resources: readonly OwnedResource[]): string[] {
  const natives = resources.filter(
    ({ kind, ownership }) =>
      ownership === "owned" && (kind === "container" || kind === "vm"),
  );
  const resource =
    natives.length === 1
      ? natives[0]
      : natives.find((item) => item.details?.memberName === "workload");
  const supplied = resource?.details?.ipv4 ?? resource?.details?.ipAddress;
  const values: unknown[] = Array.isArray(supplied) ? supplied : [supplied];
  return [
    ...new Set(
      values.filter(
        (entry): entry is string => typeof entry === "string" && isIPv4(entry),
      ),
    ),
  ];
}
