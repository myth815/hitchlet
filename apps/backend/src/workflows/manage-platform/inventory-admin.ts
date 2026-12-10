import { randomUUID } from "node:crypto";
import { fitsObservedHostBudget } from "@hitchlet/capacity";
import {
  InventoryHyperVQualification,
  InventoryTartQualification,
  InventoryNodeRegistration,
  type RegisterInventoryNode,
} from "@hitchlet/inventory";
import {
  DockerRequestError,
  failureCategory,
} from "@hitchlet/provider-docker/errors";
import { SQLiteHyperVAdminStore } from "@hitchlet/sqlite/inventory";
import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import { SQLiteProfileRevocationStore } from "@hitchlet/sqlite/administration";
import { ProfileGrantRevocationPolicy } from "@hitchlet/resources/profile-revocation";
import { ImagePublishingService } from "./image-publishing.js";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteImageValidationStore } from "@hitchlet/sqlite/images";
import { SQLiteMachineNodeStore } from "@hitchlet/sqlite/inventory";
import { SQLiteProfileStore } from "@hitchlet/sqlite/administration";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import { NativeConnectionService } from "./provider-connections.js";
import { ImageValidationService } from "@hitchlet/images";
import type { ImageValidationReceipt } from "@hitchlet/images";
import { SQLiteValidationStore } from "@hitchlet/sqlite/images";
import type { ImageValidationRequest } from "@hitchlet/contracts/internal";
import { SQLiteAdminReadStore } from "@hitchlet/sqlite/images";
import { SQLiteImageCacheStore } from "@hitchlet/sqlite/images";
import {
  validAttestedCapability,
  dockerCapabilityMatches,
  validHyperVAttestedCapability,
} from "@hitchlet/inventory";
import type { TartFactsForRevision } from "../../bootstrap/providers/runtime/runtime-credentials.js";
import type { ExecutionSelection } from "@hitchlet/execution-engine";
import type {
  NodeCapabilityAttestationInput,
  TartNodeRuntimeConfigInput,
} from "@hitchlet/contracts/admin";
import { tartTemplateProofMatches } from "@hitchlet/provider-tart";

type ObservationSnapshot = Awaited<
  ReturnType<SQLiteMachineNodeStore["dueDockerObservations"]>
>[number];

/** Admin use-case facade: transport handlers call these cohesive persistence workflows. */
export class AdminService {
  private readonly connections: SQLiteProviderConnectionStore;
  private readonly hyperv: SQLiteHyperVAdminStore;
  private readonly connectionUseCases: NativeConnectionService;
  private readonly inventory: SQLiteMachineNodeStore;
  private readonly tartQualification = new InventoryTartQualification(
    tartTemplateProofMatches,
    fitsObservedHostBudget,
  );
  private readonly nodeRegistration: InventoryNodeRegistration;
  private readonly revocations: SQLiteProfileRevocationStore;
  private readonly profiles: SQLiteProfileStore;
  private readonly images: SQLiteImageValidationStore;
  private readonly validations: ImageValidationService;
  private readonly publishing: ImagePublishingService;
  private readonly reads: SQLiteAdminReadStore;
  private readonly cacheReads: SQLiteImageCacheStore;

  constructor(
    db: Storage,
    private readonly now = Date.now,
    private readonly readSecret?: (versionRef: string) => Promise<string>,
    private readonly tartFactsForRevision?: TartFactsForRevision,
    enabledExecutionMode?: ExecutionSelection,
    private readonly hyperVFactsForRevision?: import("../../bootstrap/providers/runtime/runtime-credentials.js").HyperVFactsForRevision,
    private readonly dockerFactsForRevision?: (
      revisionId: string,
    ) => Promise<import("@hitchlet/contracts/admin").DirectDockerEvidence>,
  ) {
    this.hyperv = new SQLiteHyperVAdminStore(
      db,
      now,
      new InventoryHyperVQualification(hyperVTemplateProofMatches),
    );
    this.reads = new SQLiteAdminReadStore(db);
    this.cacheReads = new SQLiteImageCacheStore(db, now);
    this.publishing = new ImagePublishingService(
      db,
      now,
      tartFactsForRevision,
      hyperVFactsForRevision,
      dockerFactsForRevision,
    );
    this.connections = new SQLiteProviderConnectionStore(db, now);
    this.connectionUseCases = new NativeConnectionService(
      this.connections,
      tartFactsForRevision,
      hyperVFactsForRevision,
    );
    this.inventory = new SQLiteMachineNodeStore(db, now);
    this.nodeRegistration = new InventoryNodeRegistration(
      this.inventory,
      fitsObservedHostBudget,
      now,
      randomUUID,
    );
    this.revocations = new SQLiteProfileRevocationStore(
      db,
      now,
      new ProfileGrantRevocationPolicy(),
    );
    this.profiles = new SQLiteProfileStore(db, now);
    this.images = new SQLiteImageValidationStore(db, now);
    this.validations = new ImageValidationService(
      new SQLiteValidationStore(db, now),
      now,
      tartFactsForRevision,
      enabledExecutionMode,
      hyperVFactsForRevision,
      { tart: tartTemplateProofMatches, hyperV: hyperVTemplateProofMatches },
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
  async configureHyperVNodeRuntime(
    input: Omit<
      Parameters<SQLiteHyperVAdminStore["configureRuntime"]>[0],
      "config"
    > & {
      config: import("@hitchlet/contracts/admin").HyperVNodeRuntimeConfigInput;
    },
  ) {
    if (!this.readSecret) throw Error("Encrypted secret store required");
    for (const key of [
      "tokenSecretRef",
      "caSecretRef",
      "clientCertSecretRef",
      "clientKeySecretRef",
    ] as const)
      await this.readSecret(input.config.runtimeAgent[key]);
    return this.hyperv.configureRuntime(input);
  }
  async attestHyperVNodeCapabilities(
    input: {
      nodeId: string;
      expectedVersion: number;
      operatorId: string;
      requestId: string;
    } & Extract<NodeCapabilityAttestationInput, { backendKind: "hyperv" }>,
  ) {
    const target = await this.hyperv.attestationTarget(input.nodeId);
    if (
      !target ||
      Number(target.version) !== input.expectedVersion ||
      !this.hyperVFactsForRevision
    )
      throw Error("Hyper-V attestation target unavailable");
    const facts = await this.hyperVFactsForRevision({
      installationId: String(target.installation_id),
      runtimeIdentityId: String(target.runtime_identity_id),
      connectionRevisionId: String(target.current_revision_id),
      nodeId: input.nodeId,
      config: JSON.parse(String(target.config_json)),
    });
    return this.hyperv.attestCapabilities({
      ...input,
      networkProfileRevisionIds: input.networkProfileRevisionIds ?? [],
      facts,
      expectedConnectionRevisionId: String(target.current_revision_id),
    });
  }
  listConnections() {
    return this.connections.listConnections();
  }
  retryDiscovery(operationId: string) {
    return this.connectionUseCases.retryDiscovery(operationId);
  }
  discoveryReceipt(operationId: string) {
    return this.connectionUseCases.discoveryReceipt(operationId);
  }
  createMachine(input: Parameters<SQLiteMachineNodeStore["createMachine"]>[0]) {
    return this.inventory.createMachine(input);
  }
  renameMachine(machineId: string, name: string) {
    return this.inventory.renameMachine(machineId, name);
  }
  registerNode(input: RegisterInventoryNode) {
    return this.nodeRegistration.register(input);
  }
  async configureNodeRuntime(
    input: Parameters<SQLiteMachineNodeStore["configureRuntime"]>[0],
  ) {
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
    return this.inventory.configureRuntime(input);
  }
  async configureTartNodeRuntime(input: {
    nodeId: string;
    expectedVersion: number;
    config: TartNodeRuntimeConfigInput;
    operatorId: string;
    requestId: string;
  }) {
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
    return this.inventory.configureTartRuntime(input);
  }
  attestNodeCapabilities(
    input: Parameters<SQLiteMachineNodeStore["attestCapabilities"]>[0],
  ) {
    return this.inventory.attestCapabilities(input);
  }
  async attestTartNodeCapabilities(
    input: {
      nodeId: string;
      expectedVersion: number;
      operatorId: string;
      requestId: string;
    } & Extract<NodeCapabilityAttestationInput, { backendKind: "tart" }>,
  ) {
    const target = await this.inventory.tartAttestationTarget(input.nodeId);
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
    const current = await this.inventory.readTartQualificationTarget(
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
    return this.inventory.commitTartQualification(input, current, decision);
  }
  async refreshDockerObservations() {
    const checkedAt = this.now();
    // Each refresh batch is capped in the store and probes those nodes in
    // parallel. The Docker probe has a 10-second network bound, so an
    // independent scheduler can refresh a bounded set without being held
    // behind a long-running allocation operation.
    const snapshots = await this.inventory.dueDockerObservations(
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
            await this.inventory.recordDockerObservation(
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
            await this.inventory.recordDockerObservation(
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
        return (await this.inventory.recordDockerObservation(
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
    const snapshots = await this.inventory.dueTartObservations(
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
          if (await this.inventory.recordTartObservation(snapshot, health))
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
        const recorded: boolean = await this.inventory.recordTartObservation(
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
    const snapshots = await this.hyperv.dueObservations(checkedAt, 45_000, 16);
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
            await this.hyperv.recordObservation(
              snapshot,
              expired ? "unknown" : "degraded",
            )
          )
            return expired ? ("expired" as const) : ("unhealthy" as const);
          return "unchanged" as const;
        }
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
        } catch {
          if (await this.hyperv.recordObservation(snapshot, "degraded"))
            return "unhealthy" as const;
          return "unchanged" as const;
        }
        return (await this.hyperv.recordObservation(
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
    return this.inventory.listNodes();
  }
  updateNodeAdmissionMode(
    input: Parameters<SQLiteMachineNodeStore["updateNodeAdmissionMode"]>[0],
  ) {
    return this.inventory.updateNodeAdmissionMode(input);
  }
  machineDryRun(machineId: string) {
    return this.inventory.machineDryRun(machineId);
  }
  machinePolicyDryRun(
    input: Parameters<SQLiteMachineNodeStore["machinePolicyDryRun"]>[0],
  ) {
    return this.inventory.machinePolicyDryRun(input);
  }
  machineDependencies() {
    return this.inventory.listMachineDependencies();
  }
  updateHumanUsePolicy(
    input: Parameters<SQLiteMachineNodeStore["updateHumanUsePolicy"]>[0],
  ) {
    return this.inventory.updateHumanUsePolicy(input);
  }
  getInstallation() {
    return this.inventory.getInstallation();
  }
  profileRevisions(
    ...args: Parameters<SQLiteProfileRevocationStore["revisions"]>
  ) {
    return this.revocations.revisions(...args);
  }
  previewGrantRevocation(
    ...args: Parameters<SQLiteProfileRevocationStore["preview"]>
  ) {
    return this.revocations.preview(...args);
  }
  revokeGrants(...args: Parameters<SQLiteProfileRevocationStore["revoke"]>) {
    return this.revocations.revoke(...args);
  }
  createProfile(...args: Parameters<SQLiteProfileStore["createProfile"]>) {
    return this.profiles.createProfile(...args);
  }
  newProfileRevision(
    ...args: Parameters<SQLiteProfileStore["newProfileRevision"]>
  ) {
    return this.profiles.newProfileRevision(...args);
  }
  listProfiles(...args: Parameters<SQLiteProfileStore["listProfiles"]>) {
    return this.profiles.listProfiles(...args);
  }
  createDraft(input: Parameters<SQLiteImageValidationStore["createDraft"]>[0]) {
    return this.images.createDraft(input);
  }
  createVersion(
    input: Parameters<SQLiteImageValidationStore["createVersion"]>[0],
  ) {
    return this.images.createVersion(input);
  }
  addDraftArtifact(
    ...args: Parameters<SQLiteImageValidationStore["addDraftArtifact"]>
  ) {
    return this.images.addDraftArtifact(...args);
  }
  scheduleValidation(
    input: ImageValidationRequest & { versionId: string; requestedBy: string },
  ): Promise<ImageValidationReceipt> {
    return this.validations.schedule(input);
  }
  publishVersion(id: string, expected: number) {
    return this.publishing.publish(id, expected);
  }
  moveImageAlias(
    imageId: string,
    alias: string,
    versionId: string,
    expected: number,
  ) {
    return this.publishing.moveAlias(imageId, alias, versionId, expected);
  }
  cancelValidation(id: string) {
    return this.validations.cancel(id);
  }
  getValidation(id: string) {
    return this.validations.get(id);
  }
  getDraftVersion(id: string) {
    return this.images.getDraftVersion(id);
  }
  listImageVersions() {
    return this.reads.listImageVersions();
  }
  listValidationHistory(versionId: string) {
    return this.reads.listValidationHistory(versionId);
  }
  listImageAliases(imageId: string) {
    return this.reads.listImageAliases(imageId);
  }
  cacheOperationReceipt(nodeId: string, operationId: string) {
    return this.cacheReads.operationReceipt(nodeId, operationId);
  }
  prewarmImageCache(
    input: Parameters<SQLiteImageValidationStore["prewarmImageCache"]>[0],
  ) {
    return this.images.prewarmImageCache(input);
  }
  planCacheEviction(
    input: Parameters<SQLiteImageValidationStore["planCacheEviction"]>[0],
  ) {
    return this.images.planCacheEviction(input);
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
  snapshot: ObservationSnapshot,
  capability: Record<string, unknown>,
  evidence: import("@hitchlet/contracts/admin").DirectDockerEvidence,
) {
  if (
    !dockerCapabilityMatches(capability, {
      connectionRevisionId: snapshot.revisionId,
      engineId: snapshot.engineId,
      architecture: snapshot.architecture,
      providerEvidence: evidence,
      capacity: {
        cpuMillis: snapshot.cpuMillis,
        memoryMiB: snapshot.memoryMiB,
        scratchMiB: snapshot.scratchMiB,
      },
    }) ||
    evidence.engineId !== snapshot.engineId ||
    evidence.os !== "linux" ||
    evidence.architecture !== snapshot.architecture ||
    snapshot.cpuMillis > evidence.cpuCount * 1000 ||
    snapshot.memoryMiB > Math.floor(evidence.memoryBytes / 1024 ** 2)
  )
    throw new Error("Live Docker observation does not match attested Node");
}

function assertHyperVObservationMatches(
  snapshot: Awaited<
    ReturnType<SQLiteHyperVAdminStore["dueObservations"]>
  >[number],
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
    capacity.cpuMillis !== snapshot.cpuMillis ||
    capacity.memoryMiB !== snapshot.memoryMiB ||
    snapshot.cpuMillis > (facts.hostCpuCount ?? 0) * 1000 ||
    snapshot.memoryMiB > Math.floor((facts.hostMemoryBytes ?? 0) / 1024 ** 2) ||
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
