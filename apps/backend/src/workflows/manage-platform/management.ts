import type { ManagedNetworks } from "../manage-network/managed-networks.js";
import {
  AuthorizedCatalogSchema,
  ManagementOperationSchema,
  ManagementOverviewSchema,
  ManagementTicketPageSchema,
  type AdminInstallationViewSchema,
  type AdmissionUpdate,
  type AuthorizedCatalog,
  type CatalogNodeFacts,
  type MachineDependencyView,
  type ManagementDenyUpdate,
  type ManagementOperationFacts,
  type ManagementReadScope,
  type ManagementReadStore,
  type ManagementTicketQuery,
  type ManagementWriteStore,
} from "@hitchlet/contracts/admin";
import type { TicketView, WorkspaceTemplateSchema } from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { OperationRetryStore } from "@hitchlet/execution-contract";
import type { TicketApplication } from "@hitchlet/contracts/ticket-admission";
import { OperationRecovery } from "@hitchlet/execution-engine";
import { roleScopes } from "@hitchlet/access";
import { isNodeObservationFresh } from "@hitchlet/capacity";
import {
  managementDenyTightens,
  projectProfile,
  supportsGuestProject,
  validateManagementDenyRules,
} from "@hitchlet/resources/network";
import type { z } from "zod";

export type ManagementActor = {
  consumerId: string;
  role: "viewer" | "consumer" | "operator" | "admin";
  scopes: readonly string[];
};

type InstallationView = z.infer<typeof AdminInstallationViewSchema>;

interface ManagementDependencies {
  readonly reads: ManagementReadStore;
  readonly writes: ManagementWriteStore;
  readonly preview: TicketApplication["preview"];
  readonly managedNetworks?: Pick<
    ManagedNetworks,
    | "list"
    | "close"
    | "offersServices"
    | "guestNodes"
    | "hypervGuestNodes"
    | "macosGuestNodes"
  >;
  readonly workspaceTemplates?: (owner: string, authorizedNodes: readonly string[] | "all") => Promise<readonly z.output<typeof WorkspaceTemplateSchema>[]>;
  readonly ticket: (id: string) => Promise<TicketView | null>;
  readonly recovery: OperationRetryStore;
  readonly machines: () => Promise<readonly MachineDependencyView[]>;
  readonly installation: () => Promise<InstallationView | undefined>;
}

/** Builds administrative views from authoritative domain facts. */
export class ManagementService {
  constructor(
    private readonly dependencies: ManagementDependencies,
    private readonly now: () => number = Date.now,
  ) {}

  async catalog(
    consumerId: string,
    includeDeviceAccess = false,
    includeProjectCapabilities = true,
  ) {
    const { reads } = this.dependencies;
    const { authorization, quota } = await reads.scope(consumerId);
    const [artifacts, networks, storage, nodes, managedNetworks, workspaceTemplates] =
      await Promise.all([
        reads.versions(),
        reads.networkProfiles(),
        reads.storageProfiles(),
        reads.nodes(),
        this.dependencies.managedNetworks?.list(
          consumerId,
          includeDeviceAccess,
        ),
        this.dependencies.workspaceTemplates?.(
          consumerId,
          authorization.nodeIds,
        ),
      ]);
    const versions = new Map<string, AuthorizedCatalog["versions"][number]>();
    const macosArchitectures = new Set<CatalogNodeFacts["architecture"]>();
    for (const fact of artifacts) {
      if (
        !permits(authorization.imageIds, fact.imageId) ||
        (fact.ownerConsumerId !== null && fact.ownerConsumerId !== consumerId)
      )
        continue;
      const { id, imageId, imageName, version, platform } = fact;
      if (platform.kind === "vm" && platform.guestOs === "macos")
        macosArchitectures.add(platform.architecture);
      const existing = versions.get(id);
      if (existing) {
        existing.architectures.push(platform.architecture);
        existing.platforms.push(platform);
      } else {
        versions.set(id, {
          id,
          imageId,
          imageName,
          version,
          architectures: [platform.architecture],
          platforms: [platform],
        });
      }
    }
    const observedAtMs = this.now();
    const gateway = managedNetworks && this.dependencies.managedNetworks;
    const tart = new Set(gateway?.guestNodes?.());
    const hyperv = new Set(gateway?.hypervGuestNodes?.());
    const authorizedNodes = nodes.filter((node) =>
      permits(authorization.nodeIds, node.id),
    );
    const linuxVmNetworkNodes = authorizedNodes
      .filter(
        (node) =>
          node.admission === "enabled" &&
          supportsGuestProject(
            node.provider,
            node.architecture,
            tart.has(node.id),
            hyperv.has(node.id),
          ),
      )
      .map((node) => node.id);
    const macosHosts = new Set(
      includeProjectCapabilities ? gateway?.macosGuestNodes?.() : [],
    );
    const macosVmNetworkNodes = !macosHosts.size
      ? []
      : authorizedNodes
          .filter(
            (node) =>
              node.admission === "enabled" &&
              macosArchitectures.has(node.architecture) &&
              supportsGuestProject(
                node.provider,
                node.architecture,
                macosHosts.has(node.id),
                false,
              ),
          )
          .map((node) => node.id);
    const macosServices =
      macosVmNetworkNodes.length > 0 &&
      gateway?.offersServices?.(
        (id) => macosVmNetworkNodes.includes(id),
        "macos",
      );
    const containers = new Set(
      authorizedNodes
        .filter(
          (node) => node.admission === "enabled" && node.provider === "docker",
        )
        .map((node) => node.id),
    );
    const projectServices = gateway?.offersServices?.(
      (id) => containers.has(id),
      "container",
    );
    const authorizedProfiles = networks.filter((profile) =>
      permits(authorization.networkProfileIds, profile.id),
    );
    const defaultProfile =
      includeProjectCapabilities && authorizedProfiles.length
        ? authorizedProfiles.reduce((a, b) =>
            a.defaultOrder < b.defaultOrder ? a : b,
          )
        : undefined;
    return AuthorizedCatalogSchema.parse({
      observedAtMs,
      quota,
      versions: [...versions.values()],
      ...(defaultProfile && { defaultNetworkProfileId: defaultProfile.id }),
      networks: authorizedProfiles.map(
        ({ policy, defaultOrder: _order, ...profile }) => {
          if (!includeProjectCapabilities || !gateway) return profile;
          const capability = projectProfile(policy);
          return {
            ...profile,
            project: {
              services: !!projectServices && capability.services,
              linuxVm: linuxVmNetworkNodes.length > 0 && capability.linuxVm,
              ...(macosVmNetworkNodes.length > 0 &&
                capability.macosVm && {
                  macosVm: {
                    services: !!macosServices && capability.macosServices,
                  },
                }),
              designatedExit: capability.designatedExit,
            },
          };
        },
      ),
      ...(managedNetworks === undefined ? {} : { managedNetworks }),
      ...(linuxVmNetworkNodes.length ? { linuxVmNetworkNodes } : {}),
      ...(macosVmNetworkNodes.length ? { macosVmNetworkNodes } : {}),
      ...(projectServices && { projectServices: true }),
      ...(workspaceTemplates === undefined ? {} : { workspaceTemplates }),
      storage: storage.filter((profile) =>
        permits(authorization.storageProfileIds, profile.id),
      ),
      nodes: authorizedNodes.map((node) => {
        const {
          provider: _provider,
          observedAtMs: _time,
          observedHealth: _health,
          ...visible
        } = node;
        return { ...visible, health: nodeHealth(node, observedAtMs) };
      }),
    });
  }

  async closeManagedNetwork(consumerId: string, id: string): Promise<void> {
    if (!this.dependencies.managedNetworks)
      throw new ApplicationError("not_found");
    await this.dependencies.managedNetworks.close(consumerId, id);
  }

  feasibility(consumerId: string, body: unknown) {
    return this.dependencies.preview(consumerId, body);
  }

  private fullAdmin(actor: ManagementActor): boolean {
    const expected = roleScopes("admin");
    return (
      actor.role === "admin" &&
      actor.scopes.length === expected.length &&
      expected.every((scope) => actor.scopes.includes(scope))
    );
  }

  private async readScope(
    actor: ManagementActor,
  ): Promise<ManagementReadScope> {
    return this.fullAdmin(actor)
      ? null
      : (await this.dependencies.reads.scope(actor.consumerId)).authorization;
  }

  async authorize(actor: ManagementActor, ticketId: string): Promise<void> {
    const scope = await this.readScope(actor);
    if (!(await this.dependencies.reads.visibleTicket(ticketId, scope)))
      throw new ApplicationError("not_found");
  }

  async ticketsPage(
    actor: ManagementActor,
    query: ManagementTicketQuery & { limit: number },
  ) {
    const scope = await this.readScope(actor);
    const ids = await this.dependencies.reads.ticketIds(scope, {
      ...query,
      limit: query.limit + 1,
    });
    const page = ids.slice(0, query.limit);
    const items: TicketView[] = [];
    for (const id of page) {
      const ticket = await this.dependencies.ticket(id);
      if (ticket) items.push(ticket);
    }
    return ManagementTicketPageSchema.parse({
      observedAtMs: this.now(),
      items,
      nextCursor: ids.length > query.limit ? (page.at(-1) ?? null) : null,
    });
  }

  async ticket(actor: ManagementActor, id: string) {
    await this.authorize(actor, id);
    const ticket = await this.dependencies.ticket(id);
    if (!ticket) throw new ApplicationError("not_found");
    return ticket;
  }

  async operations(actor: ManagementActor, ticketId?: string, limit = 200) {
    if (ticketId) await this.authorize(actor, ticketId);
    const scope = await this.readScope(actor);
    return (
      await this.dependencies.reads.operations(scope, ticketId, limit)
    ).map(operationView);
  }

  async operationById(actor: ManagementActor, id: string) {
    const scope = await this.readScope(actor);
    const row = await this.dependencies.reads.operation(scope, id);
    if (!row) throw new ApplicationError("not_found");
    return operationView(row);
  }

  async timeline(actor: ManagementActor, id: string) {
    await this.authorize(actor, id);
    const scope = await this.readScope(actor);
    const [operations, events] = await Promise.all([
      this.dependencies.reads.operations(scope, id, 200),
      this.dependencies.reads.events(id),
    ]);
    return { operations: operations.map(operationView), events };
  }

  async retry(
    actor: ManagementActor,
    id: string,
    input: { expectedVersion: number; reason: string },
    requestId: string,
  ) {
    const operation = await this.operationById(actor, id);
    if (!operation.retryable || operation.version !== input.expectedVersion)
      throw new ApplicationError("conflict");
    const retried: boolean = await OperationRecovery.retry(
      this.dependencies.recovery,
      id,
      input.reason,
      this.now(),
      input.expectedVersion,
      { actorId: actor.consumerId, requestId },
    );
    if (!retried) throw new ApplicationError("conflict");
    return this.operationById(actor, id);
  }

  async authorizeAdmission(
    actor: ManagementActor,
    kind: "nodes" | "machines",
    id: string,
  ) {
    const scope = await this.readScope(actor);
    if (scope === null) return;
    const ids =
      kind === "nodes"
        ? [id]
        : (await this.dependencies.reads.nodes())
            .filter((node) => node.machineId === id)
            .map((node) => node.id);
    if (!ids.length || ids.some((nodeId) => !permits(scope.nodeIds, nodeId)))
      throw new ApplicationError("not_found");
  }

  async authorizeCache(
    actor: ManagementActor,
    nodeId: string,
    artifactId: string,
  ) {
    const scope = await this.readScope(actor);
    if (scope === null) return;
    const imageId = await this.dependencies.reads.artifactImageId(artifactId);
    if (
      !permits(scope.nodeIds, nodeId) ||
      imageId === undefined ||
      !permits(scope.imageIds, imageId)
    )
      throw new ApplicationError("not_found");
  }

  async admission(
    actor: ManagementActor,
    kind: "nodes" | "machines",
    id: string,
    input: AdmissionUpdate,
    requestId: string,
  ) {
    await this.authorizeAdmission(actor, kind, id);
    return this.dependencies.writes.admission(
      kind,
      id,
      input,
      actor.consumerId,
      requestId,
    );
  }
  consumers() {
    return this.dependencies.writes.consumers();
  }
  saveConsumer(...args: Parameters<ManagementWriteStore["saveConsumer"]>) {
    return this.dependencies.writes.saveConsumer(...args);
  }
  policies() {
    return this.dependencies.writes.policies();
  }
  savePolicy(...args: Parameters<ManagementWriteStore["savePolicy"]>) {
    return this.dependencies.writes.savePolicy(...args);
  }
  retire(...args: Parameters<ManagementWriteStore["retire"]>) {
    return this.dependencies.writes.retire(...args);
  }
  async updateNetworkDeny(
    input: ManagementDenyUpdate,
    actor: string,
    requestId: string,
  ) {
    validateManagementDenyRules(input.rules);
    const baseline = await this.dependencies.reads.managementDenyBaseline(
      input.expectedRevisionId,
    );
    const tightening = managementDenyTightens(baseline.rules, input.rules);
    await this.dependencies.writes.commitNetworkDeny({
      input,
      previousRevision: baseline.revision,
      tightening,
      actor,
      requestId,
    });
    return this.dependencies.installation();
  }
  async overview(actor: ManagementActor) {
    const scope = await this.readScope(actor);
    const { reads } = this.dependencies;
    const [counts, nodeFacts, machineFacts] = await Promise.all([
      reads.overviewCounts(scope, actor.consumerId),
      reads.nodes(),
      this.dependencies.machines(),
    ]);
    const phases: Record<string, number> = {};
    let cleanupBlocked = 0;
    for (const row of counts.phases) {
      phases[row.phase] = row.count;
      cleanupBlocked += row.cleanupBlocked;
    }
    const observedAtMs = this.now();
    const nodeScope = scope?.nodeIds ?? "all";
    const observations = new Map(
      nodeFacts.map((node) => [node.id, nodeHealth(node, observedAtMs)]),
    );
    const machines = machineFacts
      .filter(
        (machine) =>
          scope === null ||
          (machine.nodes.length > 0 &&
            machine.nodes.every((node) => permits(nodeScope, node.id))),
      )
      .map((machine) => ({
        id: machine.machineId,
        name: machine.name,
        admission: machine.admission,
        observedPower:
          machine.dependencyTree.find((node) => node.kind === "machine")?.status
            ?.phase ?? "unknown",
        humanPresence: machine.humanPresence,
        capacity: machine.capacity,
        claimed: machine.physicalUsage,
        systemReserve: machine.systemReserve,
        nodes: machine.nodes.map((node) => ({
          id: node.id,
          name: node.name,
          admission: node.admission,
          health: observations.get(node.id) ?? "unknown",
          available: node.available,
          canAdmit: node.canAdmit,
          reasons: node.disabledReasons,
        })),
      }));
    return ManagementOverviewSchema.parse({
      observedAtMs,
      phases,
      cleanupBlocked,
      unknownOperations: counts.unknownOperations,
      machines,
      initialization: counts.initialization,
    });
  }
}

function permits(scope: "all" | readonly string[], id: string): boolean {
  return scope === "all" || scope.includes(id);
}

function nodeHealth(node: CatalogNodeFacts, now: number): string {
  return isNodeObservationFresh(node.observedAtMs, now)
    ? node.observedHealth
    : "unknown";
}

function operationView({
  executionMode,
  ...operation
}: ManagementOperationFacts) {
  return ManagementOperationSchema.parse({
    ...operation,
    retryable: OperationRecovery.canRetry(
      operation.kind,
      operation.state,
      executionMode,
    ),
  });
}
