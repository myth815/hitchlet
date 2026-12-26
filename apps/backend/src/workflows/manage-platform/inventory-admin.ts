import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { fitsObservedHostBudget } from "@hitchlet/capacity";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  InventoryNodeRegistration,
  InventoryTartQualification,
  validAttestedCapability,
  dockerCapabilityMatches,
  validHyperVAttestedCapability,
  type CreateImageVersionInput,
  type CreateMachineCommand,
  type CreateProfileInput,
  type DockerFactsForRevision,
  type DockerNodeAttestationCommand,
  type DockerObservationSnapshot,
  type HyperVAdministrationStore,
  type HyperVFactsForRevision,
  type HyperVNodeRuntimeConfigCommand,
  type HyperVObservationSnapshot,
  type ImageAdministrationReadStore,
  type ImageCacheReadStore,
  type ImageCacheTarget,
  type ImageDraftAdministrationStore,
  type ImagePublishingActions,
  type ImageValidationActions,
  type ImageValidationScheduleReceipt,
  type MachineBudgetCommand,
  type MachineInventoryStore,
  type NewProfileRevisionInput,
  type NodeInventoryStore,
  type NodeRuntimeConfigCommand,
  type ProfileRevocationJournal,
  type ProfileRevocationStore,
  type ProfileStore,
  type ProviderConnectionStore,
  type RegisterInventoryNode,
  type TartFactsForRevision,
  type TartNodeRuntimeConfigCommand,
  type TartObservationSnapshot,
} from "@hitchlet/inventory";
import {
  DockerRequestError,
  failureCategory,
} from "@hitchlet/provider-docker/errors";
import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import { tartTemplateProofMatches } from "@hitchlet/provider-tart";
import {
  MachineResourcesSchema,
  type DirectDockerEvidence,
  type EngineStorageBacking,
  type EngineStorageRevision,
  type EngineStorageUpdate,
  type ImageDraftInput,
  type DraftArtifactInput,
  type MachineUsageMode,
  type NodeCapabilityAttestationInput,
  type ProfileGrantRevokeRequest,
} from "@hitchlet/contracts/admin";
import type {
  HyperVRuntimeFacts,
  ImageValidationRequest,
} from "@hitchlet/contracts/internal";
import { NativeConnectionService } from "./provider-connections.js";

/** Cohesive business dependencies used by the administrator workflow. */
export interface AdminServiceDependencies {
  readonly machines: MachineInventoryStore;
  readonly nodes: NodeInventoryStore;
  readonly hyperV: HyperVAdministrationStore;
  readonly profiles: ProfileStore;
  readonly profileRevocations: ProfileRevocationStore;
  readonly connections: ProviderConnectionStore;
  readonly images: ImageDraftAdministrationStore;
  readonly imageReads: ImageAdministrationReadStore;
  readonly imageCacheReads: ImageCacheReadStore;
  readonly validations: ImageValidationActions;
  readonly publishing: ImagePublishingActions;
  readonly now?: (() => number) | undefined;
  readonly readSecret?: ((versionRef: string) => Promise<string>) | undefined;
  readonly tartFactsForRevision?: TartFactsForRevision | undefined;
  readonly hyperVFactsForRevision?: HyperVFactsForRevision | undefined;
  readonly dockerFactsForRevision?: DockerFactsForRevision | undefined;
  readonly dockerStorageAt?: (
    target: NonNullable<
      Awaited<ReturnType<NodeInventoryStore["engineStorageTarget"]>>
    >,
    location: Pick<EngineStorageRevision, "kind" | "path">,
  ) => Promise<EngineStorageBacking | undefined>;
}

/** Admin use-case facade: transport handlers call these cohesive persistence workflows. */
export class AdminService {
  private readonly now: () => number;
  private readonly readSecret:
    | ((versionRef: string) => Promise<string>)
    | undefined;
  private readonly tartFactsForRevision: TartFactsForRevision | undefined;
  private readonly hyperVFactsForRevision: HyperVFactsForRevision | undefined;
  private readonly dockerFactsForRevision: DockerFactsForRevision | undefined;
  private readonly tartQualification = new InventoryTartQualification(
    tartTemplateProofMatches,
    fitsObservedHostBudget,
  );
  private readonly nodeRegistration: InventoryNodeRegistration;
  private readonly connectionUseCases: NativeConnectionService;

  constructor(private readonly dependencies: AdminServiceDependencies) {
    this.now = dependencies.now ?? Date.now;
    this.readSecret = dependencies.readSecret;
    this.tartFactsForRevision = dependencies.tartFactsForRevision;
    this.hyperVFactsForRevision = dependencies.hyperVFactsForRevision;
    this.dockerFactsForRevision = dependencies.dockerFactsForRevision;
    this.nodeRegistration = new InventoryNodeRegistration(
      dependencies.nodes,
      fitsObservedHostBudget,
      this.now,
      randomUUID,
    );
    this.connectionUseCases = new NativeConnectionService(
      dependencies.connections,
      dependencies.tartFactsForRevision,
      dependencies.hyperVFactsForRevision,
    );
  }
  discoverTart(input: Parameters<NativeConnectionService["discoverTart"]>[0]) {
    return this.connectionUseCases.discoverTart(input);
  }
  discoverHyperV(
    input: Parameters<NativeConnectionService["discoverHyperV"]>[0],
  ) {
    return this.connectionUseCases.discoverHyperV(input);
  }
  async configureHyperVNodeRuntime(input: HyperVNodeRuntimeConfigCommand) {
    const agent = input.config.runtimeAgent;
    if (agent) {
      if (!this.readSecret) throw Error("Encrypted secret store required");
      for (const key of [
        "tokenSecretRef",
        "caSecretRef",
        "clientCertSecretRef",
        "clientKeySecretRef",
      ] as const)
        await this.readSecret(agent[key]);
    }
    return this.dependencies.hyperV.configureRuntime(input);
  }
  async attestHyperVNodeCapabilities(
    input: {
      nodeId: string;
      expectedVersion: number;
      operatorId: string;
      requestId: string;
    } & Extract<NodeCapabilityAttestationInput, { backendKind: "hyperv" }>,
  ) {
    const target = await this.dependencies.hyperV.attestationTarget(
      input.nodeId,
    );
    if (
      !target ||
      target.nodeVersion !== input.expectedVersion ||
      !this.hyperVFactsForRevision
    )
      throw Error("Hyper-V attestation target unavailable");
    const facts = await this.hyperVFactsForRevision({
      installationId: target.installationId,
      runtimeIdentityId: target.runtimeIdentityId,
      connectionRevisionId: target.connectionRevisionId,
      nodeId: input.nodeId,
      config: target.config,
    });
    return this.dependencies.hyperV.attestCapabilities({
      ...input,
      networkProfileRevisionIds: input.networkProfileRevisionIds ?? [],
      facts,
      expectedConnectionRevisionId: target.connectionRevisionId,
    });
  }
  listConnections() {
    return this.dependencies.connections.listConnections();
  }
  retryDiscovery(operationId: string) {
    return this.connectionUseCases.retryDiscovery(operationId);
  }
  discoveryReceipt(operationId: string) {
    return this.connectionUseCases.discoveryReceipt(operationId);
  }
  createMachine(input: CreateMachineCommand) {
    return this.dependencies.machines.createMachine(input);
  }
  renameMachine(machineId: string, name: string) {
    return this.dependencies.machines.renameMachine(machineId, name);
  }
  setMachineUsageMode(machineId: string, usageMode: MachineUsageMode) {
    return this.dependencies.machines.setMachineUsageMode(machineId, usageMode);
  }
  registerNode(input: RegisterInventoryNode) {
    return this.nodeRegistration.register(input);
  }
  async configureEngineStorage(
    nodeId: string,
    change: EngineStorageUpdate,
    actor: string,
    requestId: string,
  ) {
    const target = await this.dependencies.nodes.engineStorageTarget(nodeId);
    if (!target) throw new ApplicationError("not_found");

    const normalize =
      target.backendKind === "hyperv"
        ? (path: string) =>
            win32
              .normalize(path)
              .replace(/[\\]+$/u, "")
              .toLowerCase()
        : (path: string) => posix.normalize(path).replace(/\/+$/u, "");
    let root: string | undefined;
    let backing: EngineStorageBacking | undefined;
    try {
      switch (target.backendKind) {
        case "docker":
          backing = await this.dependencies
            .dockerStorageAt?.(target, {
              kind: change.kind,
              path: change.path,
            })
            .catch(() => undefined);
          root =
            backing?.path ??
            (await this.dockerFactsForRevision?.(target.connectionRevisionId))
              ?.storageRoot;
          break;
        case "hyperv": {
          const facts = await this.hyperVFactsForRevision?.({
            ...target,
            storagePath: win32.normalize(change.path),
          });
          backing = facts?.storageLocation;
          if (backing && backing.kind !== change.kind)
            throw new ApplicationError("environment_unsupported");
          root = backing?.path ?? facts?.storageRoot;
          break;
        }
        case "tart": {
          if (change.kind !== "local")
            throw new ApplicationError("environment_unsupported");
          const facts = await this.tartFactsForRevision?.({
            ...target,
            storagePath: posix.normalize(change.path),
          });
          backing = facts?.storageLocation;
          root = backing?.path ?? facts?.storageRoot;
          break;
        }
      }
    } catch {
      throw new ApplicationError("environment_unsupported");
    }

    if (!root || normalize(root) !== normalize(change.path))
      throw new ApplicationError("environment_unsupported");
    return this.dependencies.nodes.configureEngineStorage(
      target,
      {
        ...change,
        path: root,
        ...(backing ? { backingId: backing.backingId } : {}),
      },
      actor,
      requestId,
    );
  }

  async configureNodeRuntime(input: NodeRuntimeConfigCommand) {
    const refs = input.config.runtimeAgent as Record<string, unknown>;
    if (!this.connectionUseCases || typeof refs !== "object")
      throw new Error("Runtime Agent configuration unavailable");
    if (this.readSecret) {
      for (const key of [
        "tokenSecretRef",
        "caSecretRef",
        "clientCertSecretRef",
        "clientKeySecretRef",
      ]) {
        const ref = refs[key];
        if (typeof ref !== "string")
          throw new RangeError("Invalid Runtime Agent secret reference");
        await this.readSecret(ref);
      }
    } else
      throw new Error(
        "Encrypted secret store is required for Runtime Agent registration",
      );
    return this.dependencies.nodes.configureRuntime(input);
  }
  async configureTartNodeRuntime(input: TartNodeRuntimeConfigCommand) {
    if (!this.readSecret)
      throw new Error(
        "Encrypted secret store is required for Runtime Agent registration",
      );
    for (const key of [
      "tokenSecretRef",
      "caSecretRef",
      "clientCertSecretRef",
      "clientKeySecretRef",
    ] as const) {
      const ref = input.config.runtimeAgent[key];
      await this.readSecret(ref);
    }
    return this.dependencies.nodes.configureTartRuntime(input);
  }
  attestNodeCapabilities(input: DockerNodeAttestationCommand) {
    return this.dependencies.nodes.attestCapabilities(input);
  }
  async attestTartNodeCapabilities(
    input: {
      nodeId: string;
      expectedVersion: number;
      operatorId: string;
      requestId: string;
    } & Extract<NodeCapabilityAttestationInput, { backendKind: "tart" }>,
  ) {
    const target = await this.dependencies.nodes.tartAttestationTarget(
      input.nodeId,
    );
    if (!target || target.nodeVersion !== input.expectedVersion)
      throw new Error("Tart node registration or connection revision changed");
    if (!this.tartFactsForRevision)
      throw new Error("Authenticated Tart Runtime facts probe is unavailable");
    const facts = await this.tartFactsForRevision({
      installationId: target.installationId,
      runtimeIdentityId: target.runtimeIdentityId,
      connectionRevisionId: target.connectionRevisionId,
      nodeId: input.nodeId,
      config: target.config,
    });
    const current = await this.dependencies.nodes.readTartQualificationTarget(
      input.nodeId,
      input.networkProfileRevisionIds ?? [],
    );
    if (
      !current ||
      current.nodeVersion !== target.nodeVersion ||
      current.connectionRevisionId !== target.connectionRevisionId
    )
      throw new Error("Tart node registration or connection revision changed");
    const decision = this.tartQualification.qualify(
      input,
      current,
      facts,
      this.now(),
    );
    return this.dependencies.nodes.commitTartQualification(
      input,
      current,
      decision,
    );
  }
  async refreshDockerObservations() {
    const checkedAt = this.now();
    // Each refresh batch is capped in the store and probes those nodes in
    // parallel. The Docker probe has a 10-second network bound, so an
    // independent scheduler can refresh a bounded set without being held
    // behind a long-running allocation operation.
    const snapshots = await this.dependencies.nodes.dueDockerObservations(
      checkedAt,
      45_000,
      16,
    );
    const settled = await Promise.allSettled(
      snapshots.map(async (snapshot) => {
        let capabilities: Record<string, unknown> | undefined;
        try {
          const parsed: unknown = JSON.parse(snapshot.capabilitiesJson);
          if (isRecord(parsed)) capabilities = parsed;
        } catch {
          // An invalid stored capability document cannot be renewed by observation.
        }
        if (!capabilities || !validAttestedCapability(capabilities)) {
          if (
            await this.dependencies.nodes.recordDockerObservation(
              snapshot,
              "degraded",
              undefined,
              {
                provider: "docker",
                stage: "node_probe",
                category: "evidence_missing",
              },
            )
          )
            return "unhealthy" as const;
          return "unchanged" as const;
        }
        let phase: "credential" | "probe" | "match" = "credential";
        try {
          if (
            !["ssh:", "device:"].includes(
              new URL(snapshot.endpointUrl).protocol,
            ) ||
            !this.dockerFactsForRevision
          )
            throw new Error("Docker connection resolver is unavailable");
          phase = "probe";
          const evidence = await this.dockerFactsForRevision(
            snapshot.revisionId,
          );
          phase = "match";
          assertObservationMatches(snapshot, capabilities, evidence);
        } catch (error) {
          if (
            await this.dependencies.nodes.recordDockerObservation(
              snapshot,
              "degraded",
              undefined,
              error instanceof DockerRequestError
                ? error.diagnostic
                : {
                    provider: "docker",
                    stage: "node_probe",
                    category:
                      phase === "credential"
                        ? "credential_unavailable"
                        : phase === "match"
                          ? "configuration_mismatch"
                          : failureCategory(error, "transport_error"),
                  },
            )
          )
            return "unhealthy" as const;
          return "unchanged" as const;
        }
        return (await this.dependencies.nodes.recordDockerObservation(
          snapshot,
          "healthy",
          checkedAt,
        ))
          ? ("refreshed" as const)
          : ("unchanged" as const);
      }),
    );
    const failure = settled.find(
      (item): item is PromiseRejectedResult => item.status === "rejected",
    );
    if (failure) throw failure.reason;
    const outcomes = settled.map((item) => {
      if (item.status !== "fulfilled")
        throw new Error("Docker observation result did not settle");
      return item.value;
    });
    return {
      checked: snapshots.length,
      refreshed: outcomes.filter((value) => value === "refreshed").length,
      unhealthy: outcomes.filter((value) => value === "unhealthy").length,
      expired: 0, // Docker qualifications are configuration-bound, not time leases.
    };
  }
  async refreshTartObservations() {
    const checkedAt = this.now();
    const snapshots = await this.dependencies.nodes.dueTartObservations(
      checkedAt,
      45_000,
      16,
    );
    const settled = await Promise.allSettled(
      snapshots.map(async (snapshot) => {
        const eligibility = this.tartQualification.observeEligibility(
          snapshot.capability,
          checkedAt,
        );
        if (eligibility.outcome !== "eligible") {
          const health =
            eligibility.outcome === "expired" ? "unknown" : "degraded";
          if (
            await this.dependencies.nodes.recordTartObservation(
              snapshot,
              health,
            )
          )
            return eligibility.outcome;
          return "unchanged" as const;
        }
        let healthy: boolean;
        try {
          if (!this.tartFactsForRevision)
            throw new Error(
              "Authenticated Tart Runtime facts probe is unavailable",
            );
          const parsedConfig: unknown = JSON.parse(snapshot.configJson);
          if (!isRecord(parsedConfig))
            throw new Error("Tart Node config is invalid");
          const facts = await this.tartFactsForRevision({
            installationId: snapshot.installationId,
            runtimeIdentityId: snapshot.runtimeIdentityId,
            connectionRevisionId: snapshot.currentRevisionId,
            nodeId: snapshot.nodeId,
            config: parsedConfig,
          });
          healthy = this.tartQualification.acceptsObservation(
            {
              connectionRevisionId: snapshot.revisionId,
              namespaceId: snapshot.nativeNamespaceId,
              hostOs: snapshot.hostOs,
              architecture: snapshot.architecture,
              capacity: {
                cpuMillis: snapshot.cpuMillis,
                memoryMiB: snapshot.memoryMiB,
              },
            },
            eligibility.capability,
            facts,
          );
        } catch {
          healthy = false;
        }
        const recorded: boolean =
          await this.dependencies.nodes.recordTartObservation(
            snapshot,
            healthy ? "healthy" : "degraded",
            healthy ? checkedAt : undefined,
          );
        if (!recorded) return "unchanged" as const;
        return healthy ? ("refreshed" as const) : ("unhealthy" as const);
      }),
    );
    const failure = settled.find(
      (item): item is PromiseRejectedResult => item.status === "rejected",
    );
    if (failure) throw failure.reason;
    const outcomes = settled.map((item) => {
      if (item.status !== "fulfilled")
        throw new Error("Tart observation result did not settle");
      return item.value;
    });
    return {
      checked: snapshots.length,
      refreshed: outcomes.filter((value) => value === "refreshed").length,
      unhealthy: outcomes.filter((value) => value === "unhealthy").length,
      expired: outcomes.filter((value) => value === "expired").length,
    };
  }
  async refreshHyperVObservations() {
    const checkedAt = this.now();
    const snapshots = await this.dependencies.hyperV.dueObservations(
      checkedAt,
      45_000,
      16,
    );
    const settled = await Promise.allSettled(
      snapshots.map(async (snapshot) => {
        let capabilities: Record<string, unknown> | undefined;
        try {
          const parsed: unknown = JSON.parse(snapshot.capabilitiesJson);
          if (isRecord(parsed)) capabilities = parsed;
        } catch {
          // Invalid stored qualification is not refreshed by live observation.
        }
        if (
          !capabilities ||
          !validHyperVAttestedCapability(capabilities, checkedAt)
        ) {
          const expired =
            !capabilities || capabilityExpired(capabilities, checkedAt);
          if (
            await this.dependencies.hyperV.recordObservation(
              snapshot,
              expired ? "unknown" : "degraded",
            )
          )
            return expired ? ("expired" as const) : ("unhealthy" as const);
          return "unchanged" as const;
        }
        let toolDiskCache: NonNullable<HyperVRuntimeFacts["toolDiskCache"]>;
        try {
          if (!this.hyperVFactsForRevision)
            throw new Error(
              "Authenticated Hyper-V Runtime facts probe is unavailable",
            );
          const parsedConfig: unknown = JSON.parse(snapshot.configJson);
          if (!isRecord(parsedConfig))
            throw new Error("Hyper-V Node config is invalid");
          const facts = await this.hyperVFactsForRevision({
            installationId: snapshot.installationId,
            runtimeIdentityId: snapshot.runtimeIdentityId,
            connectionRevisionId: snapshot.currentRevisionId,
            nodeId: snapshot.nodeId,
            config: parsedConfig,
          });
          assertHyperVObservationMatches(snapshot, capabilities, facts);
          toolDiskCache = facts.toolDiskCache ?? {
            digests: [],
            readOnlyShare: false,
          };
        } catch {
          if (
            await this.dependencies.hyperV.recordObservation(
              snapshot,
              "degraded",
            )
          )
            return "unhealthy" as const;
          return "unchanged" as const;
        }
        return (await this.dependencies.hyperV.recordObservation(
          snapshot,
          "healthy",
          checkedAt,
          toolDiskCache,
        ))
          ? ("refreshed" as const)
          : ("unchanged" as const);
      }),
    );
    const failure = settled.find(
      (item): item is PromiseRejectedResult => item.status === "rejected",
    );
    if (failure) throw failure.reason;
    const outcomes = settled.map((item) => {
      if (item.status !== "fulfilled")
        throw new Error("Hyper-V observation result did not settle");
      return item.value;
    });
    return {
      checked: snapshots.length,
      refreshed: outcomes.filter((value) => value === "refreshed").length,
      unhealthy: outcomes.filter((value) => value === "unhealthy").length,
      expired: outcomes.filter((value) => value === "expired").length,
    };
  }
  listNodes() {
    return this.dependencies.nodes.listNodes();
  }
  machineDependencies() {
    return this.dependencies.machines.listMachineDependencies();
  }
  updateBudget(input: MachineBudgetCommand) {
    return this.dependencies.machines.updateBudget(input);
  }
  getInstallation() {
    return this.dependencies.machines.getInstallation();
  }
  profileRevisions(kind: "network" | "storage", profileId: string) {
    return this.dependencies.profileRevocations.revisions(kind, profileId);
  }
  previewGrantRevocation(input: ProfileGrantRevokeRequest) {
    return this.dependencies.profileRevocations.preview(input);
  }
  revokeGrants(
    input: ProfileGrantRevokeRequest,
    actorId: string,
    requestId: string,
    journal?: ProfileRevocationJournal | undefined,
  ) {
    return this.dependencies.profileRevocations.revoke(
      input,
      actorId,
      requestId,
      journal,
    );
  }
  createProfile(kind: "network" | "storage", input: CreateProfileInput) {
    return this.dependencies.profiles.createProfile(kind, input);
  }
  newProfileRevision(
    kind: "network" | "storage",
    id: string,
    expectedVersion: number,
    input: NewProfileRevisionInput,
  ) {
    return this.dependencies.profiles.newProfileRevision(
      kind,
      id,
      expectedVersion,
      input,
    );
  }
  listProfiles(kind: "network" | "storage") {
    return this.dependencies.profiles.listProfiles(kind);
  }
  createDraft(input: ImageDraftInput) {
    return this.dependencies.images.createDraft(input);
  }
  createVersion(input: CreateImageVersionInput) {
    return this.dependencies.images.createVersion(input);
  }
  addDraftArtifact(versionId: string, input: DraftArtifactInput) {
    return this.dependencies.images.addDraftArtifact(versionId, input);
  }
  scheduleValidation(
    input: ImageValidationRequest & { versionId: string; requestedBy: string },
  ): Promise<ImageValidationScheduleReceipt> {
    return this.dependencies.validations.schedule(input);
  }
  async publishVersion(id: string, expected: number) {
    const result = await this.dependencies.publishing.publish(id, expected);
    if (!result) throw new ApplicationError("conflict");
    return result;
  }
  moveImageAlias(
    imageId: string,
    alias: string,
    versionId: string,
    expected: number,
  ) {
    return this.dependencies.publishing.moveAlias(
      imageId,
      alias,
      versionId,
      expected,
    );
  }
  cancelValidation(id: string) {
    return this.dependencies.validations.cancel(id);
  }
  getValidation(id: string) {
    return this.dependencies.validations.get(id);
  }
  getDraftVersion(id: string) {
    return this.dependencies.images.getDraftVersion(id);
  }
  listImageVersions() {
    return this.dependencies.imageReads.listImageVersions();
  }
  listValidationHistory(versionId: string) {
    return this.dependencies.imageReads.listValidationHistory(versionId);
  }
  listImageAliases(imageId: string) {
    return this.dependencies.imageReads.listImageAliases(imageId);
  }
  cacheOperationReceipt(nodeId: string, operationId: string) {
    return this.dependencies.imageCacheReads.operationReceipt(
      nodeId,
      operationId,
    );
  }
  async prewarmImageCache(input: ImageCacheTarget) {
    const template =
      await this.dependencies.imageCacheReads.hyperVTemplate(input);
    if (!template) return this.dependencies.images.prewarmImageCache(input);
    if (!this.hyperVFactsForRevision) return { state: "conflict" as const };
    const facts = await this.hyperVFactsForRevision(template.runtime);
    return hyperVTemplateProofMatches(facts, template)
      ? { state: "ready" as const, operationId: null }
      : { state: "conflict" as const };
  }
  planCacheEviction(input: ImageCacheTarget) {
    return this.dependencies.images.planCacheEviction(input);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capabilityExpired(capability: Record<string, unknown>, now: number) {
  if (typeof capability.expiresAt !== "string") return true;
  const expiry = Date.parse(capability.expiresAt);
  return !Number.isFinite(expiry) || expiry <= now;
}

function assertObservationMatches(
  snapshot: DockerObservationSnapshot,
  capability: Record<string, unknown>,
  evidence: DirectDockerEvidence,
) {
  const capacity = MachineResourcesSchema.safeParse(capability.capacity);
  if (
    !capacity.success ||
    !dockerCapabilityMatches(capability, {
      connectionRevisionId: snapshot.revisionId,
      engineId: snapshot.engineId,
      architecture: snapshot.architecture,
      providerEvidence: evidence,
    }) ||
    evidence.engineId !== snapshot.engineId ||
    evidence.os !== "linux" ||
    evidence.architecture !== snapshot.architecture ||
    !fitsObservedHostBudget(capacity.data, evidence)
  )
    throw new Error("Live Docker observation does not match attested Node");
}

function assertHyperVObservationMatches(
  snapshot: HyperVObservationSnapshot,
  capability: Record<string, unknown>,
  facts: import("@hitchlet/contracts/internal").HyperVRuntimeFacts,
) {
  const guestOs = Array.isArray(capability.guestOs)
    ? capability.guestOs[0]
    : undefined;
  const capacity = capability.capacity;
  if (
    facts.nativeRuntimeNamespaceId !== snapshot.nativeNamespaceId ||
    facts.nativeRuntimeNamespaceId !== capability.nativeNamespaceId ||
    facts.hostOS !== "windows" ||
    snapshot.hostOs !== "windows" ||
    facts.hostArchitecture !== "AMD64" ||
    snapshot.architecture !== "amd64" ||
    facts.hyperVVersion !== capability.hyperVVersion ||
    capability.providerVersion !== `Hyper-V/${facts.hyperVVersion}` ||
    capability.connectionRevisionId !== snapshot.revisionId ||
    !isRecord(capacity) ||
    Number(capacity.cpuMillis) > (facts.hostCpuCount ?? 0) * 1000 ||
    Number(capacity.memoryMiB) >
      Math.floor((facts.hostMemoryBytes ?? 0) / 1024 ** 2) ||
    (guestOs !== "linux" && guestOs !== "windows") ||
    !hyperVTemplateProofMatches(facts, {
      nativeRuntimeNamespaceId: snapshot.nativeNamespaceId,
      artifactRef: String(capability.templateRef),
      digest: String(capability.templateDigest),
      architecture: String(capability.architecture),
      guestOs,
    })
  )
    throw new Error(
      "Live Hyper-V observation does not match the attested Node",
    );
}
