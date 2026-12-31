import { isIPv4 } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { guestProjectReceiptSchema } from "@hitchlet/contracts/internal";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
  ManagedNetworkSelection,
  ManagedNetworkView,
} from "@hitchlet/contracts";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";
import {
  UnsupportedProjectGroupError,
  projectWorkload,
  type OwnedResource,
  type ProjectEndpoint,
  type GuestNetwork,
} from "@hitchlet/execution-contract";
import type {
  ManagedNetwork,
  ManagedNetworkGateway,
  ManagedNetworkStore,
  NetworkAccess,
  ProjectExit,
  DeveloperBinding,
  LivePublication,
  EndpointGateway,
} from "@hitchlet/resources/managed-network";

// Bind an alias to this installation and its precise route before scheduling.
// Only a digest enters the ticket. The full provider reference stays on its endpoint.
function fingerprint(origin: string, exit: ProjectExit): string {
  const site = exit.privateNetwork;
  return createHash("sha256")
    .update(
      JSON.stringify([
        origin,
        exit.name,
        exit.routeId,
        exit.peerId,
        exit.groupId,
        exit.ip,
        // Preserve existing exit digests exactly for tickets without a site.
        ...(site
          ? [
              site.routeId,
              site.peerId,
              site.groupId,
              site.ip,
              site.domain,
              site.destination.cidr,
              site.destination.protocol,
              ...[...new Set(site.destination.ports)].sort((a, b) => a - b),
            ]
          : []),
      ]),
    )
    .digest("hex");
}

// Older VM receipts have no project hint. A hint constrains the live grant,
// and never replaces the member, owner, node or endpoint checks.
function matchesGuestProject(
  vm: OwnedResource,
  ticketId: string,
  networkId: string,
) {
  const project = vm.details?.guestProject;
  return (
    project === undefined ||
    (!!project &&
      typeof project === "object" &&
      "ticketId" in project &&
      project.ticketId === ticketId &&
      "networkId" in project &&
      project.networkId === networkId)
  );
}

function sameDevice(a: DeveloperBinding, b: DeveloperBinding) {
  return (
    a.consumerId === b.consumerId &&
    a.enrollmentId === b.enrollmentId &&
    a.peerId === b.peerId
  );
}

function guestOrigin(
  endpoints: EndpointGateway | undefined,
  nodeId: string,
  vm: OwnedResource,
) {
  if (vm.details?.nativeVmId === vm.id)
    return endpoints?.hypervGuestOrigins?.()[nodeId];
  return vm.details?.guestOs === "macos"
    ? endpoints?.macosGuestOrigins?.()[nodeId]
    : endpoints?.guestOrigins?.()[nodeId];
}

function projectOptions(
  endpoints: EndpointGateway | undefined,
  nodes: readonly string[],
) {
  const exits = endpoints?.exits?.();
  const eligible = (targets?: Readonly<Record<string, string>>) =>
    nodes.filter((id) => targets && Object.hasOwn(targets, id));
  const tart = eligible(endpoints?.guestOrigins?.());
  const macos = eligible(endpoints?.macosGuestOrigins?.());
  const hyperv = eligible(endpoints?.hypervGuestOrigins?.());
  const guests = {
    ...(tart.length && { guestNodeIds: tart }),
    ...(macos.length && { macosGuestNodeIds: macos }),
    ...(hyperv.length && { hypervGuestNodeIds: hyperv }),
  };
  if (!endpoints || (!exits?.length && !endpoints.directory)) return guests;
  const isolated = new Set(endpoints.isolatedNodes?.());
  const nodeIds = nodes.filter((node) => isolated.has(node));
  const serviceNodeIds = [...new Set([...nodeIds, ...macos])];
  const services =
    endpoints.directory && serviceNodeIds.length ? { serviceNodeIds } : {};
  if (!nodeIds.length || !exits?.length) return { ...guests, ...services };
  return {
    ...guests,
    ...services,
    exits: Object.fromEntries(
      exits.map((exit) => [
        exit.name,
        {
          fingerprint: fingerprint(endpoints.managementOrigin, exit),
          nodeIds,
        },
      ]),
    ),
  };
}

/** Owns the network lifetime independently of the leases associated with it. */
export class ManagedNetworks {
  private readonly writes = new Map<string, Promise<void>>();

  constructor(
    private readonly store: ManagedNetworkStore,
    private readonly gateway?: ManagedNetworkGateway,
    private readonly deviceServices?: {
      bind(ticketId: string, workloadId: string, peerId: string): Promise<void>;
      release(ticketId: string): void;
      reconcile(): Promise<void>;
    },
    private readonly developerAccess?: {
      status(
        id: string,
        device: DeveloperBinding,
        member: LivePublication,
      ): "pending" | "confirmed" | undefined;
      observe(
        id: string,
        devices: readonly DeveloperBinding[],
        members: readonly LivePublication[],
      ): void;
    },
  ) {}

  guestNodes?() {
    return Object.keys(this.gateway?.endpoints?.guestOrigins?.() ?? {});
  }

  macosGuestNodes?() {
    return Object.keys(this.gateway?.endpoints?.macosGuestOrigins?.() ?? {});
  }

  hypervGuestNodes?() {
    return Object.keys(this.gateway?.endpoints?.hypervGuestOrigins?.() ?? {});
  }

  offersServices?(
    permitted: (id: string) => boolean,
    kind?: "container" | "macos",
  ): boolean {
    const endpoints = this.gateway?.endpoints;
    return Boolean(
      endpoints?.directory &&
        ((kind !== "macos" && endpoints.isolatedNodes?.().some(permitted)) ||
          (kind !== "container" && this.macosGuestNodes?.().some(permitted))),
    );
  }

  async list(
    consumerId: string,
    includeDeviceAccess = false,
  ): Promise<ManagedNetworkView[] | undefined> {
    const access = await this.gateway?.authorize(consumerId);
    if (!access) return;
    const supportsGuests =
      !!this.guestNodes?.().length ||
      !!this.macosGuestNodes?.().length ||
      !!this.hypervGuestNodes?.().length;
    const rows = (await this.store.list(consumerId, access)).map(
      ({ transport, ...view }) => ({
        ...view,
        ...(supportsGuests &&
          view.shareable &&
          transport === "route" && {
            containerOnly: true as const,
          }),
      }),
    );
    const directory = this.gateway?.endpoints?.directory;
    if (!directory) return rows;
    return Promise.all(
      rows.map(async (row) => {
        if (!row.shareable) return row;
        const { active, publications: members } =
          await this.store.projectMembership(row.id);
        if (!active.has(consumerId)) return row;
        const n = await this.store.get(row.id);
        if (!n?.zone || n.state !== "open" || !matchesScope(n.access, access))
          return row;
        const device = directory.developers[consumerId];
        const assigned =
          device &&
          !n.zone.pending &&
          n.zone.assigned.some((ref) => sameDevice(device, ref));
        return {
          ...row,
          directory: {
            developer: !device
              ? ("unconfigured" as const)
              : assigned
                ? ("assigned" as const)
                : ("pending" as const),
            members: members.map((m) => ({
              hostname: m.publication.hostname,
              ...(includeDeviceAccess &&
                assigned && {
                  deviceAccess: this.developerAccess?.status(n.id, device, m),
                }),
              own: m.consumerId === consumerId,
              services: m.publication.services,
            })),
          },
        };
      }),
    );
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
    const gateway = this.gateway;
    const nodeIds = gateway.nodes(access);
    const routeNodeIds = nodeIds.filter((id) => gateway.canRoute(access, id));
    const isolated = new Set(gateway.endpoints?.isolatedNodes?.());
    const endpoints = new Set(gateway.endpoints?.dockerNodes?.() ?? isolated);
    const docker = {
      routeNodeIds,
      endpointNodeIds: routeNodeIds.filter((id) => endpoints.has(id)),
      isolatedNodeIds: routeNodeIds.filter((id) => isolated.has(id)),
    };
    if (!selection || selection.mode === "new")
      return {
        networkId: randomUUID(),
        ownerId: consumerId,
        access,
        nodeIds,
        docker:
          selection?.lifetime === "persistent"
            ? { ...docker, transport: "route" }
            : docker,
        ...((selection?.lifetime ?? "while_in_use") === "while_in_use"
          ? projectOptions(this.gateway.endpoints, nodeIds)
          : {}),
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
    return {
      networkId: previous.id,
      ownerId: consumerId,
      access,
      nodeIds,
      docker: !previous.shareable
        ? { ...docker, transport: "route" }
        : previous.transport
          ? { ...docker, transport: previous.transport }
          : docker,
      ...(previous.shareable && previous.transport !== "route"
        ? projectOptions(this.gateway.endpoints, nodeIds)
        : {}),
    };
  }

  async guestNetwork(
    ticketId: string,
    nodeId: string,
    vm: OwnedResource,
  ): Promise<GuestNetwork | undefined> {
    const original = await this.store.member(ticketId);
    if (!original) {
      if (vm.details?.guestProject !== undefined)
        throw Error("managed_guest_membership_missing");
      return;
    }
    if (!matchesGuestProject(vm, ticketId, original.network.id))
      throw Error("managed_guest_identity_changed");
    const gateway = this.gateway,
      endpoints = gateway?.endpoints;
    const hyperv = vm.details?.nativeVmId === vm.id;
    const guest = vm.details?.guestOs === "macos" ? "macos" : "linux";
    const origin = guestOrigin(endpoints, nodeId, vm);
    if (
      !gateway ||
      !endpoints ||
      !origin ||
      (hyperv && !vm.details?.guestProject) ||
      !original.network.shareable ||
      original.network.transport === "route" ||
      original.exit ||
      (guest === "macos" && (hyperv || !vm.details?.guestProject)) ||
      (original.services?.length &&
        (guest !== "macos" || !endpoints.directory)) ||
      vm.kind !== "vm" ||
      vm.ownership !== "owned" ||
      !vm.id
    )
      throw Error("managed_guest_endpoint_unavailable");
    const hostname = "h-" + ticketId.replaceAll("-", "");
    const locked = <T>(task: () => Promise<T>) =>
      this.exclusive(original.network.id, task);
    const member = async () => {
      const current = await this.store.member(ticketId);
      if (
        !current ||
        current.network.id !== original.network.id ||
        !current.network.shareable ||
        current.network.state !== "open" ||
        current.state === "detached" ||
        !gateway.nodes(current.network.access).includes(nodeId) ||
        !matchesScope(
          current.network.access,
          await gateway.authorize(current.consumerId),
        )
      )
        throw Error("managed_guest_access_changed");
      return current;
    };
    const bound = async () => {
      const m = await member(),
        b = m.endpoint;
      if (
        !b ||
        b.guest !== guest ||
        !!b.hyperv !== hyperv ||
        b.nodeId !== nodeId ||
        b.origin !== origin ||
        b.hostname !== hostname ||
        b.generation !== vm.identity.generation ||
        b.allocationId !== vm.identity.allocationId ||
        (b.workloadId && b.workloadId !== vm.id) ||
        m.network.endpointOrigin !== endpoints.managementOrigin ||
        m.network.transport !== "endpoint"
      )
        throw Error("managed_guest_identity_changed");
      await this.store.assertEndpointActive(m);
      return { ...m, endpoint: b };
    };
    const setupKey = await locked(async () => {
      await member();
      await this.store.beginEndpoint(
        ticketId,
        nodeId,
        endpoints.managementOrigin,
        {
          guest,
          origin,
          hostname,
          ...(hyperv && { hyperv: true as const }),
        },
      );
      const m = await bound();
      if (m.endpoint.workloadId) {
        if (!m.endpoint.keyId) throw Error("managed_guest_enrollment_pending");
        return undefined;
      }
      await this.store.saveEndpoint(
        m,
        { ...m.endpoint, workloadId: vm.id },
        true,
      );
      const key = await endpoints.provision(await bound(), this.store);
      await bound();
      return key;
    });
    return {
      origin,
      hostname,
      ...(setupKey && { setupKey }),
      confirm: (proof) =>
        locked(async () => {
          await endpoints.verify(
            await bound(),
            { ...proof, vmId: vm.id },
            this.store,
          );
          await bound();
        }),
    };
  }

  async endpointMember(ticketId: string): Promise<boolean> {
    return Boolean((await this.store.member(ticketId))?.endpoint);
  }

  async endpoint(
    ticketId: string,
    nodeId: string,
    target: "workload" | "group" = "workload",
  ): Promise<ProjectEndpoint | undefined> {
    const original = await this.store.member(ticketId);
    if (!original) return undefined;
    if (
      original.plannedTransport &&
      original.network.transport &&
      original.plannedTransport !== original.network.transport
    )
      throw new Error("managed_network_transport_changed");
    if (
      original.plannedTransport === "route" ||
      original.network.transport === "route"
    ) {
      if (original.services?.length)
        throw Error("project_directory_unavailable");
      if (original.exit) throw new Error("managed_exit_requires_endpoint");
      return undefined;
    }
    const gateway = this.gateway;
    const endpoints = gateway?.endpoints;
    const config = original.network.shareable
      ? await endpoints?.configuration(nodeId)
      : undefined;
    if (!config || !gateway || !endpoints || !original.network.shareable) {
      if (
        original.exit ||
        original.services?.length ||
        original.plannedTransport === "endpoint" ||
        original.network.transport === "endpoint" ||
        original.endpoint
      )
        throw new Error("managed_endpoint_unavailable");
      return undefined;
    }
    // Never pin transport or reserve a port if this recipe cannot use its peer.
    if (target === "group" && (!config.isolated || original.exit))
      throw new UnsupportedProjectGroupError();
    if (original.services?.length && (!endpoints.directory || !config.isolated))
      throw Error("project_directory_unavailable");
    const requested = original.exit;
    const exit = requested
      ? endpoints.exits?.().find((e) => e.name === requested.name)
      : undefined;
    if (
      requested &&
      (!exit ||
        !config.isolated ||
        !endpoints.verifyExit ||
        fingerprint(endpoints.managementOrigin, exit) !== requested.fingerprint)
    )
      throw new Error("managed_exit_changed");
    const current = async () => {
      const member = await this.store.member(ticketId);
      if (
        !member ||
        member.state === "detached" ||
        member.network.state !== "open" ||
        !member.network.shareable ||
        member.exit?.name !== requested?.name ||
        member.exit?.fingerprint !== requested?.fingerprint ||
        !gateway.canRoute(member.network.access, nodeId) ||
        !matchesScope(
          member.network.access,
          await gateway.authorize(member.consumerId),
        )
      )
        throw new Error("managed_endpoint_access_changed");
      return member;
    };
    const site = exit?.privateNetwork;
    const projectResolver = exit
      ? (endpoints.publications ?? endpoints.directory)?.projectResolver?.(
          original.network,
        )
      : undefined;
    const hostname = "h-" + ticketId.replaceAll("-", "");
    const { origin, image, launcherSha256, launcher, isolated, deviceRelay } =
      config;
    const services = this.deviceServices;
    if (deviceRelay && (!isolated || !services))
      throw Error("managed_device_service_unavailable");
    const remotePort = isolated?.remotePort ?? isolated?.port;
    const remotePortEnd =
      isolated?.remotePortEnd ?? isolated?.portEnd ?? remotePort;
    // Enrollment callbacks authorize exactly the port handed to this provider.
    let pinnedPort = original.endpoint?.isolated?.port;
    const identity = async () => {
      const member = await current();
      const binding = member.endpoint;
      const actual = binding?.isolated;
      const frozenRemote = actual?.remotePort ?? actual?.port;
      if (
        !binding ||
        binding.nodeId !== nodeId ||
        binding.origin !== origin ||
        binding.deviceRelay !== deviceRelay ||
        binding.hostname !== hostname ||
        binding.image !== image ||
        binding.launcherSha256 !== launcherSha256 ||
        (binding.exit
          ? fingerprint(endpoints.managementOrigin, binding.exit)
          : undefined) !== requested?.fingerprint ||
        actual?.remoteIpv4 !== isolated?.remoteIpv4 ||
        actual?.bindIpv4 !== isolated?.bindIpv4 ||
        frozenRemote !== remotePort ||
        (actual?.remotePortEnd ?? frozenRemote) !== remotePortEnd ||
        (isolated &&
          (!actual ||
            !Number.isInteger(actual.port) ||
            (pinnedPort !== undefined && actual.port !== pinnedPort) ||
            actual.port < isolated.port ||
            actual.port > (isolated.portEnd ?? isolated.port))) ||
        member.network.endpointOrigin !== endpoints.managementOrigin
      )
        throw new Error("managed_endpoint_identity_changed");
      await this.store.assertEndpointActive(member);
      return { ...member, endpoint: binding };
    };
    const lock = <T>(task: () => Promise<T>) =>
      this.exclusive(original.network.id, task);
    const reserved = await lock(async () => {
      await current();
      await this.store.beginEndpoint(
        ticketId,
        nodeId,
        endpoints.managementOrigin,
        {
          hostname,
          origin,
          image,
          launcherSha256,
          ...(exit && { exit }),
          ...(isolated && { isolated }),
          ...(deviceRelay && { deviceRelay }),
        },
      );
      const selected = (await identity()).endpoint.isolated;
      pinnedPort = selected?.port;
      return selected;
    });
    return {
      hostname,
      origin,
      image,
      launcher,
      ...(reserved &&
        endpoints.directory &&
        Object.keys(endpoints.directory.developers).length > 0 &&
        original.services?.length && {
          publishedForDevices: true as const,
        }),
      ...(exit && {
        exit: {
          name: exit.name,
          address: exit.ip,
          ...(projectResolver && { projectResolver }),
          ...(site && {
            privateNetwork: {
              address: site.ip,
              domain: site.domain,
              destination: site.destination,
            },
          }),
        },
      }),
      ...(deviceRelay &&
        services && {
          deviceService: {
            origin: new URL(endpoints.managementOrigin).origin,
            bind: async (workloadId: string, peerId: string) => {
              await identity();
              await services.bind(ticketId, workloadId, peerId);
              await identity();
            },
          },
        }),
      ...(reserved && {
        isolated: reserved,
        assertResume: async (
          workloadId: string,
          peerId: string,
          allocationId: string,
          generation: number,
        ) => {
          const m = await identity();
          const b = m.endpoint;
          if (
            m.state !== "attached" ||
            !b.keyRemoved ||
            !b.peerId ||
            !b.publicKey ||
            !b.address ||
            !b.fqdn ||
            b.workloadId !== workloadId ||
            b.peerContainerId !== peerId ||
            b.allocationId !== allocationId ||
            b.generation !== generation
          )
            throw Error("managed_endpoint_resume_changed");
          if (exit) {
            await endpoints.verifyExit!(
              exit,
              m.network.projectGroupId,
              m.network.zone,
            );
            await identity();
          }
        },
        assertCurrent: async () => {
          await identity();
        },
      }),
      enroll: (workloadId, allocationId, generation) =>
        lock(async () => {
          const member = await identity();
          const binding = member.endpoint;
          if (
            binding.allocationId !== allocationId ||
            binding.generation !== generation ||
            !workloadId ||
            binding.workloadId
          )
            throw new Error("managed_endpoint_enrollment_changed");
          await this.store.saveEndpoint(
            member,
            { ...binding, workloadId },
            true,
          );
          const key = await endpoints.provision(await identity(), this.store);
          await identity();
          return key;
        }),
      confirm: (proof) =>
        lock(async () => {
          await endpoints.verify(await identity(), proof, this.store);
          await identity();
        }),
    };
  }

  async bridgeIngress(
    ticketId: string,
    nodeId: string,
  ): Promise<string | undefined> {
    const gateway = this.gateway;
    const ingress = gateway?.dockerRoutingInterface?.(nodeId);
    const member = await this.store.member(ticketId);
    if (
      member?.exit ||
      member?.services?.length ||
      member?.plannedTransport === "endpoint" ||
      member?.network.transport === "endpoint"
    )
      throw new Error("managed_network_transport_changed");
    if (!gateway) return undefined;
    if (!member?.network.shareable) return undefined;
    const access = member.network.access;
    if (
      member.state === "detached" ||
      member.network.state !== "open" ||
      !gateway.canRoute(access, nodeId) ||
      !matchesScope(access, await gateway.authorize(member.consumerId))
    )
      throw new Error("managed_network_access_changed");
    await this.store.pinRoute(ticketId);
    return ingress;
  }

  async attach(
    ticketId: string,
    nodeId: string,
    resources: readonly OwnedResource[],
    assertActive: () => Promise<void>,
  ): Promise<void> {
    const original = await this.store.member(ticketId);
    if (!original) {
      if (
        resources.some(
          (r) =>
            r.kind === "vm" &&
            (r.details?.projectEndpoint ||
              r.details?.guestProject !== undefined),
        )
      )
        throw Error("managed_guest_membership_missing");
      return;
    }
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
      const guests = resources.filter(
        (r) => r.kind === "vm" && r.ownership === "owned",
      );
      if (guests.length || member.endpoint?.guest) {
        const vm = guests[0],
          b = member.endpoint;
        const receipt = guestProjectReceiptSchema.safeParse(
          vm?.details?.projectEndpoint,
        );
        if (
          !vm ||
          guests.length !== 1 ||
          !matchesGuestProject(vm, ticketId, member.network.id) ||
          !b?.peerId ||
          b.guest !== (vm.details?.guestOs === "macos" ? "macos" : "linux") ||
          (b.guest === "macos" && (b.hyperv || !vm.details?.guestProject)) ||
          !b.keyRemoved ||
          b.workloadId !== vm.id ||
          b.nodeId !== nodeId ||
          b.generation !== vm.identity.generation ||
          b.allocationId !== vm.identity.allocationId ||
          member.state !== "attached" ||
          member.network.transport !== "endpoint" ||
          !gateway.endpoints ||
          !!b.hyperv !== (vm.details?.nativeVmId === vm.id) ||
          (b.hyperv && !vm.details?.guestProject) ||
          guestOrigin(gateway.endpoints, nodeId, vm) !== b.origin ||
          !gateway.nodes(access).includes(nodeId) ||
          member.network.endpointOrigin !==
            gateway.endpoints.managementOrigin ||
          !receipt.success ||
          b.origin !== receipt.data.origin ||
          b.hostname !== receipt.data.hostname ||
          receipt.data.proof.publicKey !== b.publicKey ||
          receipt.data.proof.address !== b.address ||
          receipt.data.proof.fqdn !== b.fqdn
        )
          throw Error("managed_guest_not_confirmed");
        await assertActive();
        await this.store.assertEndpointActive(member);
        if (b.guest === "macos" && gateway.endpoints.directory) {
          // Integrity audits run before and after VM recovery. The original
          // publication was committed only after the directory readback.
          if (b.publication) {
            if (
              b.publication.zoneId !== member.network.zone?.zoneId ||
              !b.publication.records.some(
                (record) =>
                  record.type === "A" &&
                  record.name === b.publication?.hostname &&
                  record.content === b.address,
              )
            )
              throw Error("managed_guest_not_confirmed");
            return;
          }
          await gateway.endpoints.directory.publish(member, this.store);
          await assertActive();
          const published = await this.store.member(ticketId);
          if (!published?.endpoint?.publication)
            throw Error("project_directory_unavailable");
          await this.store.assertEndpointActive(published);
        } else if (member.services?.length)
          throw Error("project_directory_unavailable");
        return;
      }
      if (
        member.plannedTransport &&
        member.plannedTransport !== (member.network.transport ?? "route")
      )
        throw new Error("managed_network_transport_changed");
      if (member.network.transport === "endpoint") {
        const workload = projectWorkload(resources);
        if (
          !member.endpoint?.peerId ||
          !member.endpoint.peerContainerId ||
          !workload ||
          workload.details?.projectPeerId !== member.endpoint.peerContainerId ||
          workload.id !== member.endpoint.workloadId ||
          workload.identity.allocationId !== member.endpoint.allocationId ||
          workload.identity.generation !== member.endpoint.generation ||
          member.state !== "attached" ||
          member.endpoint.nodeId !== nodeId ||
          !member.endpoint.keyRemoved ||
          !gateway.endpoints ||
          member.network.endpointOrigin !== gateway.endpoints.managementOrigin
        )
          throw new Error("managed_endpoint_not_confirmed");
        await assertActive();
        await this.store.assertEndpointActive(member);
        if (member.endpoint.isolated && gateway.endpoints.directory) {
          await gateway.endpoints.directory.publish(member, this.store);
          await assertActive();
          await this.store.assertEndpointActive(
            (await this.store.member(ticketId))!,
          );
        } else if (member.services?.length)
          throw Error("project_directory_unavailable");
        return;
      }
      if (member.exit) throw new Error("managed_exit_requires_endpoint");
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
      const id = await gateway.ensureNetwork(member.network, this.store);
      await this.store.bindNetwork(member.network.id, id);
      await assertActive();
      const route = await gateway.ensureRoute(
        { ...member.network, upstreamId: id },
        ticketId,
        address,
        this.store,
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
      if (member.state === "detached") return;
      if (member.endpoint) {
        if (!member.released) throw new Error("managed_endpoint_still_in_use");
        if (!this.gateway?.endpoints)
          throw new Error("managed_endpoint_cleanup_unavailable");
        if (member.endpoint.deviceRelay) this.deviceServices?.release(ticketId);
        await this.updateDevices(member.network);
        await this.gateway.endpoints.detach(member, this.store);
      } else if (member.state === "attaching" || member.state === "attached") {
        if (!this.gateway || !member.address)
          throw new Error("managed_network_cleanup_unavailable");
        await this.gateway.removeRoute(
          member.network,
          ticketId,
          member.address,
          member.routeId ?? undefined,
          this.store,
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

  private async updateDevices(n: ManagedNetwork) {
    const provider = this.gateway?.endpoints?.publications;
    if (!provider || !n.zone?.groupId || n.state !== "open") return;
    const desired: DeveloperBinding[] = [];
    const {
      active,
      uncertain,
      publications: members,
    } = await this.store.projectMembership(n.id);
    const owners = new Set([...active, ...uncertain]);
    for (const owner of [...owners].sort()) {
      const binding = provider.developers[owner];
      if (
        !binding ||
        !matchesScope(n.access, await this.gateway?.authorize(owner))
      )
        continue;
      const status = await this.store.developerStatus(binding.enrollmentId);
      if (
        (status === "online" && active.has(owner)) ||
        (status !== "removed" &&
          n.zone.assigned.some((old) => sameDevice(binding, old)))
      )
        desired.push(binding);
    }
    let zone = n.zone;
    if (
      zone.pending ||
      zone.uncertainPeers ||
      zone.assigned.length !== desired.length ||
      !desired.every((binding, i) => sameDevice(binding, zone.assigned[i]!))
    ) {
      await provider.devices(n, this.store, desired);
      if (!this.developerAccess) return;
      const current = await this.store.get(n.id);
      if (!current?.zone || current.zone.pending || current.state !== "open") {
        this.developerAccess.observe(n.id, [], []);
        return;
      }
      zone = current.zone;
    }
    this.developerAccess?.observe(n.id, zone.assigned, members);
  }

  async reconcile(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    await this.deviceServices?.reconcile();
    if (this.gateway?.endpoints?.publications) {
      for (const id of await this.store.developerProjects()) {
        if (signal?.aborted) return;
        await this.exclusive(id, async () => {
          const project = await this.store.get(id);
          if (project) await this.updateDevices(project);
        }).catch(() => undefined);
      }
    }
    for (const ticketId of await this.store.releasedEndpoints()) {
      if (signal?.aborted) return;
      await this.detach(ticketId).catch(() => undefined);
    }
    for (const candidate of await this.store.closing()) {
      if (signal?.aborted) return;
      await this.exclusive(candidate.id, async () => {
        const network = await this.store.get(candidate.id);
        if (network?.state === "closing") await this.remove(network);
      }).catch(() => undefined);
    }
  }

  private async remove(network: ManagedNetwork): Promise<void> {
    this.developerAccess?.observe(network.id, [], []);
    if (network.transport === "endpoint") {
      if (!this.gateway?.endpoints)
        throw new Error("managed_endpoint_cleanup_unavailable");
      await this.gateway.endpoints.close(network, this.store);
    } else if (network.upstreamId !== null || network.attempted.length) {
      if (!this.gateway) throw new Error("managed_network_cleanup_unavailable");
      await this.gateway.removeNetwork(network, this.store);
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
  // A partial group may contain only its gateway. Never turn that gateway,
  // or an arbitrary duplicate workload, into the ticket's published service.
  const workloads = natives.filter(
    ({ details }) =>
      details?.memberName === "workload" ||
      (natives.length === 1 && details?.memberName === undefined),
  );
  const resource = workloads.length === 1 ? workloads[0] : undefined;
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
