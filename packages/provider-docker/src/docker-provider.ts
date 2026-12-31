import {
  controlRule,
  projectLabel,
  projectStartup,
  projectPid,
  initName,
} from "./project-start.js";
import {
  preparePeer,
  resumePeer,
  replacePeer,
  stateLabel,
  sealedPeer,
  isolatedLabel,
  isolatedMode,
  inspectWire,
  inspectPeer,
  checkPeer,
  removePeer,
  type PeerIO,
} from "./project-peer.js";
import { assertProjectExit } from "./project-exit.js";
import {
  provisionCommandDeadline,
  projectWorkload,
  UnsupportedProjectGroupError,
} from "@hitchlet/execution-contract";
import type {
  StartupToolReceipt,
  CheckoutDiskSet,
  RestoreExecutionMode,
} from "@hitchlet/contracts";
import { probeVnc } from "./vnc-readiness.js";
import type { DockerEngineTransport } from "./docker-transport.js";
import type {
  DockerCheckoutRuntime,
  DockerDiskBinding,
  DockerWorkspaceInput,
} from "./docker-checkout.js";
import type {
  CapturePlan,
  CheckoutOperationFence,
  StoppedCheckoutProof,
} from "@hitchlet/contracts/internal";
import {
  buildRuntimeNetworkCommand,
  buildRuntimeNetworkPlan,
  hashRuntimeNetworkRules,
  RuntimeAgentResponseError,
  RuntimeAgentTransportError,
  type RuntimeNetworkPort,
} from "@hitchlet/runtime-client";
import {
  DockerRequestError,
  DockerStartupToolsPendingError,
  DockerValidationHealthError,
  requestStage,
  failureCategory,
  assertContainerRunning,
  type DockerFailure,
} from "./docker-request-error.js";
import { resourceManifest } from "@hitchlet/environments";
import { createHash, randomUUID } from "node:crypto";
import { probeSsh, createSshHostKeys } from "@hitchlet/provider-ssh";
import type {
  RuntimeStorageRequest,
  RuntimeEngineWorkspaceRequest,
  RuntimeEngineWorkspaceResult,
  RuntimeStorageResult,
  RuntimeNetworkCommand,
  RuntimeNetworkPlan,
  RuntimeNetworkResult,
} from "@hitchlet/contracts/internal";
import {
  RuntimeToolPackKind,
  checkoutVolumeCreateEffectKey,
  supportsDockerEndpoint,
  engineWorkspaceDirectory,
  dockerProjectWorkspace,
  memoryExpansionEvidenceSchema,
  runtimeMemberLinkSchema,
  runtimeToolRoot,
  type RuntimeToolPackAction,
  type RuntimeToolPackResult,
} from "@hitchlet/contracts/internal";
import {
  containerMembers,
  memberNativeName,
  groupAddresses,
  containerIpv4,
  runtimeLinksForResources,
  groupContainerBody,
  dockerCpuControls,
  dockerCpuShares,
} from "./container-group.js";
import type {
  ExecutionPort,
  CleanupReceipt,
  CreateEffect,
  Inspection,
  MissingParentCleanup,
  InventoryEvidence,
  OwnedResource,
  ProjectEndpoint,
  ProvisionPlan,
  ReadyReceipt,
  ResourceJournal,
} from "@hitchlet/execution-contract";

import { supportsDockerImageAccess } from "@hitchlet/images";
import { DockerImages, type VerifiedDockerImage } from "./docker-images.js";
import type { DockerImageRelay } from "./docker-image-relay.js";
import { dockerArtifactReferenceLabel } from "./docker-inspection.js";
import {
  containerToolMounts,
  dockerToolSession,
  dockerToolStartup,
  hasDockerToolRoot,
  matchesDockerToolStartup,
  matchesToolRootSource,
  type PreparedToolRoot,
} from "./runtime-support.js";

export type {
  DockerImageRelay,
  DockerImageTarget,
} from "./docker-image-relay.js";

export type DockerAccessMaterialStore = Readonly<{
  getOrCreate(
    allocationId: string,
  ): Promise<
    Readonly<{ privateKey: string; publicKey: string; fingerprint: string }>
  >;
  getOrCreateVnc?(
    allocationId: string,
  ): Promise<Readonly<{ password: string }>>;
  retireVnc?(plan: ProvisionPlan): Promise<string | undefined>;
}>;

type RuntimeAccess = Readonly<{
  engineId: string;
  providerEvidence: Readonly<{ dockerVersion: string }>;
  transport: DockerEngineTransport;
  imageRelay?: DockerImageRelay;
  agentId: string;
  controllerEpoch: number;
  networkCidrBase: string;
  ingressSourceCidrs: readonly string[];
  effectiveDenyRevisionId: string;
  accessHost: string;
  userlandProxy: boolean;
  managementDenyRules: ProvisionPlan["resolved"]["network"]["managementDenyRules"];
  runtimeNetwork: RuntimeNetworkPort;
  /** Resolved only from the selected Storage versions; never consumer-native paths. */
  checkoutDisks?: DockerDiskBinding;
  checkoutRuntime?: Pick<
    DockerCheckoutRuntime,
    "prepareCold" | "inspectWorkspace"
  >;
  settleCheckoutWorkspace?: (input: DockerWorkspaceInput) => Promise<void>;
  /** Only final physically absent allocation cleanup may settle its transient restored replicas. */
  settleCheckoutStage?: () => Promise<void>;
  engineWorkspace?: (
    request: RuntimeEngineWorkspaceRequest,
    signal?: AbortSignal,
  ) => Promise<RuntimeEngineWorkspaceResult>;
  storageFacts?: (
    request: RuntimeStorageRequest,
    signal?: AbortSignal,
  ) => Promise<RuntimeStorageResult>;
  toolPackAction?: (
    action: RuntimeToolPackAction,
  ) => Promise<RuntimeToolPackResult>;
}>;

export type DockerPolicyRuntime = Pick<
  RuntimeAccess,
  | "engineId"
  | "networkCidrBase"
  | "agentId"
  | "controllerEpoch"
  | "effectiveDenyRevisionId"
  | "userlandProxy"
  | "managementDenyRules"
  | "runtimeNetwork"
  | "toolPackAction"
>;

export type MissingDockerParent = {
  parentVm: MissingParentCleanup["parentVm"];
  externalRuntime: () => DockerPolicyRuntime;
  confirmStorageAndAuthorization(): Promise<readonly string[]>;
};

type Json = Record<string, unknown>;

type FrozenCheckout = Readonly<{
  fence: CheckoutOperationFence;
  disks: CheckoutDiskSet;
  restoreExecution: RestoreExecutionMode;
}>;
function frozenCheckout(plan: ProvisionPlan): FrozenCheckout | undefined {
  return (
    plan.resolved as ProvisionPlan["resolved"] & { checkout?: FrozenCheckout }
  ).checkout;
}

class FrozenStorageSourceChangedError extends DockerRequestError {
  constructor() {
    super({
      provider: "docker",
      stage: "readiness",
      category: "configuration_mismatch",
      reasonCode: "container_frozen_contract_mismatch",
    });
  }
}

function runtimeObservationFailure(
  error: unknown,
): Extract<Inspection, { presence: "unknown" }>["reason"] | undefined {
  if (error instanceof RuntimeAgentTransportError)
    return error.code ?? "runtime_agent_transport_unavailable";
  if (
    error instanceof RuntimeAgentResponseError &&
    (error.statusCode === 401 || error.statusCode === 403)
  )
    return "runtime_agent_authentication_failed";
  return undefined;
}

/**
 * Executes Hitchlet allocations on a Linux Docker Engine.
 * Every operation re-authenticates and compares Engine ID before inspecting or
 * mutating resources. Resource labels locate candidates; their complete frozen
 * ownership tuple must match before a candidate is ever treated as managed.
 */
export class DockerEngineProvider implements ExecutionPort {
  constructor(
    private readonly resolveRuntime: (
      plan: ProvisionPlan,
    ) => Promise<RuntimeAccess>,
    private readonly accessMaterials: DockerAccessMaterialStore,
    private readonly now = Date.now,
    private readonly checkSshReady: typeof probeSsh = probeSsh,
    private readonly missingParent?: (
      plan: ProvisionPlan,
    ) => Promise<MissingDockerParent | undefined>,
    private readonly checkVncReady: typeof probeVnc = probeVnc,
    private readonly checkout?: Pick<
      DockerCheckoutRuntime,
      "captureStoppedCheckout" | "prepareCold" | "inspectWorkspace"
    >,
  ) {}

  /** The optional verified Storage binding is separate from the existing network and execution provider. */
  async captureStoppedCheckout(
    plan: CapturePlan,
  ): Promise<StoppedCheckoutProof> {
    if (!this.checkout) throw Error("docker_checkout_capture_unavailable");
    return this.checkout.captureStoppedCheckout(plan);
  }

  async prepareColdCheckout(
    ...args: Parameters<DockerCheckoutRuntime["prepareCold"]>
  ): ReturnType<DockerCheckoutRuntime["prepareCold"]> {
    if (!this.checkout) throw Error("docker_checkout_cold_restore_unavailable");
    return this.checkout.prepareCold(...args);
  }

  private checkoutBinding(plan: ProvisionPlan, runtime: RuntimeAccess) {
    const frozen = frozenCheckout(plan);
    if (!frozen) {
      if (runtime.checkoutDisks)
        throw Error("docker_checkout_unexpected_native_binding");
      return undefined;
    }
    const disks = runtime.checkoutDisks;
    if (
      !(runtime.checkoutRuntime ?? this.checkout) ||
      !disks ||
      frozen.restoreExecution === "require" ||
      frozen.disks.systemVersionId !== disks.systemVersionId ||
      frozen.disks.workspaces.length !== disks.workspaces.length ||
      frozen.disks.workspaces.some(
        (w) =>
          !disks.workspaces.some(
            (d) => d.slotId === w.slotId && d.versionId === w.versionId,
          ),
      ) ||
      new Set(disks.workspaces.map((w) => w.slotId)).size !==
        disks.workspaces.length ||
      frozen.fence.allocationId !== plan.identity.allocationId ||
      frozen.fence.operationId !== plan.identity.operationId ||
      frozen.fence.generation !== plan.identity.generation
    )
      throw Error("docker_checkout_native_binding_unavailable");
    const targets = disks.workspaces.map((w) => w.target);
    if (
      targets.some(
        (target) =>
          plan.resolved.mounts.some(
            (m) =>
              m.target === target ||
              m.target.startsWith(target + "/") ||
              target.startsWith(m.target + "/"),
          ) ||
          target === runtimeToolRoot ||
          target.startsWith(runtimeToolRoot + "/"),
      )
    )
      throw Error("docker_checkout_mount_target_conflict");
    if (plan.containerGroup) throw Error("docker_checkout_group_not_qualified");
    return { fence: frozen.fence, disks };
  }

  private async checkoutImage(
    runtime: RuntimeAccess,
    disks: DockerDiskBinding,
  ): Promise<VerifiedDockerImage> {
    if (!/^sha256:[a-f0-9]{64}$/u.test(disks.imageId))
      throw Error("docker_checkout_image_identity_invalid");
    const detail = await this.request(
      runtime,
      "GET",
      `images/${encodeURIComponent(disks.imageId)}/json`,
    );
    const engine = await this.request(runtime, "GET", "info");
    if (
      detail.Id !== disks.imageId ||
      detail.Os !== "linux" ||
      dockerArchitecture(detail.Architecture) !==
        dockerArchitecture(engine.Architecture)
    )
      throw Error("docker_checkout_image_mismatch");
    return { id: disks.imageId, ref: disks.imageId, details: detail };
  }

  async resolveMounts(
    plan: ProvisionPlan,
  ): Promise<ProvisionPlan["resolved"]["mounts"]> {
    if (!plan.resolved.mounts.length) return [];
    return this.readMounts(plan, await this.runtime(plan, true));
  }

  /** Reads storage facts using the authenticated Engine and current observation owner. */
  private async readMounts(
    plan: ProvisionPlan,
    runtime: RuntimeAccess,
    checkEngineStorage = false,
  ): Promise<ProvisionPlan["resolved"]["mounts"]> {
    if (!runtime.storageFacts)
      throw new Error("Runtime Agent storage facts unavailable");
    const facts = await runtime.storageFacts(
      {
        requestId: randomUUID(),
        installationId: plan.identity.installationId,
        runtimeIdentityId: plan.identity.runtimeIdentityId,
        nativeEngineId: runtime.engineId,
        inventory: false,
        mounts: plan.resolved.mounts.map((m) => ({
          grantId: m.grantId,
          revisionId: m.revisionId,
          approvedSourceRef: m.approvedSourceRef,
          authorizedSubpath: m.authorizedSubpath,
          protocol: m.protocol,
          secretVersionRef: m.secretVersionRef,
          target: m.target,
          mode: m.mode,
        })),
      },
      plan.observationClaim?.signal,
    );
    if (checkEngineStorage && plan.engineStorage) {
      if (
        facts.imageStore.root.replace(/\/+$/, "") !==
        plan.engineStorage.path.replace(/\/+$/, "")
      )
        throw new Error("engine_storage_root_changed");
      if (facts.imageStore.availableMiB < plan.resources.request.scratchMiB)
        throw new Error("engine_storage_capacity_unavailable");
    }
    return plan.resolved.mounts.map((m) => {
      const found = facts.mounts.find((f) => f.grantId === m.grantId);
      if (!found) throw new Error("Incomplete mount facts");
      return { ...m, ...found };
    });
  }
  private async assertMounts(
    plan: ProvisionPlan,
    runtime?: RuntimeAccess,
    checkEngineStorage = false,
  ): Promise<void> {
    const workspaceStorage = plan.retainedProjectStorage ?? plan.engineStorage;
    if (checkEngineStorage && workspaceStorage?.backingId) {
      const access = runtime ?? (await this.runtime(plan, true));
      const storage = workspaceStorage;
      const result = await this.engineWorkspace(
        access,
        {
          ...this.workspaceRequest(plan, access),
          action: "probe",
          location: { kind: storage.kind, path: storage.path },
        },
        plan.observationClaim?.signal,
      );
      if (
        result.action !== "probe" ||
        result.location.backingId !== storage.backingId
      )
        throw new Error("engine_storage_backing_changed");
      if (result.availableMiB < plan.resources.request.scratchMiB)
        throw new Error("engine_storage_capacity_unavailable");
    }
    const verifyImageStore =
      checkEngineStorage && workspaceStorage && !workspaceStorage.backingId;
    if (!plan.resolved.mounts.length && !verifyImageStore) return;
    const fresh = await this.readMounts(
      plan,
      runtime ?? (await this.runtime(plan, true)),
      Boolean(verifyImageStore),
    );
    if (
      fresh.some((mount, index) => {
        const frozen = plan.resolved.mounts[index]!;
        return (
          mount.resolvedSourceRef !== frozen.resolvedSourceRef ||
          mount.sourceValidationEvidenceId !== frozen.sourceValidationEvidenceId
        );
      })
    )
      throw new FrozenStorageSourceChangedError();
  }

  private workspaceRequest(plan: ProvisionPlan, runtime: RuntimeAccess) {
    return {
      requestId: randomUUID(),
      installationId: plan.identity.installationId,
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      nativeEngineId: runtime.engineId,
    };
  }

  private engineWorkspace(
    runtime: RuntimeAccess,
    request: RuntimeEngineWorkspaceRequest,
    signal?: AbortSignal,
  ) {
    if (!runtime.engineWorkspace)
      throw new Error("Runtime Engine workspace access unavailable");
    return runtime.engineWorkspace(request, signal);
  }

  private workspaceStorage(plan: ProvisionPlan, name: string) {
    return name.endsWith("-workspace") && plan.projectDisk
      ? (plan.retainedProjectStorage ?? plan.engineStorage)
      : plan.engineStorage;
  }

  private async workspaceAction(
    plan: ProvisionPlan,
    runtime: RuntimeAccess,
    action: "inspect" | "prepare" | "remove",
    name: string,
  ) {
    const storage = this.workspaceStorage(plan, name);
    if (!storage?.backingId) return false;
    const result = await this.engineWorkspace(
      runtime,
      {
        ...this.workspaceRequest(plan, runtime),
        action,
        storage: { ...storage, backingId: storage.backingId },
        owner: {
          name,
          allocationId: plan.identity.allocationId,
          generation: plan.identity.generation,
          contractHash: plan.resolved.contractHash,
        },
        ...(name.endsWith("-workspace") && plan.projectDisk
          ? { project: plan.projectDisk }
          : {}),
      },
      plan.cleanupAuthorization?.liveClaim?.signal ??
        plan.observationClaim?.signal,
    );
    if (
      result.action === "probe" ||
      (action === "prepare" && !result.present) ||
      (action === "remove" && result.present)
    )
      throw new Error("Runtime Engine workspace action was not confirmed");
    return result.present;
  }

  private workspaceVolumeOptions(plan: ProvisionPlan, name: string) {
    const storage = this.workspaceStorage(plan, name);
    const project = name.endsWith("-workspace") ? plan.projectDisk : undefined;
    if (project && !storage?.backingId)
      throw new Error("Project disk requires a frozen Engine storage backing");
    if (!storage?.backingId) return undefined;
    if (project)
      return dockerProjectWorkspace(
        storage.path,
        plan.identity.runtimeIdentityId,
        name,
        project,
      ).options;
    return {
      type: "none",
      o: "bind",
      device: engineWorkspaceDirectory(
        storage.path,
        plan.identity.runtimeIdentityId,
        name,
      ),
    };
  }

  private workspaceVolumeMatches(
    plan: ProvisionPlan,
    name: string,
    volume: Json,
  ): boolean {
    const options = this.workspaceVolumeOptions(plan, name);
    if (!options) return true;
    const actual = record(volume.Options);
    return (
      volume.Driver === "local" &&
      actual.type === options.type &&
      actual.o === options.o &&
      actual.device === options.device
    );
  }

  private async observeMountIntegrity(
    plan: ProvisionPlan,
    evidence: InventoryEvidence,
    runtime: RuntimeAccess,
  ): Promise<Inspection> {
    try {
      await this.assertMounts(plan, runtime);
    } catch (error) {
      if (error instanceof FrozenStorageSourceChangedError)
        return {
          presence: "present",
          evidence,
          integrity: { state: "lost", reason: "STORAGE_SOURCE_CHANGED" },
        };
      return {
        presence: "unknown",
        reason:
          runtimeObservationFailure(error) ?? "storage_evidence_unverified",
      };
    }
    return { presence: "present", evidence, integrity: { state: "healthy" } };
  }

  private async assertReadyMounts(plan: ProvisionPlan): Promise<void> {
    await this.assertMounts(plan).catch((error: unknown) => {
      if (
        plan.executionPhase !== "observe" &&
        dockerToolSession(plan) &&
        error instanceof RuntimeAgentTransportError &&
        error.retryable
      )
        throw new DockerStartupToolsPendingError(true);
      throw error;
    });
  }
  private storageReferences(plan: ProvisionPlan): OwnedResource[] {
    return plan.resolved.mounts.map((m) => ({
      ...this.owned(plan, `storage:${m.grantId}`, "storage_reference", {
        persistent: true,
        source: m.resolvedSourceRef,
        target: m.target,
        mode: m.mode,
      }),
      ownership: "reference" as const,
      referenceKey: m.revisionId,
    }));
  }

  /**
   * Prepares the one-way mount root before creating a tool-capable workload.
   * @param plan - Frozen container provision plan.
   * @param runtime - Selected original Docker runtime.
   * @returns The exact host source when the Node enabled this capability.
   */
  private async prepareToolRoot(
    plan: ProvisionPlan,
    runtime: RuntimeAccess,
  ): Promise<PreparedToolRoot | undefined> {
    if (!hasDockerToolRoot(plan)) return undefined;
    const session = dockerToolSession(plan);
    const reserved = [
      runtimeToolRoot,
      ...(session?.musl ? ["/lib", "/usr/lib"] : []),
    ];
    if (
      [
        plan.ownedVolumeTarget ?? "/workspace",
        ...plan.resolved.mounts.map(({ target }) => target),
      ].some((target: string): boolean =>
        reserved.some(
          (path) =>
            target === path ||
            target.startsWith(`${path}/`) ||
            path.startsWith(`${target}/`),
        ),
      )
    )
      throw new Error("The managed tool root overlaps a configured data mount");
    const result: RuntimeToolPackResult = await this.toolPackRootAction(
      plan,
      runtime,
      RuntimeToolPackKind.Prepare,
    );
    if (
      result.kind !== RuntimeToolPackKind.Prepare ||
      !matchesToolRootSource(result.rootSource, plan) ||
      Boolean(result.loader) !== (session?.musl === true)
    )
      throw new Error(
        "The prepared tool root does not belong to the frozen allocation",
      );
    return {
      rootSource: result.rootSource,
      ...(result.loader ? { loader: result.loader } : {}),
    };
  }

  /**
   * Runs a root lifecycle action for the selected, known Docker allocation.
   * @param plan - Original allocation and prepared Node capability.
   * @param runtime - Current authenticated transport for the same Engine.
   * @param kind - Create or retire the binding for this generation.
   * @returns Verified result from the Runtime host.
   */
  private toolPackRootAction(
    plan: ProvisionPlan,
    runtime: DockerPolicyRuntime,
    kind: RuntimeToolPackKind.Prepare | RuntimeToolPackKind.Release,
  ): Promise<RuntimeToolPackResult> {
    if (!runtime.toolPackAction)
      throw new Error("Runtime tool pack capability is unavailable");
    const session =
      kind === RuntimeToolPackKind.Prepare
        ? dockerToolSession(plan)
        : undefined;
    return runtime.toolPackAction({
      kind,
      requestId: randomUUID(),
      installationId: plan.identity.installationId,
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      nativeEngineId: runtime.engineId,
      allocationId: plan.identity.allocationId,
      generation: plan.identity.generation,
      ...(session
        ? {
            session,
            ...(plan.identity.purpose === "validation"
              ? { purpose: "validation" }
              : {}),
          }
        : {}),
    });
  }

  private async assertToolSessionReady(
    plan: ProvisionPlan,
    runtime: RuntimeAccess,
    containerId: string,
  ): Promise<readonly StartupToolReceipt[] | undefined> {
    if (!runtime.toolPackAction)
      throw new Error("Runtime tool pack capability is unavailable");
    const result = await runtime
      .toolPackAction({
        kind: RuntimeToolPackKind.Ready,
        requestId: randomUUID(),
        installationId: plan.identity.installationId,
        runtimeIdentityId: plan.identity.runtimeIdentityId,
        nativeEngineId: runtime.engineId,
        allocationId: plan.identity.allocationId,
        generation: plan.identity.generation,
        containerId,
      })
      .catch((error: unknown) => {
        if (error instanceof RuntimeAgentTransportError && error.retryable)
          throw new DockerStartupToolsPendingError(true);
        throw error;
      });
    if (result.kind !== RuntimeToolPackKind.Ready)
      throw new Error("Invalid workload tool receipt");
    if (!result.ready) throw new DockerStartupToolsPendingError();
    const session = dockerToolSession(plan);
    const evidence = result.startupTools;
    if (
      (evidence !== undefined ||
        plan.runtimeConfig?.requestedStartupTools !== undefined) &&
      session?.required.some((ref) => {
        const [toolId, version] = ref.split("@");
        return !evidence?.some(
          (tool) =>
            tool.toolId === toolId &&
            (version === undefined || version === tool.version) &&
            (session.startupDigests?.[ref] === undefined ||
              session.startupDigests[ref] === tool.digest) &&
            (session.startupManifestDigests?.[ref] === undefined ||
              session.startupManifestDigests[ref] === tool.manifestDigest),
        );
      })
    )
      throw new Error(
        "Runtime startup evidence does not match the frozen tools",
      );
    return evidence;
  }

  async create(
    plan: ProvisionPlan,
    journal: ResourceJournal,
  ): Promise<readonly OwnedResource[]> {
    assertDockerRecipe(plan);
    if (plan.containerGroup) {
      if (frozenCheckout(plan))
        throw Error("docker_checkout_group_not_qualified");
      assertProjectExit(plan);
      return this.createGroup(plan, journal);
    }
    const runtime = await this.runtime(plan, true);
    const checkout = this.checkoutBinding(plan, runtime);
    const name = resourceName(plan);
    const labels = ownershipLabels(plan);
    const prior = await this.inspectWithRuntime(plan, runtime);
    if (prior.presence === "unknown")
      throw new Error(
        "Cannot resume Docker creation while ownership is unknown",
      );
    const priorObjects =
      prior.presence === "present" ? prior.evidence.objects : [];
    this.assertRestartResources(plan, journal, priorObjects);
    const priorNetwork = priorObjects.find(
      (item) => item.kind === "network_policy",
    );
    const priorVolume = priorObjects.find((item) => item.kind === "volume");
    const priorContainer = priorObjects.find(
      (item) => item.kind === "container",
    );
    await this.assertMounts(plan, runtime, !priorContainer);
    await journal.assertActive?.();
    const sshAccess =
      plan.accessProtocol === "ssh"
        ? await this.accessMaterials.getOrCreate(plan.identity.allocationId)
        : undefined;
    const vncAccess =
      plan.accessProtocol === "vnc"
        ? await this.vncAccess(plan.identity.allocationId)
        : undefined;
    const accessFile = sshAccess
      ? { name: "authorized_keys", value: sshAccess.publicKey }
      : vncAccess
        ? { name: "vnc-password", value: vncAccess.password }
        : undefined;
    const project = !plainBridge(plan) ? await journal.endpoint?.() : undefined;
    assertProjectExit(plan, project);
    const mode = project?.isolated ? isolatedMode : undefined;
    if (project) {
      if (
        !supportsDockerEndpoint({
          isolated: !!mode,
          group: false,
          designatedExit: !!project.exit,
          accessProtocol: plan.accessProtocol,
          startupTools: !!dockerToolSession(plan),
          ipv6: plan.resolved.network.ipv6,
          allowedEgress: plan.resolved.network.allowedEgress,
        }) ||
        Object.keys(bindingsFor(plan)).length
      )
        throw new Error(
          "Project endpoints require a single unpublished workload",
        );
      controlRule(project.origin);
      if (!journal.assertActive) throw new Error("Missing endpoint claim");
      await journal.assertActive();
    }
    const ingress = await nativeIngress(plan, priorNetwork, journal);
    const stateId = mode
      ? priorNetwork
        ? priorNetwork.details?.isolatedStateId
        : randomUUID()
      : undefined;
    const network = priorNetwork
      ? { Id: priorNetwork.id }
      : await this.createNative(
          plan,
          journal,
          runtime,
          "network_policy",
          name,
          "networks/create",
          {
            Name: name,
            Driver: "bridge",
            CheckDuplicate: true,
            Internal: false,
            Attachable: false,
            EnableIPv6: plan.resolved.network.ipv6 === "verified_equivalent",
            ...(ingress && { Options: { [trustedInterface]: ingress } }),
            Labels: ingress
              ? { ...labels, [requestedIngress]: ingress }
              : project
                ? {
                    ...labels,
                    [projectLabel]: project.origin,
                    ...(mode && { [isolatedLabel]: mode }),
                    ...(typeof stateId === "string" && {
                      [stateLabel]: stateId,
                    }),
                  }
                : labels,
          },
        );
    const networkId = requiredString(network.Id, "Docker network ID");
    const networkReadback = await this.request(
      runtime,
      "GET",
      `networks/${encodeURIComponent(networkId)}`,
    );
    if (
      (plainBridge(plan) && !matchesIngress(networkReadback, ingress)) ||
      record(networkReadback.Labels)[projectLabel] !== project?.origin ||
      record(networkReadback.Labels)[isolatedLabel] !== mode ||
      record(networkReadback.Labels)[stateLabel] !== stateId ||
      networkReadback.Id !== networkId ||
      networkReadback.Name !== name ||
      !matchesOwnership(record(networkReadback.Labels), plan)
    )
      throw new Error(
        "Created Docker network does not match its frozen owner and name",
      );
    let networkResource = this.owned(plan, networkId, "network_policy", {
      networkName: name,
      ...networkFacts(networkReadback, networkId),
    });
    await journal.recordCreated(networkResource);

    await journal.assertActive?.();
    let volumeName: string | undefined;
    const volumeResources: OwnedResource[] = [];
    let checkoutMounts:
      | Awaited<ReturnType<DockerCheckoutRuntime["prepareCold"]>>["mounts"]
      | undefined;
    if (checkout) {
      const prepared = await (runtime.checkoutRuntime ??
        this.checkout)!.prepareCold(
        checkout.fence,
        checkout.disks,
        plan.identity,
        plan.resolved.contractHash,
        async (_f, request) => {
          await journal.assertActive?.();
          await this.createNative(
            plan,
            journal,
            runtime,
            "volume",
            request.Name,
            "volumes/create",
            request,
            checkoutVolumeCreateEffectKey(
              request.Labels["io.hitchlet.workspace-slot"] ?? "",
            ),
          );
        },
        async (branch) => {
          const resource = this.owned(plan, branch.volumeName, "volume", {
            temporary: true,
            checkoutSlotId: branch.slotId,
            target: branch.target,
          });
          await journal.recordCreated(resource);
          volumeResources.push(resource);
        },
      );
      checkoutMounts = prepared.mounts;
    } else {
      const workspaceName = name + "-workspace";
      const volumeOptions = this.workspaceVolumeOptions(plan, workspaceName);
      const volume =
        priorVolume && !priorVolume.details?.backingOnly
          ? { Name: priorVolume.id }
          : await this.createNative(
              plan,
              journal,
              runtime,
              "volume",
              workspaceName,
              "volumes/create",
              {
                Name: workspaceName,
                Driver: "local",
                Labels: labels,
                ...(volumeOptions ? { DriverOpts: volumeOptions } : {}),
              },
            );
      volumeName = requiredString(volume.Name, "Docker workspace volume");
      const volumeReadback = await this.request(
        runtime,
        "GET",
        `volumes/${encodeURIComponent(volumeName)}`,
      );
      if (
        volumeReadback.Name !== workspaceName ||
        !this.workspaceVolumeMatches(plan, workspaceName, volumeReadback) ||
        !matchesOwnership(record(volumeReadback.Labels), plan)
      )
        throw new Error(
          "Created Docker volume does not match its frozen owner and name",
        );
      if (!priorContainer)
        await this.workspaceAction(plan, runtime, "prepare", volumeName);
      const volumeResource = this.owned(plan, volumeName, "volume", {
        temporary: true,
      });
      await journal.recordCreated(volumeResource);
      volumeResources.push(volumeResource);
    }

    const { ref: imageRef, details: image } = checkout
      ? await this.checkoutImage(runtime, checkout.disks)
      : await this.provisionImage(
          runtime,
          plan,
          journal.restartExisting === true,
          priorContainer?.details?.imageId,
        );

    const portBindings = bindingsFor(plan);
    const exposed = Object.fromEntries(
      Object.keys(portBindings).map((port) => [port, {}]),
    );
    await journal.assertActive?.();
    const toolRoot =
      priorContainer && !dockerToolSession(plan)
        ? undefined
        : await this.prepareToolRoot(plan, runtime);
    await journal.assertActive?.();
    const startup = project
      ? projectStartup(plan, record(image.Config))
      : undefined;
    const container = priorContainer
      ? { Id: priorContainer.id }
      : await this.createNative(
          plan,
          journal,
          runtime,
          "container",
          name,
          `containers/create?name=${encodeURIComponent(name)}`,
          {
            Image: imageRef,
            Cmd: [],
            ...(startup ?? dockerToolStartup(plan, image)),
            ...(plan.accessProtocol === "none" ? { User: "1000:1000" } : {}),
            Hostname: `h-${plan.identity.allocationId.slice(0, 12)}`,
            Labels: containerImageLabels(
              project
                ? {
                    ...labels,
                    [projectLabel]: project.origin,
                    ...(mode && { [isolatedLabel]: mode }),
                    ...(typeof stateId === "string" && {
                      [stateLabel]: stateId,
                    }),
                  }
                : labels,
              plan.artifact.ref,
              imageRef,
            ),
            ExposedPorts: exposed,
            HostConfig: {
              NetworkMode: name,
              PortBindings: portBindings,
              AutoRemove: false,
              RestartPolicy: { Name: "no" },
              ReadonlyRootfs: false,
              Privileged: false,
              PublishAllPorts: false,
              Binds: [],
              CapDrop: ["ALL"],
              CapAdd: [
                "CHOWN",
                "DAC_OVERRIDE",
                "FOWNER",
                "SETGID",
                "SETUID",
                "SYS_CHROOT",
                "NET_BIND_SERVICE",
              ],
              SecurityOpt: ["no-new-privileges:true"],
              ...dockerCpuControls(plan.resources),
              Memory: plan.resources.limit.memoryMiB * 1024 * 1024,
              MemorySwap: plan.resources.limit.memoryMiB * 1024 * 1024,
              PidsLimit: 512,
              Sysctls: {
                "net.ipv6.conf.all.disable_ipv6": "1",
                "net.ipv6.conf.default.disable_ipv6": "1",
              },
              Mounts: [
                ...plan.resolved.mounts.map((m) => ({
                  Type: "bind",
                  Source: m.resolvedSourceRef,
                  Target: m.target,
                  ReadOnly: m.mode === "read_only",
                  BindOptions: { Propagation: "rprivate", NonRecursive: true },
                })),
                ...containerToolMounts(toolRoot),
                ...(checkoutMounts ?? [
                  {
                    Type: "volume",
                    Source: volumeName!,
                    Target: "/workspace",
                    ReadOnly: false,
                    ...(plan.projectDisk
                      ? { VolumeOptions: { NoCopy: true } }
                      : {}),
                  },
                ]),
              ],
            },
            NetworkingConfig: { EndpointsConfig: { [name]: {} } },
          },
        );
    const containerId = requiredString(container.Id, "Docker container ID");
    const containerReadback = await this.request(
      runtime,
      "GET",
      `containers/${encodeURIComponent(containerId)}/json`,
    );
    if (
      containerReadback.Id !== containerId ||
      containerReadback.Name !== `/${name}` ||
      !matchesOwnership(record(record(containerReadback.Config).Labels), plan)
    )
      throw new Error(
        "Created Docker container does not match its frozen owner and name",
      );
    const actual = record(containerReadback.Config);
    if (
      record(actual.Labels)[projectLabel] !== project?.origin ||
      record(actual.Labels)[isolatedLabel] !== mode ||
      record(actual.Labels)[stateLabel] !== stateId ||
      (startup &&
        (Object.entries(startup).some(
          ([key, v]) => JSON.stringify(actual[key]) !== JSON.stringify(v),
        ) ||
          record(record(containerReadback.HostConfig).RestartPolicy).Name !==
            "no"))
    )
      throw new Error("Project startup contract changed");
    const existingDetail = priorContainer ? containerReadback : undefined;
    // Captured system disks retain guest files, but a new lease never reuses the
    // original SSH host identity. Write only the new stopped container's upper.
    if (
      checkout &&
      plan.accessProtocol === "ssh" &&
      journal.restartExisting !== true &&
      (!existingDetail || record(existingDetail.State).Running !== true)
    ) {
      await journal.assertActive?.();
      for (const key of createSshHostKeys()) {
        await this.putArchive(
          runtime,
          `containers/${encodeURIComponent(containerId)}/archive?path=%2Fetc%2Fssh`,
          tarFile(key.name, Buffer.from(key.private)),
          plan,
        );
        await this.putArchive(
          runtime,
          `containers/${encodeURIComponent(containerId)}/archive?path=%2Fetc%2Fssh`,
          tarFile(key.name + ".pub", Buffer.from(key.public), 0o644),
          plan,
        );
      }
    }

    if (
      accessFile &&
      (!existingDetail || record(existingDetail.State).Running !== true)
    )
      await this.putArchive(
        runtime,
        `containers/${encodeURIComponent(containerId)}/archive?path=%2Frun%2Fhitchlet`,
        tarFile(accessFile.name, Buffer.from(`${accessFile.value}\n`)),
        plan,
      );
    const containerResource = this.owned(plan, containerId, "container", {
      name,
      imageId: image.Id,
      ...(checkout
        ? {
            workspaceVolumes: checkout.disks.workspaces.map(
              (w) => w.volumeName,
            ),
          }
        : { workspaceVolume: volumeName! }),
    });
    await journal.recordCreated(containerResource);
    if (
      (existingDetail || checkout) &&
      !containerMatchesFrozen(
        existingDetail ?? containerReadback,
        plan,
        image,
        volumeName,
        name,
        undefined,
        networkId,
        checkout?.disks.workspaces,
      )
    )
      throw new DockerRequestError({
        provider: "docker",
        stage: "container_inspect",
        category: "configuration_mismatch",
        reasonCode: "container_frozen_contract_mismatch",
      });

    // Identity, engine and actual bindings are inspected before the host rule
    // is installed. Container remains stopped until the agent acknowledges it.
    const inspectedNetwork = await this.request(
      runtime,
      "GET",
      `networks/${encodeURIComponent(networkId)}`,
    );
    if (
      inspectedNetwork.Id !== networkId ||
      inspectedNetwork.Name !== name ||
      !matchesOwnership(record(inspectedNetwork.Labels), plan) ||
      (plainBridge(plan) &&
        (!matchesIngress(inspectedNetwork, ingress) ||
          (ingress && (await journal.bridgeIngress?.()) !== ingress)))
    )
      throw new Error(
        "Docker network readback does not match the created network",
      );
    networkResource = this.owned(plan, networkId, "network_policy", {
      networkName: name,
      ...networkFacts(inspectedNetwork, networkId),
    });
    await journal.recordCreated(networkResource);
    // No container config/attachment mutation occurs after the owned readback;
    // SSH archive injection changes files only. Reuse it instead of a second
    // identical pre-start inspect. Running attachment is checked by ready().
    const inspectedContainer = containerReadback;
    if (plainBridge(plan)) {
      this.assertNativeBridge(
        plan,
        runtime,
        inspectedNetwork,
        [inspectedContainer],
        "before_start",
      );
    } else {
      const networkPlan = this.networkPlan(
        plan,
        runtime,
        networkId,
        name,
        [containerId],
        undefined,
        inspectedContainer,
        inspectedNetwork,
      );
      await journal.recordCreated(
        this.owned(plan, networkId, "network_policy", {
          networkName: name,
          ...networkFacts(inspectedNetwork, networkId),
          publishedPorts: networkPlan.publishedPorts,
        }),
      );
      await journal.assertActive?.();
      const ensured = await this.agentCommand(
        plan,
        runtime,
        networkPlan,
        "network.ensure",
      );
      assertNetworkResult(
        ensured,
        plan,
        runtime,
        "installed",
        networkPlan.expectedRulesetHash,
      );
      const verified = await this.agentCommand(
        plan,
        runtime,
        networkPlan,
        "network.inspect",
      );
      assertNetworkResult(
        verified,
        plan,
        runtime,
        "present",
        networkPlan.expectedRulesetHash,
      );
    }
    await this.assertMounts(plan);
    await journal.assertActive?.();
    const { started, endpointIds } = await this.startWorkload(
      plan,
      journal,
      runtime,
      containerResource,
      inspectedContainer,
      project,
      stateId,
    );
    const startedPorts = containerPorts(started);
    await journal.recordCreated(
      this.owned(plan, containerId, "container", {
        name,
        imageId: image.Id,
        ...(checkout
          ? {
              workspaceVolumes: checkout.disks.workspaces.map(
                (w) => w.volumeName,
              ),
            }
          : { workspaceVolume: volumeName! }),
        ...endpointIds,
        hostPort: startedPorts[0]?.hostPort ?? null,
        hostAddress: startedPorts[0]?.hostAddress ?? null,
      }),
    );
    const completedNetwork = this.owned(plan, networkId, "network_policy", {
      networkName: name,
      ...networkFacts(inspectedNetwork, networkId),
      publishedPorts: startedPorts.map((port) => ({
        containerId,
        protocol: port.protocol,
        hostPort: port.hostPort,
        containerPort: port.containerPort,
        hostAddress: port.hostAddress,
      })),
    });
    await journal.recordCreated(completedNetwork);
    const references = this.storageReferences(plan);
    for (const reference of references) await journal.recordCreated(reference);
    return [
      completedNetwork,
      ...volumeResources,
      containerResource,
      ...references,
    ];
  }

  // The original entrypoint stays blocked until its own peer and any local
  // dependency have been prepared under this very same allocation claim.
  private async startWorkload(
    plan: ProvisionPlan,
    journal: ResourceJournal,
    runtime: RuntimeAccess,
    containerResource: OwnedResource,
    inspectedContainer: Json,
    project?: ProjectEndpoint,
    stateId?: unknown,
    beforeRelease?: () => Promise<void>,
  ) {
    const containerId = containerResource.id;
    if (project && record(inspectedContainer.State).Running !== true) {
      if (record(inspectedContainer.State).Status !== "created")
        throw new Error("Cannot replay endpoint startup");
      await this.putArchive(
        runtime,
        `containers/${containerId}/archive?path=%2F`,
        tarFile(initName, Buffer.from(project.launcher), 0o555),
        plan,
      );
      await journal.assertActive!();
    }
    if (record(inspectedContainer.State).Running !== true)
      await this.request(
        runtime,
        "POST",
        `containers/${encodeURIComponent(containerId)}/start`,
        undefined,
        [304],
        plan,
      );
    const started = await this.request(
      runtime,
      "GET",
      `containers/${encodeURIComponent(containerId)}/json`,
    );
    this.assertNativeContainerReady(
      plan,
      started,
      containerId,
      "container_start",
    );
    let endpointIds: Record<string, string> = {};
    if (project) {
      const io = this.peerIO(runtime, plan);
      const active = async () => {
        await journal.assertActive!();
      };
      const resumed = record(inspectedContainer.State).Running === true;
      const waiting =
        !resumed ||
        projectPid(
          await this.request(
            runtime,
            "GET",
            `containers/${containerId}/top?ps_args=-eo%20pid%2Ccomm`,
          ),
          record(started.State).Pid,
        ) === "hitchlet-wait";
      if (waiting) await this.projectProcess(runtime, started, true);
      else await checkPeer(io, plan, containerId);
      // A lost Docker create reply can be reconciled by the workload's
      // immutable identity. A second POST cannot consume the original intent.
      const preparation: PeerIO = {
        ...(resumed &&
          waiting &&
          project.exit && {
            assertWaiting: () => this.projectProcess(runtime, started, true),
          }),
        observed: async (peerId, wireId) => {
          endpointIds = {
            projectPeerId: peerId,
            ...(wireId && { projectWireId: wireId }),
          };
          await journal.recordCreated(
            this.owned(plan, containerId, "container", {
              ...containerResource.details,
              ...endpointIds,
            }),
          );
        },
        ...io,
        request: async (method, path, body, allowed) => {
          if (method !== "POST" || !path.startsWith("containers/create?"))
            return io.request(method, path, body, allowed);
          const wiring =
            path === "containers/create?name=hitchlet-wire-" + containerId;
          await this.request(runtime, "GET", `images/${project.image}/json`);
          return this.createNative(
            plan,
            journal,
            runtime,
            "container",
            (wiring ? "hitchlet-wire-" : "hitchlet-peer-") + containerId,
            path,
            record(body),
            wiring ? "container_wire" : "container_peer",
          );
        },
      };
      await preparePeer(
        preparation,
        plan,
        containerId,
        project,
        active,
        undefined,
        typeof stateId === "string" ? stateId : undefined,
      );
      await beforeRelease?.();
      if (waiting) {
        await this.projectProcess(runtime, started, true);
        await active();
        await this.request(
          runtime,
          "POST",
          `containers/${containerId}/kill?signal=SIGUSR1`,
          undefined,
          [],
          plan,
        );
      }
      await this.projectProcess(runtime, started, false);
      await checkPeer(io, plan, containerId);
    }
    return { started, endpointIds };
  }

  private async provisionImage(
    runtime: RuntimeAccess,
    plan: ProvisionPlan,
    restartExisting: boolean,
    existingImageId?: unknown,
  ): Promise<VerifiedDockerImage> {
    const target = {
      ref: plan.artifact.ref,
      digest: plan.artifact.digest,
      architecture: dockerArchitecture(
        (await this.request(runtime, "GET", "info")).Architecture,
      ),
    };
    const images = new DockerImages(runtime.transport, runtime.imageRelay);
    // The original owned container already binds its verified image to this allocation.
    const reuseExistingImage =
      runtime.imageRelay !== undefined && typeof existingImageId === "string";
    const image =
      restartExisting || reuseExistingImage
        ? await images.inspect(target, 15_000, existingImageId, {
            allowRelay: restartExisting,
          })
        : await images.withRegistry(
            target,
            () => {
              const timing = this.provisionTiming(plan);
              return "signal" in timing
                ? timing.signal
                : AbortSignal.timeout(timing.timeoutMs);
            },
            async (registry) => {
              await images.verify(target, registry, 15_000);
              const local =
                registry.ref === target.ref
                  ? await images.inspectExact(target, target.ref, 15_000)
                  : await images.inspect(target, 15_000, undefined, {
                      allowRelay: true,
                      ...(registry.signal && { signal: registry.signal }),
                    });
              if (local) return local;
              await this.assertEngineIdentity(runtime);
              await images.pull(
                registry,
                registry.signal
                  ? { signal: registry.signal }
                  : this.provisionTiming(plan),
              );
              // The relay has already verified the immutable source manifest.
              if (registry.ref === target.ref)
                await images.verify(target, registry, 15_000);
              return images.inspectExact(
                target,
                registry.ref,
                15_000,
                registry.signal,
              );
            },
            {
              operationId: plan.identity.operationId,
              stage: "provision",
              ...(plan.provisionClaim && {
                signal: plan.provisionClaim.signal,
              }),
            },
          );
    if (!image || (reuseExistingImage && image.id !== existingImageId))
      throw new DockerRequestError({
        provider: "docker",
        stage: "image_inspect",
        category: "configuration_mismatch",
        reasonCode: "container_frozen_contract_mismatch",
      });
    return image;
  }

  /** Recovery may start original resources only, once a complete inventory proves they still exist. */
  private assertRestartResources(
    plan: ProvisionPlan,
    journal: ResourceJournal,
    objects: readonly OwnedResource[],
  ): void {
    if (!journal.restartExisting) return;
    const count = (kind: OwnedResource["kind"]): number =>
      objects.filter((resource) => resource.kind === kind).length;
    const members = plan.containerGroup ? containerMembers(plan).length : 1;
    if (
      count("network_policy") !== 1 ||
      count("container") !== members ||
      count("volume") !== members
    )
      throw new DockerRequestError({
        provider: "docker",
        stage: "container_inspect",
        category: "configuration_mismatch",
        reasonCode: "container_recovery_resources_missing",
      });
  }

  private async createGroup(
    plan: ProvisionPlan,
    journal: ResourceJournal,
  ): Promise<readonly OwnedResource[]> {
    const members = containerMembers(plan);
    const runtime = await this.runtime(plan, true),
      name = resourceName(plan),
      labels = ownershipLabels(plan);
    const prior = await this.inspectWithRuntime(plan, runtime);
    if (prior.presence === "unknown")
      throw new Error("Cannot resume group with unknown ownership");
    const objects = prior.presence === "present" ? prior.evidence.objects : [];
    this.assertRestartResources(plan, journal, objects);
    const existingContainers = objects.filter(
      (object) => object.kind === "container",
    ).length;
    await this.assertMounts(plan, runtime, existingContainers < members.length);
    await journal.assertActive?.();
    const project = !plainBridge(plan) ? await journal.endpoint?.() : undefined;
    assertProjectExit(plan, project);
    if (project) {
      if (
        !journal.assertActive ||
        !supportsDockerEndpoint({
          isolated: !!project.isolated,
          group: true,
          designatedExit: !!project.exit,
          accessProtocol: plan.accessProtocol,
          startupTools: !!dockerToolSession(plan),
          ipv6: plan.resolved.network.ipv6,
          allowedEgress: plan.resolved.network.allowedEgress,
        })
      )
        throw new UnsupportedProjectGroupError();
      controlRule(project.origin);
    }
    const priorNetwork = objects.find((o) => o.kind === "network_policy");
    const stateId = project
      ? priorNetwork
        ? priorNetwork.details?.isolatedStateId
        : randomUUID()
      : undefined;
    if (project && typeof stateId !== "string")
      throw Error("Missing original group project state");
    const identity = project
      ? { [isolatedLabel]: isolatedMode, [stateLabel]: String(stateId) }
      : {};
    const endpointLabels = project
      ? { ...identity, [projectLabel]: project.origin }
      : {};
    const ingress = await nativeIngress(plan, priorNetwork, journal);
    const createdNetwork = priorNetwork
      ? { Id: priorNetwork.id }
      : await this.createNative(
          plan,
          journal,
          runtime,
          "network_policy",
          name,
          "networks/create",
          {
            Name: name,
            Driver: "bridge",
            CheckDuplicate: true,
            Internal: !!project,
            Attachable: false,
            EnableIPv6: false,
            ...(ingress && { Options: { [trustedInterface]: ingress } }),
            Labels: ingress
              ? { ...labels, [requestedIngress]: ingress }
              : { ...labels, ...endpointLabels },
          },
        );
    const networkId = requiredString(createdNetwork.Id, "Group network ID");
    const network = await this.request(
      runtime,
      "GET",
      `networks/${encodeURIComponent(networkId)}`,
    );
    if (
      network.Id !== networkId ||
      network.Name !== name ||
      network.Internal !== !!project ||
      record(network.Labels)[isolatedLabel] !== (project && isolatedMode) ||
      record(network.Labels)[stateLabel] !== stateId ||
      record(network.Labels)[projectLabel] !== project?.origin ||
      !matchesOwnership(record(network.Labels), plan) ||
      (plainBridge(plan) && !matchesIngress(network, ingress))
    )
      throw new Error("Group network readback differs from its frozen owner");
    const networkResource = this.owned(plan, networkId, "network_policy", {
      networkName: name,
      ...networkFacts(network, networkId),
    });
    await journal.recordCreated(networkResource);
    const volumeName = `${name}-workspace`,
      stateVolumeName = `${name}-gateway-state`;
    for (const v of [
      { name: volumeName, memberName: "workload", target: "/workspace" },
      {
        name: stateVolumeName,
        memberName: "gateway",
        target: plan.containerGroup!.gateway.stateMountPath,
      },
    ]) {
      const volumeOptions = this.workspaceVolumeOptions(plan, v.name);
      if (
        !objects.some(
          (o) =>
            o.kind === "volume" && o.id === v.name && !o.details?.backingOnly,
        )
      )
        await this.createNative(
          plan,
          journal,
          runtime,
          "volume",
          v.name,
          "volumes/create",
          {
            Name: v.name,
            Driver: "local",
            Labels: { ...labels, "io.hitchlet.member": v.memberName },
            ...(volumeOptions ? { DriverOpts: volumeOptions } : {}),
          },
          v.memberName === "gateway" ? "volume_gateway" : undefined,
        );
      const volume = await this.request(
        runtime,
        "GET",
        `volumes/${encodeURIComponent(v.name)}`,
      );
      if (
        volume.Name !== v.name ||
        !this.workspaceVolumeMatches(plan, v.name, volume) ||
        !matchesOwnership(record(volume.Labels), plan) ||
        record(volume.Labels)["io.hitchlet.member"] !== v.memberName
      )
        throw new Error("Group volume ownership differs");
      if (existingContainers < members.length)
        await this.workspaceAction(plan, runtime, "prepare", v.name);
      await journal.recordCreated(
        this.owned(plan, v.name, "volume", {
          temporary: true,
          memberName: v.memberName,
          target: v.target,
        }),
      );
    }
    const ips = groupAddresses(subnetAddress(network), gatewayAddress(network));
    const projectHosts = project ? groupAliases(ips) : undefined;
    const created: Array<{
      id: string;
      detail: Json;
      member: (typeof members)[number];
    }> = [];
    for (const member of members) {
      const memberVolumeName =
        member.name === "gateway" ? stateVolumeName : volumeName;
      const nativeName = memberNativeName(name, member.name);
      const priorContainer = objects.find(
        (o) => o.kind === "container" && o.details?.memberName === member.name,
      );
      const { ref: imageRef, details: image } = await this.provisionImage(
        runtime,
        member.plan,
        journal.restartExisting === true,
        priorContainer?.details?.imageId,
      );
      const routed = project && member.name === "workload";
      const labelsForMember = {
        ...labels,
        "io.hitchlet.member": member.name,
        ...(routed ? endpointLabels : identity),
      };
      await journal.assertActive?.();
      const toolRoot =
        priorContainer && !dockerToolSession(member.plan)
          ? undefined
          : await this.prepareToolRoot(member.plan, runtime);
      await journal.assertActive?.();
      const container = priorContainer
        ? { Id: priorContainer.id }
        : await this.createNative(
            plan,
            journal,
            runtime,
            "container",
            nativeName,
            `containers/create?name=${encodeURIComponent(nativeName)}`,
            groupContainerBody(
              member.plan,
              name,
              memberVolumeName,
              member.name,
              ips[member.name],
              containerImageLabels(
                labelsForMember,
                member.plan.artifact.ref,
                imageRef,
              ),
              member.name === "gateway"
                ? plan.containerGroup!.gateway.environment
                : undefined,
              toolRoot,
              routed
                ? projectStartup(member.plan, record(image.Config))
                : dockerToolStartup(
                    member.plan,
                    image,
                    member.name === "gateway"
                      ? plan.containerGroup!.gateway.environment
                      : undefined,
                  ),
              imageRef,
              projectHosts,
            ),
            member.name === "gateway" ? "container_gateway" : undefined,
          );
      const id = requiredString(container.Id, "Group member ID");
      const detail = await this.request(
        runtime,
        "GET",
        `containers/${encodeURIComponent(id)}/json`,
      );
      if (
        detail.Id !== id ||
        detail.Name !== `/${nativeName}` ||
        !matchesOwnership(record(record(detail.Config).Labels), plan) ||
        record(record(detail.Config).Labels)["io.hitchlet.member"] !==
          member.name ||
        containerIpv4(detail, name) !== ips[member.name] ||
        !matchesGroupProject(detail, network, member.name) ||
        !containerMatchesFrozen(
          detail,
          member.plan,
          image,
          memberVolumeName,
          name,
          member.name === "gateway"
            ? plan.containerGroup!.gateway.environment
            : undefined,
          networkId,
        )
      )
        throw new DockerRequestError({
          provider: "docker",
          stage: "container_inspect",
          category: "configuration_mismatch",
          reasonCode: "container_frozen_contract_mismatch",
        });
      await journal.recordCreated(
        this.owned(plan, id, "container", {
          memberName: member.name,
          ipv4: ips[member.name],
          name: nativeName,
          imageId: image.Id,
          networkName: name,
        }),
      );
      created.push({ id, detail, member });
    }
    const bindingResources = created.map((c) =>
      this.owned(plan, c.id, "container", {
        memberName: c.member.name,
        ipv4: ips[c.member.name],
      }),
    );
    const memberLinks = runtimeLinksForResources(plan, bindingResources);
    if (!memberLinks) throw new Error("Group link bindings are incomplete");
    // Persist the exact revocation input before any rule can be installed.
    const boundNetwork = this.owned(plan, networkId, "network_policy", {
      ...networkResource.details,
      memberLinks,
      publishedPorts: [],
    });
    await journal.recordCreated(boundNetwork);
    if (plainBridge(plan)) {
      const current = ingress
        ? await this.request(
            runtime,
            "GET",
            `networks/${encodeURIComponent(networkId)}`,
          )
        : network;
      if (
        current.Id !== networkId ||
        !matchesIngress(current, ingress) ||
        (ingress && (await journal.bridgeIngress?.()) !== ingress)
      )
        throw new Error("Group bridge routing changed before start");
      this.assertNativeBridge(
        plan,
        runtime,
        current,
        created.map((c) => c.detail),
        "before_start",
      );
    } else {
      const agentPlan = this.networkPlan(
        plan,
        runtime,
        networkId,
        name,
        created.map((c) => c.id),
        [],
        undefined,
        network,
        memberLinks,
        bindingResources,
      );
      const ensured = await this.agentCommand(
        plan,
        runtime,
        agentPlan,
        "network.ensure",
      );
      assertNetworkResult(
        ensured,
        plan,
        runtime,
        "installed",
        agentPlan.expectedRulesetHash,
      );
      const checked = await this.agentCommand(
        plan,
        runtime,
        agentPlan,
        "network.inspect",
      );
      assertNetworkResult(
        checked,
        plan,
        runtime,
        "present",
        agentPlan.expectedRulesetHash,
      );
    }
    const start = async (
      c: (typeof created)[number],
      beforeRelease?: () => Promise<void>,
    ) => {
      await journal.assertActive?.();
      const details = {
        memberName: c.member.name,
        ipv4: ips[c.member.name],
        name: memberNativeName(name, c.member.name),
        networkName: name,
      };
      const resource = this.owned(plan, c.id, "container", details);
      const { started, endpointIds } = await this.startWorkload(
        c.member.plan,
        journal,
        runtime,
        resource,
        c.detail,
        c.member.name === "workload" ? project : undefined,
        stateId,
        beforeRelease,
      );
      if (containerIpv4(started, name) !== ips[c.member.name])
        throw new Error("Group member start or assigned IP was not verified");
      await journal.recordCreated(
        this.owned(plan, c.id, "container", { ...details, ...endpointIds }),
      );
    };
    if (project) {
      const workload = created.find((c) => c.member.name === "workload"),
        gateway = created.find((c) => c.member.name === "gateway");
      if (!workload || !gateway) throw Error("Incomplete project group");
      await start(workload, () => start(gateway));
    } else for (const c of created) await start(c);
    const references = this.storageReferences(plan);
    for (const r of references) await journal.recordCreated(r);
    const final = await this.inspect(plan);
    if (final.presence !== "present")
      throw new Error("Group inventory is incomplete after start");
    // The bound link facts must survive cleanup after either container disappears.
    return final.evidence.objects.map((o) =>
      o.kind === "network_policy" ? boundNetwork : o,
    );
  }

  private async assertProjectDelivery(
    runtime: RuntimeAccess,
    plan: ProvisionPlan,
    detail: Json,
    containerResource: OwnedResource,
    networkResource: OwnedResource,
    _inventory: InventoryEvidence,
  ) {
    if (record(record(detail.Config).Labels)[projectLabel] !== undefined) {
      await this.projectProcess(runtime, detail, false);
      const peer = await inspectPeer(
        this.peerIO(runtime, plan),
        plan,
        containerResource.id,
      );
      const original = _inventory.objects.find(
        (item) => item.kind === "container" && item.id === containerResource.id,
      );
      if (
        !peer?.running ||
        peer.id !== original?.details?.projectPeerId ||
        peer.isolated !== (networkResource.details?.isolatedProject === true) ||
        peer.isolated !==
          (record(record(detail.Config).Labels)[isolatedLabel] ===
            isolatedMode) ||
        !peer.resolver ||
        (peer.resolver !== detail.ResolvConfPath) !== peer.isolated ||
        networkResource.details?.projectControl !==
          record(record(detail.Config).Labels)[projectLabel]
      )
        throw new Error("Project peer changed before delivery");
    }
  }

  private async readyGroup(
    plan: ProvisionPlan,
    inventory: InventoryEvidence,
    authenticated?: RuntimeAccess,
    repairing = false,
  ): Promise<ReadyReceipt> {
    const original = inventory;
    if (plan.resources.scratchEnforcement === "required")
      throw new Error("Group scratch hard limits are unsupported");
    const inspectionPlan =
      plan.executionPhase === "observe"
        ? plan
        : { ...plan, executionPhase: "provision" as const };
    const runtime = authenticated ?? (await this.runtime(inspectionPlan, true));
    if (plan.executionPhase !== "observe") {
      const inspection = await this.inspectWithRuntime(inspectionPlan, runtime);
      if (inspection.presence !== "present")
        throw new Error("Group inventory is unavailable");
      inventory = inspection.evidence;
    }
    const objects = inventory.objects;
    const networkResource = objects.find((o) => o.kind === "network_policy"),
      volume = objects.find(
        (o) => o.kind === "volume" && o.details?.memberName === "workload",
      );
    const members = containerMembers(plan);
    if (
      !networkResource ||
      !volume ||
      objects.filter((o) => o.kind === "container").length !== members.length
    )
      throw new Error("Group owned membership is incomplete");
    const architecture = dockerArchitecture(
      (await this.request(runtime, "GET", "info")).Architecture,
    );
    const observedMembers: Json[] = [];
    let startupTools: readonly StartupToolReceipt[] | undefined;
    for (const member of members) {
      const owned = objects.find(
        (o) => o.kind === "container" && o.details?.memberName === member.name,
      );
      const memberVolume = objects.find(
        (o) => o.kind === "volume" && o.details?.memberName === member.name,
      );
      if (!owned || !memberVolume)
        throw new Error("Group member or state volume is missing");
      const { detail, tools } = await this.readReadyContainer(
        member.plan,
        runtime,
        owned.id,
      );
      if (member.name === "workload") startupTools = tools;
      observedMembers.push(detail);
      const image = await this.inspectImage(
        runtime,
        member.plan.artifact.ref,
        member.plan.artifact.digest,
        architecture,
        detail.Image,
      );
      if (
        !image ||
        !containerMatchesFrozen(
          detail,
          member.plan,
          image,
          memberVolume.id,
          resourceName(plan),
          member.name === "gateway"
            ? plan.containerGroup!.gateway.environment
            : undefined,
          networkResource.id,
        )
      )
        throw new Error(
          "Group readiness differs from its frozen resource contract",
        );
    }
    const network = await this.request(
      runtime,
      "GET",
      `networks/${encodeURIComponent(networkResource.id)}`,
    );
    for (const member of members) {
      const owned = objects.find(
        (o) => o.kind === "container" && o.details?.memberName === member.name,
      )!;
      const detail = observedMembers.find((m) => m.Id === owned.id);
      if (!detail || !matchesGroupProject(detail, network, member.name))
        throw Error("Project member network changed");
      if (member.name === "workload" && !repairing)
        await this.assertProjectDelivery(
          runtime,
          member.plan,
          detail,
          owned,
          networkResource,
          original,
        );
    }
    const memberLinks = runtimeLinksForResources(plan, objects);
    if (!memberLinks) throw new Error("Group link inventory is incomplete");
    if (plainBridge(plan)) {
      this.assertNativeBridge(plan, runtime, network, observedMembers);
    } else {
      const networkPlan = this.networkPlan(
        plan,
        runtime,
        networkResource.id,
        resourceName(plan),
        objects.filter((o) => o.kind === "container").map((o) => o.id),
        [],
        undefined,
        network,
        memberLinks,
        objects,
      );
      const verified = await this.agentCommand(
        plan,
        runtime,
        networkPlan,
        "network.inspect",
      );
      assertNetworkResult(
        verified,
        plan,
        runtime,
        "present",
        networkPlan.expectedRulesetHash,
      );
    }
    return {
      identity: plan.identity,
      artifactDigest: plan.artifact.digest,
      contractHash: plan.resolved.contractHash,
      ...resourceManifest(plan, objects),
      objectIds: objects.map((o) => o.id).sort(),
      effectiveResources: {
        limits: {
          cpuMillis: plan.resources.limit.cpuMillis,
          memoryMiB: plan.resources.limit.memoryMiB,
          scratchMiB: 0,
        },
        cpuEnforcement: "hard",
        memoryEnforcement: "hard",
        scratchEnforcement: "best_effort",
        acceleratorAssignments: [],
      },
      networkRevisionId: plan.resolved.network.revisionId,
      networkContractHash: sha256(plan.resolved.network),
      mountContractHash: sha256(plan.resolved.mounts),
      accessProtocol: "none",
      ...(startupTools === undefined ? {} : { startupTools }),
      bootstrapComplete: true,
      offlineLeaseEnforcement: "unsupported",
    };
  }

  /** Native Docker bridge delivery: no host policy, sysctl, or Runtime network action. */
  private assertNativeBridge(
    plan: ProvisionPlan,
    runtime: RuntimeAccess,
    network: Json,
    containers: readonly Json[],
    phase: "before_start" | "running" = "running",
  ) {
    const fail = (
      reasonCode: NonNullable<DockerFailure["reasonCode"]>,
    ): never => {
      throw new DockerRequestError({
        provider: "docker",
        stage:
          phase === "before_start" ? "container_create" : "container_start",
        category: "configuration_mismatch",
        reasonCode,
      });
    };
    const subnet = subnetAddress(network);
    if (
      network.Name !== resourceName(plan) ||
      network.Driver !== "bridge" ||
      network.Internal !== false ||
      network.EnableIPv6 !== false ||
      !matchesOwnership(record(network.Labels), plan) ||
      !cidrContains(runtime.networkCidrBase, subnet)
    )
      fail("bridge_contract_mismatch");
    for (const container of containers) {
      const host = record(container.HostConfig);
      if (!matchesOwnership(record(record(container.Config).Labels), plan))
        fail("container_identity_mismatch");
      if (host.NetworkMode !== network.Name && host.NetworkMode !== network.Id)
        fail("container_network_mode_mismatch");
      if (host.Privileged === true) fail("container_privilege_mismatch");
      if (
        host.PublishAllPorts === true ||
        Object.keys(record(host.PortBindings)).length ||
        containerPorts(container).length
      )
        fail("container_published_port_mismatch");
      const attachments = Object.entries(
        record(record(container.NetworkSettings).Networks),
      );
      if (attachments.length !== 1)
        fail("container_network_attachment_mismatch");
      const endpoint = record(attachments[0]?.[1]);
      const state = record(container.State);
      const pending =
        phase === "before_start" &&
        state.Running === false &&
        state.Status === "created";
      if (
        pending &&
        (endpoint.NetworkID === undefined || endpoint.NetworkID === "") &&
        attachments[0]?.[0] !== network.Name &&
        attachments[0]?.[0] !== network.Id
      )
        fail("container_network_attachment_mismatch");
      // Docker fills endpoint operational facts during start. An explicit
      // foreign ID is never acceptable, even on an unstarted container.
      if (
        pending
          ? endpoint.NetworkID !== undefined &&
            endpoint.NetworkID !== "" &&
            endpoint.NetworkID !== network.Id
          : endpoint.NetworkID !== network.Id
      )
        fail("container_network_id_mismatch");
      if (
        state.Running === true &&
        (typeof endpoint.IPAddress !== "string" ||
          !endpoint.IPAddress ||
          !cidrContains(subnet, `${endpoint.IPAddress}/32`))
      )
        fail("container_network_address_mismatch");
    }
    const running = containers
      .filter((c) => record(c.State).Running === true)
      .map((c) => String(c.Id))
      .sort();
    if (
      running.length &&
      JSON.stringify(Object.keys(record(network.Containers)).sort()) !==
        JSON.stringify(running)
    )
      fail("bridge_membership_mismatch");
  }

  private async createNative(
    plan: ProvisionPlan,
    journal: ResourceJournal,
    runtime: RuntimeAccess,
    kind: CreateEffect["kind"],
    name: string,
    path: string,
    body: Json,
    key?: CreateEffect["key"],
  ): Promise<Json> {
    if (!journal.beforeCreate)
      throw new Error("Docker create requires a durable before-create journal");
    await journal.beforeCreate({
      kind,
      name,
      requestHash: sha256({ method: "POST", path, body }),
      ...(key === undefined ? {} : { key }),
    });
    // A timeout, transport error or unclassified rejection remains unknown. Never infer non-execution from it.
    return this.request(runtime, "POST", path, body, [], plan);
  }

  async inspect(plan: ProvisionPlan): Promise<Inspection> {
    let runtime: RuntimeAccess;
    try {
      runtime = await this.runtime(plan, plan.executionPhase === "observe");
    } catch (error) {
      return {
        presence: "unknown",
        reason: runtimeObservationFailure(error) ?? "runtime_identity_mismatch",
      };
    }
    return this.inspectWithRuntime(plan, runtime);
  }

  /** Checks objects on the verified Engine connection for this operation. */
  private async inspectWithRuntime(
    plan: ProvisionPlan,
    runtime: RuntimeAccess,
  ): Promise<Inspection> {
    try {
      const checkout = this.checkoutBinding(plan, runtime);
      const candidates = await this.requestArray(
        runtime,
        "containers/json?all=true",
      );
      if (!Array.isArray(candidates))
        return { presence: "unknown", reason: "inventory_incomplete" };
      const owned: OwnedResource[] = [];
      const bindings = new Map<string, ReturnType<typeof containerPorts>>();
      for (const raw of candidates) {
        const item = record(raw);
        const labels = record(item.Labels);
        const names = Array.isArray(item.Names) ? item.Names : [];
        const member = containerMembers(plan).find((m) =>
          names.some(
            (n) =>
              typeof n === "string" &&
              n.replace(/^\//, "") ===
                memberNativeName(resourceName(plan), m.name),
          ),
        );
        const expectedName = member
          ? memberNativeName(resourceName(plan), member.name)
          : resourceName(plan);
        const nameCandidate = names.some(
          (name) =>
            typeof name === "string" &&
            name.replace(/^\//, "") === expectedName,
        );
        if (
          (hasPartialOwnership(labels, plan) &&
            !matchesOwnership(labels, plan)) ||
          (nameCandidate && !matchesOwnership(labels, plan))
        )
          return { presence: "unknown", reason: "inventory_incomplete" };
        if (!matchesOwnership(labels, plan)) continue;
        const id = requiredString(item.Id, "Docker container ID");
        const detail = await this.request(
          runtime,
          "GET",
          `containers/${encodeURIComponent(id)}/json`,
        );
        if (
          detail.Id !== id ||
          detail.Name !== `/${expectedName}` ||
          (plan.containerGroup !== undefined &&
            (!member ||
              record(detail.Config).Labels === undefined ||
              record(record(detail.Config).Labels)["io.hitchlet.member"] !==
                member.name)) ||
          !matchesOwnership(
            record(detail.Config && record(detail.Config).Labels),
            plan,
          )
        )
          return { presence: "unknown", reason: "inventory_incomplete" };
        const stopped = record(detail.State).Running === false;
        const ports = stopped ? [] : containerPorts(detail);
        // Stopped containers lose their live mappings. Keep the declared tuples for
        // cleanup without reporting them as active access on the container.
        bindings.set(
          id,
          stopped
            ? parsePorts(record(record(detail.HostConfig).PortBindings))
            : ports,
        );
        const peer =
          labels[projectLabel] !== undefined
            ? await inspectPeer(this.peerIO(runtime, plan), plan, id)
            : undefined;
        const previous = plan.observationClaim?.projectIds;
        const savedChild = plan.cleanupResources?.find(
          (r) =>
            r.kind === "container" && r.id === id && r.ownership === "owned",
        )?.details;
        const recordedPeer =
          savedChild?.projectPeerId ??
          (previous?.workloadId === id ? previous.peerId : undefined);
        if (
          peer &&
          (peer.stateId !== labels[stateLabel] ||
            (savedChild &&
              peer.replacementId !== savedChild.projectReplacementId))
        )
          return { presence: "unknown", reason: "inventory_incomplete" };
        if (
          peer &&
          typeof recordedPeer === "string" &&
          peer.id !== recordedPeer
        )
          return { presence: "unknown", reason: "inventory_incomplete" };
        const wireId =
          labels[isolatedLabel] === isolatedMode
            ? await inspectWire(
                this.peerIO(runtime, plan),
                plan,
                id,
                peer?.id ??
                  (typeof recordedPeer === "string" ? recordedPeer : undefined),
                peer || savedChild
                  ? {
                      state: labels[stateLabel],
                      replacement:
                        peer?.replacementId ?? savedChild?.projectReplacementId,
                    }
                  : undefined,
              )
            : undefined;
        const nativeAddress = record(
          record(record(detail.NetworkSettings).Networks)[resourceName(plan)],
        ).IPAddress;
        owned.push(
          this.owned(plan, id, "container", {
            ...(typeof (
              peer?.replacementId ?? savedChild?.projectReplacementId
            ) === "string" && {
              projectReplacementId:
                peer?.replacementId ?? savedChild?.projectReplacementId,
            }),
            ...(peer && {
              projectPeerId: peer.id,

              projectPeerRunning: peer.running,
              ...(peer.isolated &&
                peer.status === "exited" && { projectPeerExited: true }),
            }),
            ...(wireId && {
              projectWireId: wireId,
              ...(!peer &&
                previous?.workloadId === id &&
                previous.wireId === wireId && { projectPeerMissing: true }),
              projectPeerId: peer?.id ?? recordedPeer,
            }),
            nativeName:
              typeof detail.Name === "string"
                ? detail.Name.replace(/^\//, "")
                : null,
            state: record(detail.State).Status,
            imageId:
              typeof detail.Image === "string"
                ? detail.Image
                : record(detail.Image).Id,
            networkName: record(detail.HostConfig).NetworkMode,
            restartPolicy: record(record(detail.HostConfig).RestartPolicy).Name,
            running: record(detail.State).Running === true,
            cpuQuota: Number(record(detail.HostConfig).CpuQuota),
            cpuPeriod: Number(record(detail.HostConfig).CpuPeriod),
            memoryBytes: Number(record(detail.HostConfig).Memory),
            memorySwapBytes: Number(record(detail.HostConfig).MemorySwap),
            hostPort: ports[0]?.hostPort ?? null,
            hostAddress: ports[0]?.hostAddress ?? null,
            containerPort: ports[0]?.containerPort ?? null,
            ...(typeof nativeAddress === "string" && nativeAddress
              ? { ipv4: nativeAddress }
              : {}),
            ...(plan.containerGroup && member
              ? {
                  memberName: member.name,
                  ipv4: containerIpv4(detail, resourceName(plan)),
                  artifactDigest: member.plan.artifact.digest,
                  resources: member.plan.resources.limit,
                  mountBindings: member.plan.resolved.mounts.map((m) => ({
                    grantId: m.grantId,
                    revisionId: m.revisionId,
                    target: m.target,
                    mode: m.mode,
                  })),
                }
              : {}),
          }),
        );
      }
      const networks = await this.requestArray(runtime, "networks");
      for (const raw of networks) {
        const item = record(raw);
        const labels = record(item.Labels);
        const expectedName = resourceName(plan);
        const nameCandidate = item.Name === expectedName;
        if (
          (hasPartialOwnership(labels, plan) &&
            !matchesOwnership(labels, plan)) ||
          (nameCandidate && !matchesOwnership(labels, plan))
        )
          return { presence: "unknown", reason: "inventory_incomplete" };
        if (!matchesOwnership(labels, plan)) continue;
        if (item.Name !== expectedName)
          return { presence: "unknown", reason: "inventory_incomplete" };
        const networkId = requiredString(item.Id, "Docker network ID");
        const detail = await this.request(
          runtime,
          "GET",
          `networks/${encodeURIComponent(networkId)}`,
        );
        if (
          detail.Id !== networkId ||
          detail.Name !== expectedName ||
          !matchesOwnership(record(detail.Labels), plan)
        )
          return { presence: "unknown", reason: "inventory_incomplete" };
        const publishedPorts = owned
          .filter(
            (resource) =>
              resource.kind === "container" &&
              resource.details?.networkName === item.Name,
          )
          .flatMap((resource) =>
            (bindings.get(resource.id) ?? []).map((port) => ({
              containerId: resource.id,
              ...port,
            })),
          );
        const savedLinks = plan.cleanupResources?.find(
          (r) => r.kind === "network_policy",
        )?.details?.memberLinks;
        const memberLinks =
          runtimeLinksForResources(plan, owned) ??
          (savedLinks === undefined
            ? undefined
            : runtimeMemberLinkSchema.array().parse(savedLinks));
        owned.push(
          this.owned(plan, networkId, "network_policy", {
            networkName: item.Name,
            ...networkFacts(detail, networkId),
            publishedPorts,
            ...(memberLinks === undefined ? {} : { memberLinks }),
          }),
        );
      }
      const volumes = await this.request(runtime, "GET", "volumes");
      const volumeList = record(volumes);
      if (!Array.isArray(volumeList.Volumes))
        return { presence: "unknown", reason: "inventory_incomplete" };
      for (const raw of volumeList.Volumes) {
        const item = record(raw);
        const labels = record(item.Labels);
        if (checkout) {
          const selected = checkout.disks.workspaces.find(
            (w) => w.volumeName === item.Name,
          );
          if (
            (hasPartialOwnership(labels, plan) &&
              !matchesOwnership(labels, plan)) ||
            (selected && !matchesOwnership(labels, plan)) ||
            (matchesOwnership(labels, plan) && !selected)
          )
            return { presence: "unknown", reason: "inventory_incomplete" };
          if (!selected) continue;
          const branch = await (runtime.checkoutRuntime ??
            this.checkout)!.inspectWorkspace(checkout.fence, selected);
          const detail = await this.request(
            runtime,
            "GET",
            `volumes/${encodeURIComponent(selected.volumeName)}`,
          );
          if (
            !branch ||
            detail.Name !== selected.volumeName ||
            detail.Driver !== "local" ||
            !matchesOwnership(record(detail.Labels), plan) ||
            record(detail.Labels)["io.hitchlet.workspace-slot"] !==
              selected.slotId ||
            record(detail.Labels)["io.hitchlet.workspace-parent"] !==
              selected.versionId ||
            !Object.entries(branch.options).every(
              ([key, value]) => record(detail.Options)[key] === value,
            ) ||
            Object.keys(record(detail.Options)).length !==
              Object.keys(branch.options).length
          )
            return { presence: "unknown", reason: "inventory_incomplete" };
          owned.push(
            this.owned(plan, selected.volumeName, "volume", {
              temporary: true,
              checkoutSlotId: selected.slotId,
              target: selected.target,
            }),
          );
          continue;
        }

        const gatewayVolume =
          plan.containerGroup !== undefined &&
          item.Name === `${resourceName(plan)}-gateway-state`;
        const expectedVolumeName = `${resourceName(plan)}-${gatewayVolume ? "gateway-state" : "workspace"}`;
        if (
          hasPartialOwnership(labels, plan) &&
          !matchesOwnership(labels, plan)
        )
          return { presence: "unknown", reason: "inventory_incomplete" };
        if (item.Name === expectedVolumeName && !matchesOwnership(labels, plan))
          return { presence: "unknown", reason: "inventory_incomplete" };
        if (matchesOwnership(labels, plan)) {
          if (item.Name !== expectedVolumeName)
            return { presence: "unknown", reason: "inventory_incomplete" };
          const volumeDetail = await this.request(
            runtime,
            "GET",
            `volumes/${encodeURIComponent(expectedVolumeName)}`,
          );
          if (
            volumeDetail.Name !== expectedVolumeName ||
            !this.workspaceVolumeMatches(
              plan,
              expectedVolumeName,
              volumeDetail,
            ) ||
            !matchesOwnership(record(volumeDetail.Labels), plan) ||
            (plan.containerGroup !== undefined &&
              record(volumeDetail.Labels)["io.hitchlet.member"] !==
                (gatewayVolume ? "gateway" : "workload"))
          )
            return { presence: "unknown", reason: "inventory_incomplete" };
          owned.push(
            this.owned(
              plan,
              requiredString(item.Name, "Docker volume name"),
              "volume",
              {
                temporary: true,
                ...(plan.containerGroup
                  ? {
                      memberName: gatewayVolume ? "gateway" : "workload",
                      target: gatewayVolume
                        ? plan.containerGroup.gateway.stateMountPath
                        : "/workspace",
                    }
                  : {}),
              },
            ),
          );
        }
      }
      if (checkout) {
        for (const input of checkout.disks.workspaces) {
          if (
            owned.some(
              (item) => item.kind === "volume" && item.id === input.volumeName,
            )
          )
            continue;
          const branch = await (runtime.checkoutRuntime ??
            this.checkout)!.inspectWorkspace(checkout.fence, input);
          if (branch)
            owned.push(
              this.owned(plan, input.volumeName, "volume", {
                temporary: true,
                backingOnly: true,
                checkoutSlotId: input.slotId,
                target: input.target,
              }),
            );
        }
      } else if (
        plan.engineStorage?.backingId ||
        plan.retainedProjectStorage?.backingId
      ) {
        const paths = plan.containerGroup
          ? ["workspace", "gateway-state"]
          : ["workspace"];
        for (const part of paths) {
          const name = resourceName(plan) + "-" + part;
          const present = await this.workspaceAction(
            plan,
            runtime,
            "inspect",
            name,
          );
          const volume = owned.find(
            (item) => item.kind === "volume" && item.id === name,
          );
          if (
            volume &&
            !present &&
            owned.some((item) => item.kind === "container")
          )
            return { presence: "unknown", reason: "inventory_incomplete" };
          // An interrupted cleanup can leave the directory after the Docker
          // volume has gone. The exact owner remains in the normal inventory.
          if (present && !volume)
            owned.push(
              this.owned(plan, name, "volume", {
                temporary: true,
                backingOnly: true,
              }),
            );
        }
      }
      if (owned.length === 0) {
        if (plan.executionPhase === "observe")
          await this.verifyRuntime(runtime, true);
        return {
          presence: "absent",
          evidence: {
            completeness: "complete",
            runtime: {
              runtimeIdentityId: plan.identity.runtimeIdentityId,
              connectionRevisionId: plan.identity.connectionRevisionId,
            },
            identity: plan.identity,
          },
        };
      }
      if (plan.executionPhase === "observe")
        await this.verifyRuntime(runtime, true);
      if (owned.some((r) => r.kind === "container"))
        owned.push(...this.storageReferences(plan));
      const evidence: InventoryEvidence = {
        completeness: "complete",
        runtime: {
          runtimeIdentityId: plan.identity.runtimeIdentityId,
          connectionRevisionId: plan.identity.connectionRevisionId,
        },
        identity: plan.identity,
        objects: owned,
      };
      if (plan.executionPhase !== "observe")
        return { presence: "present", evidence };

      const containers = owned.filter((item) => item.kind === "container");
      const networksOwned = owned.filter(
        (item) => item.kind === "network_policy",
      );
      const workspace = owned.find((item) => item.kind === "volume");
      if (
        containers.length === 0 ||
        networksOwned.length !== 1 ||
        (checkout
          ? checkout.disks.workspaces.some(
              (w) =>
                !owned.some(
                  (o) =>
                    o.kind === "volume" &&
                    o.id === w.volumeName &&
                    !o.details?.backingOnly,
                ),
            )
          : !workspace)
      )
        return {
          presence: "present",
          evidence,
          integrity: { state: "lost", reason: "RESOURCE_OBJECT_MISSING" },
        };
      const firstContainer = plan.containerGroup
        ? projectWorkload(containers)
        : containers[0];
      if (!firstContainer)
        return {
          presence: "present",
          evidence,
          integrity: { state: "lost", reason: "RESOURCE_OBJECT_MISSING" },
        };
      const networkResource = networksOwned[0]!;
      const d = firstContainer.details;
      const candidate =
        !!plan.observationClaim &&
        networkResource.details?.isolatedProject === true &&
        typeof d?.projectPeerId === "string" &&
        typeof d.projectWireId === "string" &&
        (d.projectPeerMissing === true ||
          d.projectPeerExited === true ||
          (d.projectPeerRunning === true &&
            (await sealedPeer(this.peerIO(runtime, plan), d.projectPeerId))));
      const finishInspection = async (): Promise<Inspection> => {
        const mounted = await this.observeMountIntegrity(
          plan,
          evidence,
          runtime,
        );
        if (
          candidate &&
          mounted.presence === "present" &&
          mounted.integrity?.state === "healthy"
        )
          return {
            presence: "present",
            evidence,
            integrity: { state: "lost", reason: "PROJECT_ENDPOINT_EXITED" },
            repairProject: async (endpoint, ids) => {
              assertProjectExit(plan, endpoint);
              if (
                ids.workloadId !== firstContainer.id ||
                ids.peerId !== d?.projectPeerId ||
                ids.wireId !== d?.projectWireId
              )
                throw Error("Original endpoint manifest changed");
              if (d.projectPeerMissing === true) {
                const state = networkResource.details?.isolatedStateId;
                if (typeof state !== "string")
                  throw Error("No persistent project identity");
                return replacePeer(
                  this.peerIO(runtime, plan),
                  plan,
                  endpoint,
                  ids,
                  state,
                );
              }
              await resumePeer(
                this.peerIO(runtime, plan),
                plan,
                endpoint,
                ids,
                typeof networkResource.details?.isolatedStateId === "string"
                  ? networkResource.details.isolatedStateId
                  : undefined,
              );
            },
          };
        return mounted;
      };
      if (plan.containerGroup) {
        if (containers.length !== containerMembers(plan).length)
          return {
            presence: "present",
            evidence,
            integrity: { state: "lost", reason: "RESOURCE_OBJECT_MISSING" },
          };
        await this.readyGroup(plan, evidence, runtime, candidate);
        return await finishInspection();
      }
      const containerDetail = await this.request(
        runtime,
        "GET",
        `containers/${encodeURIComponent(firstContainer.id)}/json`,
      );
      const local = await this.request(runtime, "GET", "info");
      const image = checkout
        ? (await this.checkoutImage(runtime, checkout.disks)).details
        : await this.inspectImage(
            runtime,
            plan.artifact.ref,
            plan.artifact.digest,
            dockerArchitecture(local.Architecture),
            containerDetail.Image,
          );
      const networkDetail = await this.request(
        runtime,
        "GET",
        `networks/${encodeURIComponent(networkResource.id)}`,
      );
      if (
        (networkResource.details?.projectControl !== undefined &&
          firstContainer.details?.projectPeerRunning !== true &&
          !candidate) ||
        record(containerDetail.State).Running !== true ||
        record(record(containerDetail.HostConfig).RestartPolicy).Name !==
          "no" ||
        !image ||
        !containerMatchesFrozen(
          containerDetail,
          plan,
          image,
          workspace?.id,
          String(networkResource.details?.networkName),
          undefined,
          networkResource.id,
          checkout?.disks.workspaces,
        )
      )
        return {
          presence: "present",
          evidence,
          integrity: { state: "lost", reason: "CONTAINER_GUARANTEE_LOST" },
        };
      if (plainBridge(plan)) {
        this.assertNativeBridge(plan, runtime, networkDetail, [
          containerDetail,
        ]);
      } else {
        const networkPlan = this.networkPlan(
          plan,
          runtime,
          networkResource.id,
          String(networkResource.details?.networkName),
          containers.map((item) => item.id),
          undefined,
          containerDetail,
          networkDetail,
        );
        const networkResult = await this.agentCommand(
          plan,
          runtime,
          networkPlan,
          "network.inspect",
        );
        const boundToSnapshot =
          networkResult.nativeEngineId === runtime.engineId &&
          networkResult.operationId === plan.identity.operationId &&
          networkResult.allocationId === plan.identity.allocationId &&
          networkResult.generation === plan.identity.generation;
        if (!boundToSnapshot)
          return { presence: "unknown", reason: "runtime_identity_mismatch" };
        if (networkResult.status === "unknown")
          return {
            presence: "present",
            evidence,
            integrity: {
              state: "lost",
              reason: "NETWORK_GUARANTEE_UNVERIFIED",
            },
          };
        if (
          networkResult.status !== "present" ||
          networkResult.rulesetHash !== networkPlan.expectedRulesetHash
        )
          return {
            presence: "present",
            evidence,
            integrity: { state: "lost", reason: "NETWORK_GUARANTEE_LOST" },
          };
      }
      return await finishInspection();
    } catch (error) {
      return {
        presence: "unknown",
        reason: runtimeObservationFailure(error) ?? "inventory_incomplete",
      };
    }
  }

  private assertNativeContainerReady(
    plan: ProvisionPlan,
    detail: Json,
    id: string,
    stage: "container_start" | "readiness",
  ): void {
    const test = record(record(detail.Config).Healthcheck).Test;
    const waitsForHealth =
      (plan.identity.purpose === "validation" ||
        plan.identity.purpose === "tenant") &&
      Array.isArray(test) &&
      (test[0] === "CMD" || test[0] === "CMD-SHELL");
    try {
      assertContainerRunning(detail, id, stage);
    } catch (error) {
      if (
        waitsForHealth &&
        error instanceof DockerRequestError &&
        error.diagnostic.category === "process_exited"
      )
        throw new DockerValidationHealthError(error.diagnostic, false);
      throw error;
    }
    // Finish the create journal before waiting for the declared probe.
    if (!waitsForHealth || stage === "container_start") return;
    const status = record(record(detail.State).Health).Status;
    if (status === "healthy") return;
    throw new DockerValidationHealthError(
      {
        provider: "docker",
        stage: "readiness",
        category: "evidence_missing",
        containerState: "running",
      },
      status !== "unhealthy" || plan.identity.purpose === "tenant",
    );
  }

  private async readReadyContainer(
    plan: ProvisionPlan,
    runtime: RuntimeAccess,
    id: string,
  ): Promise<{ detail: Json; tools?: readonly StartupToolReceipt[] }> {
    const inspect = () =>
      this.request(runtime, "GET", `containers/${encodeURIComponent(id)}/json`);
    let detail = await inspect();
    let tools: readonly StartupToolReceipt[] | undefined;
    if (plan.executionPhase === "observe") {
      // The audit verifies owned infrastructure after delivery.
      assertContainerRunning(detail, id, "readiness");
      return { detail };
    }
    if (dockerToolSession(plan) && record(detail.State).Running === true) {
      try {
        tools = await this.assertToolSessionReady(plan, runtime, id);
      } catch (error) {
        // A container can exit between the initial inspect and the Runtime receipt.
        const current = await inspect().catch(() => undefined);
        if (current && record(current.State).Running !== true)
          this.assertNativeContainerReady(plan, current, id, "readiness");
        throw error;
      }
      detail = await inspect();
    }
    this.assertNativeContainerReady(plan, detail, id, "readiness");
    return { detail, ...(tools === undefined ? {} : { tools }) };
  }

  async ready(
    _plan: ProvisionPlan,
    _inventory: InventoryEvidence,
  ): Promise<ReadyReceipt> {
    const plan = _plan;
    assertDockerRecipe(plan);
    await this.assertReadyMounts(plan);
    if (plan.containerGroup) return this.readyGroup(plan, _inventory);
    if (plan.resources.scratchEnforcement === "required")
      throw new Error(
        "Docker overlay scratch hard limits are unsupported by this Provider",
      );
    const runtime = await this.runtime(plan, true);
    const inspection = await this.inspect(plan);
    if (inspection.presence !== "present")
      throw new Error("Owned Docker resources are not completely present");
    const containerResource = inspection.evidence.objects.find(
      (item) => item.kind === "container",
    );
    const networkResource = inspection.evidence.objects.find(
      (item) => item.kind === "network_policy",
    );
    if (!containerResource || !networkResource)
      throw new Error("Container or private network is missing");
    const { detail, tools: startupTools } = await this.readReadyContainer(
      plan,
      runtime,
      containerResource.id,
    );
    const checkout = this.checkoutBinding(plan, runtime);
    const image = checkout
      ? (await this.checkoutImage(runtime, checkout.disks)).details
      : await this.inspectImage(
          runtime,
          plan.artifact.ref,
          plan.artifact.digest,
          dockerArchitecture(
            (await this.request(runtime, "GET", "info")).Architecture,
          ),
          detail.Image,
        );
    const workspace = inspection.evidence.objects.find(
      (item) => item.kind === "volume",
    );
    if (
      !image ||
      (checkout
        ? checkout.disks.workspaces.some(
            (w) =>
              !inspection.evidence.objects.some(
                (o) =>
                  o.kind === "volume" &&
                  o.id === w.volumeName &&
                  !o.details?.backingOnly,
              ),
          )
        : !workspace) ||
      !containerMatchesFrozen(
        detail,
        plan,
        image,
        workspace?.id,
        resourceName(plan),
        undefined,
        networkResource.id,
        checkout?.disks.workspaces,
      )
    )
      throw new Error(
        "Docker ready readback differs from the frozen image, identity, isolation or workspace contract",
      );
    if (
      plan.resolved.network.exit !== undefined &&
      networkResource.details?.isolatedProject !== true
    )
      throw Error("Missing designated exit on the delivered workspace");
    await this.assertProjectDelivery(
      runtime,
      plan,
      detail,
      containerResource,
      networkResource,
      _inventory,
    );
    const hostConfig = record(detail.HostConfig);
    const actualCpu =
      Number(hostConfig.CpuQuota) > 0 && Number(hostConfig.CpuPeriod) > 0
        ? Math.floor(
            (Number(hostConfig.CpuQuota) * 1000) / Number(hostConfig.CpuPeriod),
          )
        : 0;
    const actualMemory = Math.floor(Number(hostConfig.Memory) / (1024 * 1024));
    if (
      actualCpu !== plan.resources.limit.cpuMillis ||
      actualMemory !== plan.resources.limit.memoryMiB ||
      Number(hostConfig.MemorySwap) !== Number(hostConfig.Memory)
    )
      throw new Error(
        "Docker Engine did not read back the requested hard CPU/memory limits",
      );
    const networkInspect = await this.request(
      runtime,
      "GET",
      `networks/${encodeURIComponent(networkResource.id)}`,
    );
    if (plainBridge(plan)) {
      this.assertNativeBridge(plan, runtime, networkInspect, [detail]);
    } else {
      const networkPlan = this.networkPlan(
        plan,
        runtime,
        networkResource.id,
        String(containerResource.details?.networkName ?? resourceName(plan)),
        [containerResource.id],
        undefined,
        detail,
        networkInspect,
      );
      const net = await this.agentCommand(
        plan,
        runtime,
        networkPlan,
        "network.inspect",
      );
      assertNetworkResult(
        net,
        plan,
        runtime,
        "present",
        networkPlan.expectedRulesetHash,
      );
    }
    const receipt: ReadyReceipt = {
      identity: plan.identity,
      artifactDigest: plan.artifact.digest,
      contractHash: plan.resolved.contractHash,
      ...resourceManifest(plan, inspection.evidence.objects),
      objectIds: inspection.evidence.objects.map((item) => item.id).sort(),
      effectiveResources: {
        limits: {
          cpuMillis: actualCpu,
          memoryMiB: actualMemory,
          scratchMiB: 0,
        },
        cpuEnforcement: "hard",
        memoryEnforcement: "hard",
        scratchEnforcement: "best_effort",
        acceleratorAssignments: [],
      },
      networkRevisionId: plan.resolved.network.revisionId,
      networkContractHash: sha256(plan.resolved.network),
      mountContractHash: sha256(plan.resolved.mounts),
      accessProtocol: plan.accessProtocol,
      ...(startupTools === undefined ? {} : { startupTools }),
      bootstrapComplete: true,
      offlineLeaseEnforcement: "unsupported",
    };
    if (plan.accessProtocol === "none") return receipt;
    const ports = containerPorts(detail);
    if (plan.accessProtocol === "vnc") {
      const endpoint = ports.find(
        (port) => port.containerPort === 5900 && port.protocol === "tcp",
      );
      if (!endpoint)
        throw new Error("VNC endpoint has no published host binding");
      const { password } = await this.vncAccess(plan.identity.allocationId);
      await this.checkVncReady(runtime.accessHost, endpoint.hostPort, password);
      return {
        ...receipt,
        access: {
          host: runtime.accessHost,
          port: endpoint.hostPort,
          username: plan.access.account,
          hostKeyFingerprint: null,
          clientPublicKeyFingerprint: null,
        },
      };
    }
    const ssh = ports.find(
      (port) => port.containerPort === 22 && port.protocol === "tcp",
    );
    if (!ssh) throw new Error("SSH endpoint has no published host binding");
    const materials = await this.accessMaterials.getOrCreate(
      plan.identity.allocationId,
    );
    const hostArchive = await this.getArchive(
      runtime,
      `containers/${encodeURIComponent(containerResource.id)}/archive?path=%2Fetc%2Fssh%2Fssh_host_ed25519_key.pub`,
      plan,
    );
    const hostKeyText = readTarFile(hostArchive, "ssh_host_ed25519_key.pub")
      .toString("utf8")
      .trim()
      .split(/\s+/);
    if (hostKeyText[0] !== "ssh-ed25519" || !hostKeyText[1])
      throw new Error("SSH host key is missing or has an unsupported type");
    const expectedHostKey = Buffer.from(hostKeyText[1], "base64");
    const fingerprint = `SHA256:${createHash("sha256").update(expectedHostKey).digest("base64").replace(/=+$/, "")}`;
    await this.checkSshReady({
      host: runtime.accessHost,
      port: ssh.hostPort,
      username: plan.access.account,
      privateKey: materials.privateKey,
      expectedHostKey,
      ...(checkout
        ? { writablePaths: checkout.disks.workspaces.map((w) => w.target) }
        : {}),
    });
    return {
      ...receipt,
      access: {
        host: runtime.accessHost,
        port: ssh.hostPort,
        username: plan.access.account,
        hostKeyFingerprint: fingerprint,
        clientPublicKeyFingerprint: materials.fingerprint,
      },
    };
  }

  async retireAccessMaterial(plan: ProvisionPlan) {
    // The dispatcher invokes this only after complete physical cleanup inventory.
    // Scratch belongs to the allocation, not the original captured version.
    if (
      plan.resolved.checkout?.registrySources?.length &&
      plan.cleanupAuthorization
    ) {
      const runtime = await this.runtime(plan);
      await runtime.settleCheckoutStage?.();
    }
    if (plan.accessProtocol !== "vnc") return;
    if (!this.accessMaterials.retireVnc)
      throw new Error("VNC allocation credential storage is unavailable");
    return this.accessMaterials.retireVnc(plan);
  }

  private async vncAccess(allocationId: string) {
    if (!this.accessMaterials.getOrCreateVnc)
      throw new Error("VNC allocation credential storage is unavailable");
    return this.accessMaterials.getOrCreateVnc(allocationId);
  }

  /** Verifies cleanup using the native parent when the original Engine no longer exists. */
  async reconcileMissingParent(
    plan: ProvisionPlan,
  ): Promise<MissingParentCleanup | undefined> {
    const lost = await this.missingParent?.(plan);
    if (!lost) return;
    const resources = plan.cleanupResources ?? [];
    if (
      resources.some(
        (resource) =>
          resource.kind !== "container" &&
          resource.kind !== "network_policy" &&
          !(resource.kind === "volume" && resource.details?.temporary === true),
      )
    )
      throw new Error(
        "Guest cleanup contains an independently owned resource without absence evidence",
      );

    let external: DockerPolicyRuntime | undefined;
    const externalRuntime = () => (external ??= lost.externalRuntime());
    let network: MissingParentCleanup["network"] = "guest_only";
    const destructionReceipts: CleanupReceipt[] = [];
    for (const resource of resources) {
      if (resource.kind !== "network_policy" || plainBridge(plan)) {
        destructionReceipts.push(
          this.cleanupReceipt(plan, resource, "not_applicable"),
        );
      } else {
        const runtime = externalRuntime();
        const networkName = requiredString(
          resource.details?.networkName,
          "journaled Docker network name",
        );
        const savedPorts = Array.isArray(resource.details?.publishedPorts)
          ? (resource.details
              .publishedPorts as RuntimeNetworkPlan["publishedPorts"])
          : [];
        const previous = this.removedBridge(resource, networkName);
        const policy = this.networkPlan(
          plan,
          runtime,
          resource.id,
          networkName,
          [],
          savedPorts,
          undefined,
          previous,
        );
        const removed = await this.agentCommand(
          plan,
          runtime,
          policy,
          "network.remove",
        );
        assertNetworkResult(removed, plan, runtime, "removed", null);
        network = "verified_external";
        destructionReceipts.push(
          this.cleanupReceipt(plan, resource, "removed", removed),
        );
      }
    }
    let toolRoot: MissingParentCleanup["storage"]["toolRoot"] = "none";
    if (hasDockerToolRoot(plan)) {
      await this.toolPackRootAction(
        plan,
        externalRuntime(),
        RuntimeToolPackKind.Release,
      );
      toolRoot = "verified_external";
    }
    const sharedGrantIds = await lost.confirmStorageAndAuthorization();
    return {
      parentVm: lost.parentVm,
      network,
      storage: { sharedGrantIds, toolRoot },
      authorization: "revoked",
      destructionReceipts,
    };
  }

  async revokeStop(plan: ProvisionPlan): Promise<void> {
    plan.cleanupAuthorization?.liveClaim?.signal.throwIfAborted();
    const runtime = await this.runtime(plan);
    const inspection = await this.inspect(plan);
    if (inspection.presence === "unknown")
      throw new Error("Cannot revoke access while Docker ownership is unknown");
    const savedProject = plan.cleanupResources?.find(
      (r) => r.kind === "network_policy" && r.details?.projectControl,
    );
    const savedWorkload = plan.cleanupResources?.find(
      (r) => r.kind === "container" && r.ownership === "owned",
    );
    if (
      savedProject &&
      savedProject.details?.isolatedProject !== true &&
      savedWorkload &&
      (inspection.presence === "absent" ||
        !inspection.evidence.objects.some(
          (r) => r.kind === "container" && r.id === savedWorkload.id,
        ))
    ) {
      // An externally deleted workload can leave a shared namespace alive.
      await removePeer(this.peerIO(runtime, plan), plan, savedWorkload.id);
    }
    if (inspection.presence === "absent") return;
    const containerIds = inspection.evidence.objects
      .filter((r) => r.kind === "container")
      .map((r) => r.id);
    const network = inspection.evidence.objects.find(
      (r) => r.kind === "network_policy",
    );
    const journaledNetwork = plan.cleanupResources?.find(
      (r) => r.kind === "network_policy",
    );
    if (plainBridge(plan)) {
      await this.stopOwnedContainers(runtime, containerIds);
      return;
    }
    if (!network) {
      if (containerIds.length === 0) return;
      await this.stopOwnedContainers(runtime, containerIds);
      throw new Error("Owned Docker network is missing");
    }
    const detail = await this.request(
      runtime,
      "GET",
      `networks/${encodeURIComponent(network.id)}`,
      undefined,
      [404],
    );
    if (!detail.Id) {
      if (containerIds.length === 0) return;
      await this.stopOwnedContainers(runtime, containerIds);
      throw new Error("Owned Docker network is missing");
    }
    if (containerIds.length === 0 && !hasNoAttachedEndpoints(detail))
      throw new Error("Docker bridge still has attached endpoints");
    const networkName = requiredString(
      detail.Name ?? journaledNetwork?.details?.networkName,
      "Docker network name",
    );
    const containerDetail =
      containerIds.length === 1
        ? await this.request(
            runtime,
            "GET",
            `containers/${encodeURIComponent(containerIds[0]!)}/json`,
          )
        : undefined;
    const savedPorts = Array.isArray(journaledNetwork?.details?.publishedPorts)
      ? (journaledNetwork.details
          .publishedPorts as RuntimeNetworkPlan["publishedPorts"])
      : undefined;
    const networkPlan = this.networkPlan(
      plan,
      runtime,
      network.id,
      networkName,
      containerIds,
      savedPorts,
      containerDetail,
      detail,
    );
    let revokeError: unknown;
    try {
      const revoked = await this.agentCommand(
        plan,
        runtime,
        networkPlan,
        "network.revoke",
      );
      assertNetworkResult(
        revoked,
        plan,
        runtime,
        "revoked",
        hashRuntimeNetworkRules(networkPlan, true),
      );
    } catch (error) {
      revokeError = error;
    }
    let peerError: unknown;
    if (
      !networkPlan.isolatedProject &&
      containerDetail &&
      record(record(containerDetail.Config).Labels)[projectLabel] !== undefined
    ) {
      try {
        await removePeer(this.peerIO(runtime, plan), plan, containerIds[0]!);
      } catch (error) {
        peerError = error;
      }
    }
    let stopError: unknown;
    try {
      await this.stopOwnedContainers(runtime, containerIds);
    } catch (error) {
      stopError = error;
    }
    if (
      revokeError &&
      (networkPlan.isolatedProject ||
        containerIds.length > 0 ||
        !hasNoAttachedEndpoints(detail))
    )
      throw revokeError;
    if (stopError) throw stopError;
    if (peerError) throw peerError;
  }

  private async stopOwnedContainers(
    runtime: RuntimeAccess,
    containerIds: readonly string[],
  ): Promise<void> {
    let firstError: unknown;
    for (const id of containerIds) {
      try {
        await this.request(
          runtime,
          "POST",
          `containers/${encodeURIComponent(id)}/stop?t=10`,
          undefined,
          [304, 404],
        );
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  }

  async destroy(
    plan: ProvisionPlan,
    resource: OwnedResource,
  ): Promise<CleanupReceipt> {
    if (resource.ownership !== "owned" || resource.kind === "storage_reference")
      throw new Error("Persistent references are never destroy targets");
    const runtime = await this.runtime(plan);
    const inspection = await this.inspect(plan);
    if (inspection.presence === "unknown")
      throw new Error(
        "Cannot delete Docker resource while ownership is unknown",
      );
    if (inspection.presence === "absent" && resource.kind !== "network_policy")
      return this.cleanupReceipt(plan, resource, "not_applicable");
    const current =
      inspection.presence === "present"
        ? inspection.evidence.objects.find(
            (item) => item.id === resource.id && item.kind === resource.kind,
          )
        : undefined;
    if (!current && resource.kind !== "network_policy")
      return this.cleanupReceipt(plan, resource, "not_applicable"); // Complete inventory confirms this journaled object is already absent.
    if (current && !matchesResource(current, resource))
      throw new Error("Docker resource ownership changed before deletion");
    plan.cleanupAuthorization?.liveClaim?.signal.throwIfAborted();
    if (resource.kind === "container")
      await this.request(
        runtime,
        "DELETE",
        `containers/${encodeURIComponent(resource.id)}?force=true&v=false`,
        undefined,
        [404],
      );
    else if (resource.kind === "volume") {
      await this.request(
        runtime,
        "DELETE",
        `volumes/${encodeURIComponent(resource.id)}`,
        undefined,
        [404],
      );
      const checkout = this.checkoutBinding(plan, runtime);
      if (checkout) {
        const input = checkout.disks.workspaces.find(
          (w) => w.volumeName === resource.id,
        );
        if (!input || !runtime.settleCheckoutWorkspace)
          throw Error("docker_checkout_settlement_unavailable");
        await runtime.settleCheckoutWorkspace(input);
      } else await this.workspaceAction(plan, runtime, "remove", resource.id);
    } else if (resource.kind === "network_policy") {
      const ownedContainers =
        inspection.presence === "present"
          ? inspection.evidence.objects.filter(
              (item) => item.kind === "container",
            )
          : [];
      if (ownedContainers.length > 0)
        throw new Error(
          "Owned containers must be absent before network removal",
        );
      if (hasDockerToolRoot(plan))
        await this.toolPackRootAction(
          plan,
          runtime,
          RuntimeToolPackKind.Release,
        );
      const detail = await this.request(
        runtime,
        "GET",
        `networks/${encodeURIComponent(resource.id)}`,
        undefined,
        [404],
      );
      if (plainBridge(plan)) {
        if (detail.Id) {
          if (
            !matchesOwnership(record(detail.Labels), plan) ||
            !hasNoAttachedEndpoints(detail)
          )
            throw new Error(
              "Owned Docker bridge must be empty before deletion",
            );
          await this.request(
            runtime,
            "DELETE",
            `networks/${encodeURIComponent(resource.id)}`,
            undefined,
            [404],
          );
        }
        const absent = await this.request(
          runtime,
          "GET",
          `networks/${encodeURIComponent(resource.id)}`,
          undefined,
          [404],
        );
        if (absent.Id)
          throw new Error("Owned Docker bridge deletion is not confirmed");
        return this.cleanupReceipt(plan, resource, "not_applicable");
      }
      if (
        !detail.Id &&
        (typeof resource.details?.networkSubnet !== "string" ||
          typeof resource.details?.bridgeGateway !== "string")
      )
        return this.cleanupReceipt(plan, resource, "never_installed"); // Complete facts are journaled before the first Agent ensure.
      const networkName =
        typeof detail.Name === "string"
          ? detail.Name
          : requiredString(
              resource.details?.networkName,
              "journaled Docker network name",
            );
      const savedPorts = Array.isArray(resource.details?.publishedPorts)
        ? (resource.details
            .publishedPorts as RuntimeNetworkPlan["publishedPorts"])
        : [];
      if (detail.Id) {
        if (!matchesOwnership(record(detail.Labels), plan))
          throw new Error("Docker network ownership changed before deletion");
        if (!hasNoAttachedEndpoints(detail))
          throw new Error("Docker bridge still has attached endpoints");
      }
      const removeInspection = detail.Id
        ? detail
        : this.removedBridge(resource, networkName);
      const agentPlan = this.networkPlan(
        plan,
        runtime,
        resource.id,
        networkName,
        [],
        savedPorts,
        undefined,
        removeInspection,
      );
      // Revoke before deleting the native bridge. This also repairs cleanup
      // after an external stop/delete while the frozen Agent rules may remain.
      // A lost DELETE reply leaves a verified tombstone and no bridge.
      // Replaying revoke would erase verification before inspecting a missing
      // bridge. Remove independently proves the original generation is absent.
      if (detail.Id || !agentPlan.isolatedProject) {
        let revokeError: unknown;
        try {
          const revoked = await this.agentCommand(
            plan,
            runtime,
            agentPlan,
            "network.revoke",
          );
          assertNetworkResult(
            revoked,
            plan,
            runtime,
            "revoked",
            hashRuntimeNetworkRules(agentPlan, true),
          );
        } catch (error) {
          revokeError = error;
        }
        // With no attached containers, revoke may be unable to replay historical
        // published-port facts after the container has gone. The Agent's remove
        // command still requires its durable tombstone and independently verifies
        // every native object and hook is absent before cleanup can complete.
        if (
          revokeError &&
          (agentPlan.isolatedProject ||
            ownedContainers.length > 0 ||
            (detail.Id && !hasNoAttachedEndpoints(detail)))
        )
          throw revokeError;
      }
      if (detail.Id)
        await this.request(
          runtime,
          "DELETE",
          `networks/${encodeURIComponent(resource.id)}`,
          undefined,
          [404],
        );
      const removed = await this.agentCommand(
        plan,
        runtime,
        agentPlan,
        "network.remove",
      );
      assertNetworkResult(removed, plan, runtime, "removed", null);
      return this.cleanupReceipt(plan, resource, "removed", removed);
    } else throw new Error("Unsupported Docker resource ownership kind");
    return this.cleanupReceipt(plan, resource, "not_applicable");
  }

  private removedBridge(resource: OwnedResource, networkName: string): Json {
    return {
      Id: resource.id,
      Name: networkName,
      Labels: {
        [projectLabel]: resource.details?.projectControl,
        ...(resource.details?.isolatedProject === true && {
          [isolatedLabel]: isolatedMode,
          [stateLabel]: resource.details?.isolatedStateId,
        }),
      },
      Options: {
        "com.docker.network.bridge.name": resource.details?.bridgeName,
      },
      IPAM: {
        Config: [
          {
            Subnet: resource.details?.networkSubnet,
            Gateway: resource.details?.bridgeGateway,
          },
        ],
      },
    };
  }

  private cleanupReceipt(
    plan: ProvisionPlan,
    resource: OwnedResource,
    networkRules: CleanupReceipt["networkRules"],
    agentResult?: RuntimeNetworkResult,
  ): CleanupReceipt {
    return {
      resourceId: resource.id,
      kind: resource.kind,
      runtime: {
        runtimeIdentityId: plan.identity.runtimeIdentityId,
        connectionRevisionId: plan.identity.connectionRevisionId,
      },
      identity: plan.identity,
      presence: "absent",
      networkRules,
      verifiedAtMs: this.now(),
      ...(agentResult ? { agentResult } : {}),
    };
  }

  private async runtime(
    plan: ProvisionPlan,
    verifyVersions = false,
  ): Promise<RuntimeAccess> {
    const resolved = await this.resolveRuntime(plan);
    const cleanup = plan.cleanupAuthorization?.liveClaim;
    const observationSignal =
      plan.executionPhase === "observe"
        ? plan.observationClaim?.signal
        : undefined;
    const signal = observationSignal ?? cleanup?.signal;
    const runtime: RuntimeAccess =
      signal || plan.provisionClaim || plan.executionPhase === "provision"
        ? {
            ...resolved,
            transport: {
              send: ({ timeoutMs: _timeout, signal: _signal, ...input }) =>
                resolved.transport.send({
                  ...input,
                  ...(signal ? { signal } : this.provisionTiming(plan)),
                }),
            },
          }
        : resolved;
    await this.verifyRuntime(runtime, verifyVersions);
    return runtime;
  }

  /** Revalidates the Engine reached through this same resolved connection. */
  private async verifyRuntime(
    runtime: RuntimeAccess,
    verifyVersions: boolean,
  ): Promise<void> {
    const evidence = await this.request(runtime, "GET", "info");
    if (requiredString(evidence.ID, "Docker Engine ID") !== runtime.engineId)
      throw new Error(
        "The connection authenticates as a different Docker Engine",
      );
    if (verifyVersions) {
      if (
        requiredString(evidence.ServerVersion, "Docker ServerVersion") !==
        runtime.providerEvidence.dockerVersion
      )
        throw new Error(
          "Docker Engine version differs from the verified connection revision",
        );
    }
  }

  /** Uses the durable owner for cancellation, plus a consumer deadline only when one exists. */
  private provisionTiming(
    plan: ProvisionPlan,
  ): { signal: AbortSignal } | { timeoutMs: number } {
    const claim = plan.provisionClaim;
    if (claim) {
      return {
        signal:
          plan.deadlineMs === null
            ? claim.signal
            : AbortSignal.any([
                claim.signal,
                AbortSignal.timeout(this.provisionTimeLeft(plan.deadlineMs)),
              ]),
      };
    }
    if (plan.deadlineMs === null)
      throw new Error("Docker provision requires current operation ownership");
    return { timeoutMs: this.provisionTimeLeft(plan.deadlineMs) };
  }

  /** Long native writes share the allocation's frozen deadline. */
  private provisionTimeLeft(deadlineMs: number): number {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0)
      throw new DockerRequestError({
        provider: "docker",
        stage: "docker_request",
        category: "timeout",
      });
    return remaining;
  }

  private async projectProcess(
    runtime: RuntimeAccess,
    detail: Json,
    waiting: boolean,
  ): Promise<void> {
    const id = requiredString(detail.Id, "project container");
    for (let i = 0; i < 12; i++) {
      const top = await this.request(
        runtime,
        "GET",
        `containers/${id}/top?ps_args=-eo%20pid%2Ccomm`,
      );
      const process = projectPid(top, record(detail.State).Pid);
      if (
        waiting
          ? process === "hitchlet-wait"
          : process !== "hitchlet-wait" && process !== initName
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Unconfirmed project startup");
  }

  private peerIO(runtime: RuntimeAccess, plan: ProvisionPlan): PeerIO {
    return {
      managementDenyRules: runtime.managementDenyRules,
      inventory: () => this.requestArray(runtime, "containers/json?all=true"),
      request: (method, path, body, allowed) =>
        // Observation and cleanup already carry their own live signal on
        // runtime.transport. They do not own a provisioning deadline.
        this.request(
          runtime,
          method,
          path,
          body,
          allowed,
          plan.executionPhase === "observe" || plan.executionPhase === "cleanup"
            ? undefined
            : plan,
        ),
      startExec: async (id, stdin, beforeStart) => {
        if (!/^[0-9a-f]{64}$/.test(id))
          throw new Error("Invalid peer exec identity");
        await this.assertEngineIdentity(runtime);
        if (beforeStart) await beforeStart();
        const result = await runtime.transport.send({
          method: "POST",
          path: `exec/${id}/start`,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ Detach: false, Tty: !stdin }),
          ...(stdin && { execInput: stdin }),
          ...(plan.executionPhase === "observe" && plan.observationClaim
            ? { signal: plan.observationClaim.signal }
            : this.provisionTiming(plan)),
        });
        if (!result.ok) throw new Error("Peer command failed");
        return result.text();
      },
    };
  }

  private async request(
    runtime: RuntimeAccess,
    method: string,
    path: string,
    body?: unknown,
    allowed: readonly number[] = [],
    plan?: ProvisionPlan,
  ): Promise<Json> {
    if (method !== "GET") await this.assertEngineIdentity(runtime);
    const timing = plan ? this.provisionTiming(plan) : { timeoutMs: 15_000 };
    const stage = requestStage(path, method);
    const response = await runtime.transport
      .send({
        method,
        path,
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...timing,
      })
      .catch((error: unknown) => {
        throw new DockerRequestError({
          provider: "docker",
          stage,
          category: failureCategory(error, "transport_error"),
        });
      });
    if (!response.ok && !allowed.includes(response.status)) {
      // Only a fixed short class is retained; the upstream body is never logged or saved.
      const remote = await response.text().catch(() => "");
      throw new DockerRequestError({
        provider: "docker",
        stage,
        category: failureCategory(remote, "http_error"),
        statusCode: response.status,
        ...(/no space left on device|\bENOSPC\b/i.test(remote) && {
          reasonCode: "runtime_disk_full",
        }),
      });
    }
    if (
      response.status === 204 ||
      response.status === 304 ||
      response.status === 404
    )
      return {};
    const text = await response.text();
    if (!text) return {};
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new DockerRequestError({
        provider: "docker",
        stage,
        category: "invalid_response",
        statusCode: response.status,
      });
    }
    if (Array.isArray(value))
      throw new DockerRequestError({
        provider: "docker",
        stage,
        category: "invalid_response",
        statusCode: response.status,
      });
    return record(value);
  }

  private async requestArray(
    runtime: RuntimeAccess,
    path: string,
  ): Promise<unknown[]> {
    const response = await runtime.transport.send({
      method: "GET",
      path,
      headers: { Accept: "application/json" },
      timeoutMs: 15_000,
    });
    if (!response.ok)
      throw new Error(`Docker list request failed (${response.status})`);
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error("Docker returned invalid Docker list JSON");
    }
    if (!Array.isArray(value))
      throw new Error("Docker inventory response is not a complete list");
    return value;
  }

  private async assertEngineIdentity(runtime: RuntimeAccess): Promise<void> {
    const response = await runtime.transport.send({
      method: "GET",
      path: "info",
      headers: { Accept: "application/json" },
      timeoutMs: 10_000,
    });
    if (!response.ok)
      throw new Error(
        `Docker Engine identity preflight failed (${response.status})`,
      );
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error("Docker Engine identity preflight returned invalid JSON");
    }
    if (
      requiredString(record(value).ID, "Docker Engine ID") !== runtime.engineId
    )
      throw new Error(
        "Docker endpoint now authenticates as a different Docker Engine",
      );
  }

  private async putArchive(
    runtime: RuntimeAccess,
    path: string,
    archive: Buffer,
    plan: ProvisionPlan,
  ): Promise<void> {
    await this.assertEngineIdentity(runtime);
    const response = await runtime.transport.send({
      method: "PUT",
      path,
      headers: { "content-type": "application/x-tar" },
      body: archive,
      ...this.provisionTiming(plan),
    });
    if (!response.ok)
      throw new Error(`Docker bootstrap file copy failed (${response.status})`);
  }
  private async getArchive(
    runtime: RuntimeAccess,
    path: string,
    plan: ProvisionPlan,
  ): Promise<Buffer> {
    const response = await runtime.transport.send({
      method: "GET",
      path,
      ...this.provisionTiming(plan),
    });
    if (!response.ok)
      throw new Error(`Docker file readback failed (${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  }

  private async inspectImage(
    runtime: RuntimeAccess,
    ref: string,
    digest: string,
    architecture: string,
    expectedId: unknown,
  ): Promise<Json | undefined> {
    const images = new DockerImages(runtime.transport, runtime.imageRelay);
    return (
      await images.inspect({ ref, digest, architecture }, 15_000, expectedId)
    )?.details;
  }

  private networkPlan(
    plan: ProvisionPlan,
    runtime: DockerPolicyRuntime,
    networkId: string,
    networkName: string,
    containerIds: string[],
    publishedPortsOverride?: RuntimeNetworkPlan["publishedPorts"],
    container?: Json,
    network?: Json,
    memberLinks?: RuntimeNetworkPlan["memberLinks"],
    groupResources: readonly OwnedResource[] = plan.cleanupResources ?? [],
  ): RuntimeNetworkPlan {
    const activeBindings = record(
      container && record(container.NetworkSettings).Ports,
    );
    const endpoint =
      Object.keys(activeBindings).length > 0
        ? activeBindings
        : record(container && record(container.HostConfig).PortBindings);
    const publishedPorts =
      publishedPortsOverride ??
      Object.entries(endpoint).flatMap(([key, bindings]) => {
        const match = /^(\d+)\/(tcp|udp)$/.exec(key);
        if (!match || !Array.isArray(bindings)) return [];
        return bindings.map((raw) => {
          const binding = record(raw);
          return {
            containerId: requiredString(container!.Id, "container ID"),
            protocol: match[2] as "tcp" | "udp",
            containerPort: Number(match[1]),
            hostAddress: requiredString(
              binding.HostIp,
              "published host address",
            ),
            hostPort: Number(binding.HostPort),
          };
        });
      });
    const n = plan.resolved.network;
    const savedLinks = plan.cleanupResources?.find(
      (r) => r.kind === "network_policy",
    )?.details?.memberLinks;
    const links =
      memberLinks ??
      (savedLinks === undefined
        ? undefined
        : runtimeMemberLinkSchema.array().parse(savedLinks));
    const allocatedSubnet = subnetAddress(network);
    if (!cidrContains(runtime.networkCidrBase, allocatedSubnet))
      throw new Error(
        "Docker allocated a bridge subnet outside the configured node network pool",
      );
    const origin = record(network?.Labels)[projectLabel];
    const isolated = record(network?.Labels)[isolatedLabel] === isolatedMode;
    const workload =
      isolated && plan.containerGroup
        ? groupResources.find(
            (r) =>
              r.kind === "container" &&
              r.ownership === "owned" &&
              r.details?.memberName === "workload",
          )
        : undefined;
    if (isolated && plan.containerGroup && containerIds.length && !workload)
      throw Error("Missing isolated group workload binding");
    const control =
      !isolated && typeof origin === "string" ? [controlRule(origin)] : [];
    return buildRuntimeNetworkPlan({
      installationId: plan.identity.installationId,
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      nativeEngineId: runtime.engineId,
      allocationId: plan.identity.allocationId,
      generation: plan.identity.generation,
      operationId: plan.identity.operationId,
      controlVersion: plan.identity.controlVersion,
      networkId,
      networkName,
      networkSubnet: allocatedSubnet,
      ...(isolated && { isolatedProject: true as const }),
      ...(workload && { isolatedWorkloadId: workload.id }),
      ...(isolated &&
        typeof record(network?.Labels)[stateLabel] === "string" && {
          isolatedStateId: String(record(network?.Labels)[stateLabel]),
        }),
      containerIds,
      ...(links === undefined ? {} : { memberLinks: links }),
      bridgeInterface:
        typeof record(network?.Options)["com.docker.network.bridge.name"] ===
          "string" && record(network?.Options)["com.docker.network.bridge.name"]
          ? String(record(network?.Options)["com.docker.network.bridge.name"])
          : `br-${networkId.slice(0, 12)}`,
      bridgeGateway: gatewayAddress(network),
      userlandProxy: runtime.userlandProxy,
      publishedPorts,
      grantId: n.grantId,
      networkRevisionId: n.revisionId,
      frozenDenyRevisionId: n.frozenPlatformDenyRevisionId,
      effectiveDenyRevisionId: runtime.effectiveDenyRevisionId,
      ingressSourceCidrs: [...n.allowedIngressSourceCidrs],
      egress: [...n.allowedEgress, ...control].map((rule) => ({
        ...rule,
        ports: [...rule.ports],
      })),
      managementDeny: [
        ...runtime.managementDenyRules,
        ...n.managementDenyRules,
      ].map((r) => ({
        cidr: r.cidr,
        protocol: r.protocol,
        ports: r.ports === "any" ? "any" : [...r.ports],
      })),
    });
  }

  private async agentCommand(
    plan: ProvisionPlan,
    runtime: DockerPolicyRuntime,
    network: RuntimeNetworkPlan,
    kind: RuntimeNetworkCommand["kind"],
  ): Promise<RuntimeNetworkResult> {
    const observation =
      plan.executionPhase === "observe" && kind === "network.inspect"
        ? plan.observationClaim
        : undefined;
    const claim = observation ?? plan.cleanupAuthorization?.liveClaim;
    claim?.signal.throwIfAborted();
    const deadlineMs = claim
      ? await claim.renew()
      : await provisionCommandDeadline(plan);
    claim?.signal.throwIfAborted();
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= this.now())
      throw new Error("Network operation deadline has expired");
    const saved =
      network.isolatedProject &&
      (kind === "network.revoke" || kind === "network.remove")
        ? plan.cleanupResources?.find(
            (r) =>
              r.kind === "container" &&
              r.ownership === "owned" &&
              (network.isolatedWorkloadId
                ? r.id === network.isolatedWorkloadId
                : !network.containerIds.length ||
                  r.id === network.containerIds[0]),
          )?.details
        : undefined;
    const peerId = saved?.projectPeerId,
      replacement = saved?.projectReplacementId;
    const metadata = {
      installationId: plan.identity.installationId,
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      agentId: runtime.agentId,
      commandId: randomUUID(),
      operationId: plan.identity.operationId,
      allocationId: plan.identity.allocationId,
      generation: plan.identity.generation,
      controlVersion: plan.identity.controlVersion,
      controllerEpoch: runtime.controllerEpoch,
      deadline: new Date(deadlineMs).toISOString(),
      plan: {
        ...network,
        ...(typeof peerId === "string" && { isolatedPeerId: peerId }),
        ...(typeof replacement === "string" && {
          isolatedReplacementId: replacement,
        }),
      },
    };
    if (kind === "network.ensure")
      return runtime.runtimeNetwork.ensure(
        buildRuntimeNetworkCommand({ ...metadata, kind }) as Extract<
          RuntimeNetworkCommand,
          { kind: "network.ensure" }
        >,
      );
    if (kind === "network.inspect")
      return runtime.runtimeNetwork.inspect(
        buildRuntimeNetworkCommand({ ...metadata, kind }) as Extract<
          RuntimeNetworkCommand,
          { kind: "network.inspect" }
        >,
        observation?.signal,
      );
    if (kind === "network.revoke")
      return runtime.runtimeNetwork.revoke(
        buildRuntimeNetworkCommand({ ...metadata, kind }) as Extract<
          RuntimeNetworkCommand,
          { kind: "network.revoke" }
        >,
      );
    return runtime.runtimeNetwork.remove(
      buildRuntimeNetworkCommand({
        ...metadata,
        kind: "network.remove",
      }) as Extract<RuntimeNetworkCommand, { kind: "network.remove" }>,
    );
  }

  private owned(
    plan: ProvisionPlan,
    id: string,
    kind: OwnedResource["kind"],
    detail: Json,
  ): OwnedResource {
    const evidence = {
      artifactDigest: plan.artifact.digest,
      resourcesHash: sha256(plan.resources),
      networkHash: sha256(plan.resolved.network),
      mountsHash: sha256(plan.resolved.mounts),
      accessProtocol: plan.accessProtocol,
    };
    return {
      id,
      kind,
      ownership: "owned",
      identity: plan.identity,
      contractHash: plan.resolved.contractHash,
      evidence,
      details: {
        ...detail,
        nativeName:
          detail.nativeName ??
          (kind === "network_policy"
            ? detail.networkName
            : kind === "volume"
              ? id
              : kind === "container"
                ? detail.name
                : undefined),
      },
    };
  }
}

function assertNetworkResult(
  result: RuntimeNetworkResult,
  plan: ProvisionPlan,
  runtime: DockerPolicyRuntime,
  status: RuntimeNetworkResult["status"],
  hash: string | null,
) {
  if (
    result.status !== status ||
    result.nativeEngineId !== runtime.engineId ||
    result.operationId !== plan.identity.operationId ||
    result.allocationId !== plan.identity.allocationId ||
    result.generation !== plan.identity.generation ||
    result.rulesetHash !== hash
  )
    throw new Error(
      "Runtime Agent network evidence does not match the frozen operation",
    );
}
function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}
function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`Missing ${name}`);
  return value;
}
/** Preserve the original artifact for inspection when Docker stores a local inlet name. */
function containerImageLabels(
  labels: Record<string, string>,
  artifactRef: string,
  nativeRef: string,
): Record<string, string> {
  return nativeRef === artifactRef
    ? labels
    : { ...labels, [dockerArtifactReferenceLabel]: artifactRef };
}

function ownershipLabels(plan: ProvisionPlan): Record<string, string> {
  return containerOwnership(plan.identity, plan.resolved.contractHash);
}

/** The original Docker provision identity, shared by inspection and live memory writes. */
export function containerOwnership(
  identity: ProvisionPlan["identity"],
  contractHash: string,
): Record<string, string> {
  return {
    "io.hitchlet.purpose": identity.purpose,
    "io.hitchlet.installation": identity.installationId,
    "io.hitchlet.runtime": identity.runtimeIdentityId,
    "io.hitchlet.allocation": identity.allocationId,
    "io.hitchlet.generation": String(identity.generation),
    "io.hitchlet.operation": identity.operationId,
    "io.hitchlet.contract": contractHash,
  };
}
function matchesOwnership(labels: Json, plan: ProvisionPlan): boolean {
  const expected = ownershipLabels(plan);
  return Object.entries(expected).every(
    ([key, value]) => labels[key] === value,
  );
}
function hasPartialOwnership(labels: Json, plan: ProvisionPlan): boolean {
  // Installations own many simultaneous allocations. A shared installation
  // label alone never makes another allocation's object a conflict.
  return labels["io.hitchlet.allocation"] === plan.identity.allocationId;
}
function matchesResource(a: OwnedResource, b: OwnedResource): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.contractHash === b.contractHash &&
    a.identity.allocationId === b.identity.allocationId &&
    a.identity.generation === b.identity.generation
  );
}
function resourceName(plan: ProvisionPlan): string {
  return `hitchlet-${plan.identity.allocationId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, 35)}-${plan.identity.generation}`;
}
function dockerArchitecture(value: unknown): string {
  if (value === "x86_64") return "amd64";
  if (value === "aarch64") return "arm64";
  return requiredString(value, "Engine architecture");
}
function gatewayAddress(network?: Json): string {
  const ipam = record(network?.IPAM);
  const configs = Array.isArray(ipam.Config) ? ipam.Config : [];
  const config = record(configs[0]);
  return requiredString(config.Gateway, "Docker bridge gateway");
}
function subnetAddress(network?: Json): string {
  const ipam = record(network?.IPAM);
  const configs = Array.isArray(ipam.Config) ? ipam.Config : [];
  return requiredString(record(configs[0]).Subnet, "Docker network subnet");
}
const requestedIngress = "io.hitchlet.routing-interface";
const trustedInterface = "com.docker.network.bridge.trusted_host_interfaces";

async function nativeIngress(
  plan: ProvisionPlan,
  priorNetwork: OwnedResource | undefined,
  journal: ResourceJournal,
): Promise<string | undefined> {
  // A resumed bridge keeps its original exposure, even if routing was enabled later.
  if (
    !plainBridge(plan) ||
    (priorNetwork && priorNetwork.details?.requestedIngress === undefined)
  )
    return undefined;
  const ingress = await journal.bridgeIngress?.();
  if (ingress !== undefined && !/^wt[0-9]{1,13}$/u.test(ingress))
    throw new Error("Invalid routing interface");
  return ingress;
}

function matchesIngress(network: Json, ingress: string | undefined): boolean {
  return (
    record(network.Labels)[requestedIngress] === ingress &&
    record(network.Options)[trustedInterface] === ingress
  );
}

function groupAliases(ips: { workload: string; gateway: string }) {
  return ["workload:" + ips.workload, "gateway:" + ips.gateway];
}

function matchesGroupProject(
  detail: Json,
  network: Json,
  role: "workload" | "gateway",
) {
  const labels = record(record(detail.Config).Labels),
    expected = record(network.Labels);
  if (
    labels[isolatedLabel] !== expected[isolatedLabel] ||
    labels[stateLabel] !== expected[stateLabel] ||
    labels[projectLabel] !==
      (role === "workload" ? expected[projectLabel] : undefined)
  )
    return false;
  if (expected[isolatedLabel] === undefined)
    return expected[projectLabel] === undefined;
  const host = record(detail.HostConfig),
    ips = groupAddresses(subnetAddress(network), gatewayAddress(network));
  return (
    expected[isolatedLabel] === isolatedMode &&
    typeof expected[projectLabel] === "string" &&
    typeof expected[stateLabel] === "string" &&
    network.Internal === true &&
    containerIpv4(detail, String(network.Name)) === ips[role] &&
    JSON.stringify(host.ExtraHosts) === JSON.stringify(groupAliases(ips)) &&
    JSON.stringify(host.Dns) === JSON.stringify(["127.0.0.1"])
  );
}

function networkFacts(
  network: Json,
  networkId: string,
): Record<string, unknown> {
  const options = record(network.Options);
  return {
    ...(record(network.Labels)[projectLabel] !== undefined && {
      projectControl: record(network.Labels)[projectLabel],
      ...(record(network.Labels)[isolatedLabel] === isolatedMode && {
        isolatedProject: true,
        ...(typeof record(network.Labels)[stateLabel] === "string" && {
          isolatedStateId: record(network.Labels)[stateLabel],
        }),
      }),
    }),
    ...(record(network.Labels)[requestedIngress] !== undefined && {
      requestedIngress: record(network.Labels)[requestedIngress],
    }),
    ...(options[trustedInterface] !== undefined && {
      routingInterface: options[trustedInterface],
    }),
    bridgeName:
      typeof options["com.docker.network.bridge.name"] === "string" &&
      options["com.docker.network.bridge.name"]
        ? options["com.docker.network.bridge.name"]
        : `br-${networkId.slice(0, 12)}`,
    networkSubnet: subnetAddress(network),
    bridgeGateway: gatewayAddress(network),
  };
}
function hasNoAttachedEndpoints(network: Json): boolean {
  const endpoints = network.Containers;
  return (
    endpoints !== null &&
    typeof endpoints === "object" &&
    !Array.isArray(endpoints) &&
    Object.keys(endpoints).length === 0
  );
}
function cidrContains(pool: string, subnet: string): boolean {
  const toNetwork = (
    value: string,
  ): { address: number; prefix: number } | null => {
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(value);
    if (!match) return null;
    const parts = match[1]!.split(".").map(Number),
      prefix = Number(match[2]);
    if (
      parts.some((part) => part < 0 || part > 255) ||
      prefix < 0 ||
      prefix > 32
    )
      return null;
    return {
      address:
        (((parts[0]! * 256 + parts[1]!) * 256 + parts[2]!) * 256 +
          parts[3]!) >>>
        0,
      prefix,
    };
  };
  const base = toNetwork(pool),
    allocated = toNetwork(subnet);
  if (!base || !allocated || base.prefix > allocated.prefix) return false;
  const mask = base.prefix === 0 ? 0 : (0xffffffff << (32 - base.prefix)) >>> 0;
  return (base.address & mask) === (allocated.address & mask);
}
function publishedAccessPort(plan: ProvisionPlan): number {
  return plan.accessProtocol === "vnc" ? 5900 : 22;
}

function bindingsFor(
  plan: ProvisionPlan,
): Record<string, Array<{ HostIp: string; HostPort: string }>> {
  assertDockerRecipe(plan);
  if (plan.accessProtocol === "none") return {};
  const value = createHash("sha256")
    .update(`${plan.identity.allocationId}:${plan.identity.generation}`)
    .digest()
    .readUInt16BE(0);
  const hostPort = String(30_000 + (value % 20_000));
  return {
    [publishedAccessPort(plan) + "/tcp"]: [
      { HostIp: "0.0.0.0", HostPort: hostPort },
    ],
  };
}
function dockerMemoryMatches(plan: ProvisionPlan, memoryMiB: number): boolean {
  const initial = plan.resources.limit.memoryMiB;
  if (
    plan.executionPhase !== "observe" ||
    typeof plan.integritySnapshot !== "string" ||
    plan.containerRole === "gateway" ||
    plan.resources.memoryCeilingMiB === undefined
  )
    return initial === memoryMiB;
  const snapshot = record(JSON.parse(plan.integritySnapshot));
  if (snapshot.memoryExpansion === undefined) return initial === memoryMiB;
  const { initialMiB, confirmedMiB, pendingMiB } =
    memoryExpansionEvidenceSchema.parse(snapshot.memoryExpansion);
  const offset = initialMiB - initial;
  const total = memoryMiB + offset;
  return (
    offset >= 0 &&
    (pendingMiB ?? confirmedMiB) <= plan.resources.memoryCeilingMiB &&
    (total === confirmedMiB || total === pendingMiB)
  );
}

function containerMatchesFrozen(
  container: Json,
  plan: ProvisionPlan,
  image: Json,
  volumeName: string | undefined,
  networkName: string,
  environment?: Readonly<Record<string, string>>,
  networkId?: string,
  checkoutWorkspaces?: readonly DockerWorkspaceInput[],
): boolean {
  const host = record(container.HostConfig);
  const actualCpu =
    Number(host.CpuQuota) > 0 && Number(host.CpuPeriod) > 0
      ? Math.floor((Number(host.CpuQuota) * 1000) / Number(host.CpuPeriod))
      : 0;
  const actualMemory = Math.floor(Number(host.Memory) / (1024 * 1024));
  const mounts = Array.isArray(container.Mounts)
    ? container.Mounts.map(record)
    : [];
  const shares = dockerCpuShares(plan.resources);
  const workspace = mounts.find(
    (mount) => mount.Destination === (plan.ownedVolumeTarget ?? "/workspace"),
  );
  const toolRequired: boolean = hasDockerToolRoot(plan);
  const toolRoot = mounts.find(
    (mount) => mount.Destination === runtimeToolRoot,
  );
  const session = dockerToolSession(plan);
  const loader = session?.musl
    ? mounts.find(
        (mount) =>
          typeof mount.Destination === "string" &&
          /^\/lib\/ld-musl-(?:x86_64|aarch64)\.so\.1$/u.test(mount.Destination),
      )
    : undefined;
  const configuration = record(container.Config);
  if (record(configuration.Labels)[projectLabel] !== undefined) {
    const startup = projectStartup(plan, record(image.Config));
    if (
      Object.entries(startup).some(
        ([key, value]) =>
          JSON.stringify(configuration[key]) !== JSON.stringify(value),
      )
    )
      return false;
  }
  const capAdd = Array.isArray(host.CapAdd) ? host.CapAdd : [];
  const expectedPorts = bindingsFor(plan);
  const actualPorts = record(host.PortBindings);
  const configuredEnv = record(container.Config).Env;
  const actualEnv = Array.isArray(configuredEnv) ? configuredEnv : [];
  return (
    container.Image === image.Id &&
    Object.entries(environment ?? {}).every(([key, value]) =>
      actualEnv.includes(`${key}=${value}`),
    ) &&
    (plan.accessProtocol !== "none" ||
      record(container.Config).User ===
        (plan.containerRole === "gateway" ? "0" : "1000:1000")) &&
    (host.NetworkMode === networkName ||
      (networkId !== undefined && host.NetworkMode === networkId)) &&
    actualCpu === plan.resources.limit.cpuMillis &&
    (shares === undefined || Number(host.CpuShares) === shares) &&
    dockerMemoryMatches(plan, actualMemory) &&
    Number(host.MemorySwap) === Number(host.Memory) &&
    host.Privileged !== true &&
    record(host.Sysctls)["net.ipv6.conf.all.disable_ipv6"] === "1" &&
    record(host.Sysctls)["net.ipv6.conf.default.disable_ipv6"] === "1" &&
    (plan.containerRole !== "gateway" ||
      record(host.Sysctls)["net.ipv4.ip_forward"] ===
        (plan.gatewayIpv4Forwarding ? "1" : undefined)) &&
    Array.isArray(host.Binds) &&
    host.Binds.length === 0 &&
    mounts.length ===
      (checkoutWorkspaces?.length ?? 1) +
        plan.resolved.mounts.length +
        Number(toolRequired) +
        Number(session?.musl === true) &&
    (!toolRequired ||
      (toolRoot?.Type === "bind" &&
        typeof toolRoot.Source === "string" &&
        matchesToolRootSource(toolRoot.Source, plan) &&
        toolRoot.RW === false &&
        toolRoot.Propagation === "rslave")) &&
    matchesDockerToolStartup(plan, image, configuration, environment) &&
    (!session?.musl ||
      (loader?.Type === "bind" &&
        typeof loader.Destination === "string" &&
        typeof toolRoot?.Source === "string" &&
        loader.Source ===
          toolRoot.Source +
            "/.hitchlet/" +
            loader.Destination.slice("/lib/".length) &&
        loader.RW === false &&
        loader.Propagation === "rprivate")) &&
    plan.resolved.mounts.every((expected) =>
      mounts.some(
        (actual) =>
          actual.Type === "bind" &&
          actual.Source === expected.resolvedSourceRef &&
          actual.Destination === expected.target &&
          actual.RW === (expected.mode === "read_write") &&
          actual.Propagation === "rprivate",
      ),
    ) &&
    (checkoutWorkspaces
      ? checkoutWorkspaces.every((expected) =>
          mounts.some(
            (actual) =>
              actual.Type === "volume" &&
              actual.Name === expected.volumeName &&
              actual.Destination === expected.target &&
              actual.RW === true,
          ),
        )
      : workspace?.Type === "volume" &&
        workspace.Name === volumeName &&
        workspace.RW === true) &&
    JSON.stringify(actualPorts) === JSON.stringify(expectedPorts) &&
    Array.isArray(host.CapDrop) &&
    host.CapDrop.includes("ALL") &&
    (plan.containerRole === "gateway"
      ? ["NET_ADMIN", "NET_RAW"]
      : [
          "CHOWN",
          "DAC_OVERRIDE",
          "FOWNER",
          "SETGID",
          "SETUID",
          "SYS_CHROOT",
          "NET_BIND_SERVICE",
        ]
    ).every((cap) => capAdd.includes(cap)) &&
    (plan.containerRole === undefined ||
      capAdd.length === (plan.containerRole === "gateway" ? 2 : 7)) &&
    (plan.containerRole === undefined ||
      JSON.stringify(Array.isArray(host.Devices) ? host.Devices : []) ===
        JSON.stringify(
          plan.containerRole === "gateway"
            ? [
                {
                  PathOnHost: "/dev/net/tun",
                  PathInContainer: "/dev/net/tun",
                  CgroupPermissions: "rw",
                },
              ]
            : [],
        ))
  );
}
function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function assertDockerRecipe(plan: ProvisionPlan) {
  if (
    plainBridge(plan) &&
    (plan.accessProtocol !== "none" ||
      plan.resolved.network.mode !== "isolated_bridge" ||
      plan.resolved.network.verificationRequired !== false ||
      plan.resolved.network.ipv6 !== "disabled" ||
      plan.resolved.network.allowedEgress.length ||
      plan.resolved.network.allowedIngressSourceCidrs.length ||
      plan.resolved.network.managementDenyRules.length)
  )
    throw new Error(
      "Native Docker bridge requires its no-published-access contract",
    );

  if (
    !supportsDockerImageAccess(
      plan.accessProtocol,
      {
        bootstrap: plan.bootstrap,
        ...(plan.containerGroup === undefined
          ? {}
          : { containerGroup: plan.containerGroup }),
      },
      plan.access,
    )
  )
    throw new Error(
      "Only the fixed Docker bootstrap/access recipes are supported by this Provider",
    );
}
function containerPorts(container: Json): Array<{
  protocol: "tcp" | "udp";
  containerPort: number;
  hostAddress: string;
  hostPort: number;
}> {
  return parsePorts(record(record(container.NetworkSettings).Ports));
}

function parsePorts(ports: Json): ReturnType<typeof containerPorts> {
  return Object.entries(ports).flatMap(([key, values]) => {
    const match = /^(\d+)\/(tcp|udp)$/.exec(key);
    if (!match || !Array.isArray(values)) return [];
    return values.flatMap((entry) => {
      const value = record(entry);
      const hostAddress = typeof value.HostIp === "string" ? value.HostIp : "";
      const hostPort = Number(value.HostPort);
      return Number.isSafeInteger(hostPort) && hostPort > 0 && hostAddress
        ? [
            {
              protocol: match[2] as "tcp" | "udp",
              containerPort: Number(match[1]),
              hostAddress,
              hostPort,
            },
          ]
        : [];
    });
  });
}
export function tarFile(name: string, contents: Buffer, mode = 0o600): Buffer {
  const header = Buffer.alloc(512);
  const put = (offset: number, length: number, value: string) =>
    header.write(value.slice(0, length), offset, length, "utf8");
  const octal = (offset: number, length: number, value: number) =>
    put(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  put(0, 100, name);
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, contents.length);
  octal(136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  put(156, 1, "0");
  put(257, 6, "ustar\0");
  put(263, 2, "00");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  put(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  const padded = Buffer.alloc(Math.ceil(contents.length / 512) * 512);
  contents.copy(padded);
  return Buffer.concat([header, padded, Buffer.alloc(1024)]);
}
function readTarFile(archive: Buffer, wanted: string): Buffer {
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = Number.parseInt(
      header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim(),
      8,
    );
    if (!Number.isSafeInteger(size) || size < 0)
      throw new Error("Docker archive has an invalid file size");
    const start = offset + 512;
    if (name === wanted) return archive.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  throw new Error(`Docker archive is missing ${wanted}`);
}

function plainBridge(plan: ProvisionPlan): boolean {
  return plan.resolved.network.enforcement === "docker_bridge";
}
