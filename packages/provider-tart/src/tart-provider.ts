import { provisionCommandDeadline } from "@hitchlet/execution-contract";
import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import ssh2 from "ssh2";
import type { CheckoutDiskSet, ResourceContract } from "@hitchlet/contracts";
import { EngineStorageRevisionSchema } from "@hitchlet/contracts/admin";
import {
  canonicalJson,
  canonicalTartNetworkPlan,
  hasFixedSshEndpoint,
  tartGuestBootstrapReceiptSchema,
  tartGuestBootstrapRequestSchema,
  tartInspectionSchema,
  tartLocalTemplateRefSchema,
  tartNetworkCleanupReceiptSchema,
  tartNetworkObservationSchema,
  tartNetworkPlanSchema,
  tartProjectDiskSchema,
  tartProjectGrantSchema,
  boundEngineStorageSchema,
  tartAllocationOwnerTuple,
  sameVmAllocationOwner,
  matchesVmAllocationObservation,
  tartAllocationIdentitySchema,
  type EffectiveResources,
  type TartAllocationIdentity,
  type TartGuestBootstrapReceipt,
  type TartGuestBootstrapRequest,
  type TartInspection,
  type TartLocalTemplateRef,
  type TartProjectRequest,
  type TartNetworkCleanupReceipt,
  type TartNetworkPlan,
  type TartReconcileRequest,
  type CapturedDiskReceipt,
  type CapturePlan,
  type CheckoutOperationFence,
  type ExecutionRestoreFenceProof,
  type FrozenNetworkIntent,
  type NativeCheckpointRef,
  type StoppedCheckoutProof,
} from "@hitchlet/contracts/internal";
import { VirtualMachine, resourceManifest } from "@hitchlet/environments";

import type {
  CleanupReceipt,
  CreateEffect,
  ExecutionPort,
  Inspection,
  InventoryEvidence,
  OwnedResource,
  ProvisionPlan,
  ReadyReceipt,
  ResourceJournal,
  IVirtualMachineProvider,
} from "@hitchlet/execution-contract";
import type {
  TartCheckoutProbe,
  TartRuntimeHttpClient,
} from "./tart-runtime-client.js";

const { utils: sshUtils } = ssh2;
const EVIDENCE_MAX_AGE_MS = 30_000;

export type TartRuntimePort = Readonly<{
  inspect(identity: TartAllocationIdentity): Promise<TartInspection>;
  reconcile(request: TartReconcileRequest): Promise<TartInspection>;
  projectNetwork?(
    identity: TartAllocationIdentity,
    request: TartProjectRequest,
  ): Promise<TartInspection>;
  bootstrapApply(
    identity: TartAllocationIdentity,
    request: TartGuestBootstrapRequest,
  ): Promise<TartInspection>;
  revokeNetwork(
    identity: TartAllocationIdentity,
    network: TartNetworkPlan,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection>;
  destroy(
    identity: TartAllocationIdentity,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection>;
}>;

export type ResolvedTartRuntime = Readonly<{
  /** Set by the authenticated transport binding, never by a guest report. */
  localRuntime?: boolean;
  runtimeIdentityId: string;
  connectionRevisionId: string;
  artifactDigest: string;
  template: TartLocalTemplateRef;
  runtime: TartRuntimePort;
}>;

export type TartCleanupRuntimePort = Pick<
  TartRuntimePort,
  "inspect" | "revokeNetwork" | "destroy"
>;

export type ResolvedTartCleanupRuntime = Readonly<{
  runtimeIdentityId: string;
  connectionRevisionId: string;
  artifactDigest: string;
  runtime: TartCleanupRuntimePort;
}>;

type TartResolvedIdentity = Pick<
  ResolvedTartRuntime,
  "runtimeIdentityId" | "connectionRevisionId" | "artifactDigest"
>;

export type TartNetworkEvidence = Readonly<{
  runtimeIdentityId: string;
  allocationId: string;
  generation: number;
  revisionId: string;
  contractHash: string;
  reference: string;
  verifiedAt: string;
  expiresAt: string;
}>;

export type TartSshProbeEvidence = Readonly<{
  authenticated: true;
  username: string;
  hostKeyFingerprint: string;
  clientPublicKeyFingerprint: string;
  guestOS: "linux" | "macos";
  architecture: "arm64";
  scratchWritable: true;
  guestOsRelease?: string;
  /** Optional authenticated guest observation; scratch remains best-effort. */
  observedScratchMiB?: number;
}>;

type VerifyCheckoutCapabilities = NonNullable<
  ExecutionPort["verifyCheckoutCapabilities"]
>;
type ReclaimStorageReplica = NonNullable<
  ExecutionPort["reclaimStorageReplica"]
>;
type CheckoutVerification = NonNullable<
  Awaited<ReturnType<VerifyCheckoutCapabilities>>
>;
type TartVerificationProbe = Omit<
  TartCheckoutProbe,
  "challengeId" | "request"
> & {
  request: Omit<TartReconcileRequest, "identity">;
};

export type TartCheckoutPort = Readonly<{
  captureStoppedCheckout(plan: CapturePlan): Promise<StoppedCheckoutProof>;
  restoreNative(
    checkpoint: NativeCheckpointRef,
    previous: CheckoutOperationFence,
    next: CheckoutOperationFence,
    disks: CheckoutDiskSet,
    network: FrozenNetworkIntent,
    resources: ResourceContract,
  ): Promise<ExecutionRestoreFenceProof>;
  /** Supplies challenge-authorized native probes for the registered Runtime. */
  resolveVerificationRuntime?(
    ...input: Parameters<VerifyCheckoutCapabilities>
  ): Promise<
    | Readonly<{
        runtime: TartRuntimeHttpClient;
        probes: readonly TartVerificationProbe[];
      }>
    | undefined
  >;
  /** Resolves and revalidates the current Storage grant using the original Runtime route. */
  resolveReclaimRuntime?(
    ...input: Parameters<ReclaimStorageReplica>
  ): Promise<TartRuntimeHttpClient | undefined>;
}>;

export type TartExecutionProviderOptions = Readonly<{
  resolveRuntime(plan: ProvisionPlan): Promise<ResolvedTartRuntime>;
  resolveCleanupRuntime(
    plan: ProvisionPlan,
    authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
  ): Promise<ResolvedTartCleanupRuntime>;
  /** Bound to the qualified Runtime and Storage replica registration for this provider. */
  checkout?: TartCheckoutPort;
  accessMaterials: Readonly<{
    getOrCreate(
      allocationId: string,
    ): Promise<
      Readonly<{ privateKey: string; publicKey: string; fingerprint: string }>
    >;
    readExisting(
      allocationId: string,
    ): Promise<
      Readonly<{ privateKey: string; publicKey: string; fingerprint: string }>
    >;
  }>;
  ssh: Readonly<{
    /** Resolves only after host-key confirmation and public-key authentication. */
    verify(
      input: Readonly<{
        host: string;
        port: number;
        username: string;
        privateKey: string;
        hostPublicKey: string;
        hostKeyFingerprint: string;
        clientPublicKeyFingerprint: string;
        guestOS: "linux" | "macos";
        architecture: "arm64";
        includeOsRelease?: boolean;
        deadlineMs: number;
      }>,
    ): Promise<TartSshProbeEvidence>;
  }>;
  now?: () => number;
}>;

/** Controller-side Tart adapter. It makes no platform calls except through injected ports. */
export class TartExecutionProvider implements IVirtualMachineProvider {
  /** Native virtual machine engine used for this provider. */
  public readonly engineKind: "tart" = "tart";

  private readonly now: () => number;

  constructor(private readonly options: TartExecutionProviderOptions) {
    this.now = options.now ?? Date.now;
  }

  async verifyCheckoutCapabilities(
    ...[target, challenge]: Parameters<VerifyCheckoutCapabilities>
  ): ReturnType<VerifyCheckoutCapabilities> {
    if (target.backendKind !== "tart" || target.engineStorageJson === null)
      return;
    const authorized = await this.options.checkout
      ?.resolveVerificationRuntime?.(target, challenge)
      .catch(() => undefined);
    if (
      !authorized?.runtime.matchesCheckoutBinding({
        installationId: target.installationId,
        runtimeIdentityId: target.runtimeIdentityId,
        nativeRuntimeNamespaceId: target.nativeRuntimeId,
        controllerEpoch: target.controllerEpoch,
      })
    )
      return;
    const selected = EngineStorageRevisionSchema.safeParse(
      JSON.parse(target.engineStorageJson),
    );
    if (!selected.success || !selected.data.backingId) return;
    const storage = selected.data;
    const combinations: CheckoutVerification["combinations"][number][] = [];
    const verified = new Set<string>();
    for (const probe of authorized.probes) {
      const { request } = probe;
      if (
        request.engineStorage?.backingId !== storage.backingId ||
        request.engineStorage?.path !== storage.path ||
        request.engineStorage?.kind !== storage.kind ||
        request.engineStorage?.revisionId !== storage.revisionId
      )
        continue;
      const guestOs = request.template.guestOS === "darwin" ? "macos" : "linux";
      const isolated = request.network.mode === "isolated_vm";
      const network = {
        isolation: isolated ? ("isolated" as const) : ("trusted" as const),
        enforcePolicy: isolated,
        managedProject: false,
      };
      const capabilityId = tartCheckoutId([
        challenge.registrationId,
        guestOs,
        network,
        probe.workspaceSlotCount,
      ]);
      if (verified.has(capabilityId)) continue;
      const challengeId = tartCheckoutId([challenge, capabilityId]);
      const observation = await authorized.runtime
        .verifyCheckout({
          ...probe,
          challengeId,
          request: {
            ...request,
            identity: {
              installationId: target.installationId,
              runtimeIdentityId: target.runtimeIdentityId,
              connectionRevisionId: target.connectionRevisionId,
              allocationId: challengeId,
              operationId: challengeId,
              generation: 1,
              controlVersion: 1,
              purpose: "validation",
            },
          },
        })
        .catch(() => undefined);
      if (observation?.status !== "verified") continue;
      combinations.push({
        capabilityId,
        evidenceId: observation.evidenceId,
        kind: "vm",
        architecture: "arm64",
        guestOs,
        accelerators: [],
        network,
        networkEvidenceId: observation.networkEvidenceId,
        capturePlan: observation.capturePlan,
        stopped: observation.stopped,
        restoredDisks: observation.restoredDisks,
        cleanupEvidenceId: observation.cleanupEvidenceId,
      });
      verified.add(capabilityId);
    }
    if (combinations.length === 0) return;
    return {
      source: challenge,
      completionEvidenceId: tartCheckoutId([
        challenge,
        ...combinations.map(({ evidenceId }) => evidenceId).sort(),
      ]),
      combinations,
    };
  }

  async reclaimStorageReplica(
    ...[grant]: Parameters<ReclaimStorageReplica>
  ): ReturnType<ReclaimStorageReplica> {
    const { origin, locationRef, replicaId } = grant;
    if (
      origin.backendKind !== "tart" ||
      grant.target.kind !== "version" ||
      !locationRef.startsWith("tart-local:")
    )
      return { kind: "unsupported" };
    const { identity, nativeRuntimeNamespaceId, saveFence } = origin;
    if (
      !locationRef.startsWith("tart-local:" + nativeRuntimeNamespaceId + ":") ||
      saveFence.allocationId !== identity.allocationId ||
      saveFence.generation !== identity.generation ||
      saveFence.controlVersion !== identity.controlVersion
    )
      return { kind: "unknown" };
    const runtime = await this.options.checkout
      ?.resolveReclaimRuntime?.(grant)
      .catch(() => undefined);
    if (
      !runtime?.matchesCheckoutBinding({
        installationId: identity.installationId,
        runtimeIdentityId: identity.runtimeIdentityId,
        nativeRuntimeNamespaceId,
      })
    )
      return { kind: "unknown" };
    const operationId = tartCheckoutId([
      "reclaim",
      saveFence,
      replicaId,
      locationRef,
    ]);
    const observed = await runtime
      .releaseCheckout(identity, operationId, saveFence, {
        replicaId,
        locationRef,
      })
      .catch(() => undefined);
    return observed
      ? { kind: "absent", grant, evidenceId: observed.evidenceId }
      : { kind: "unknown" };
  }

  async captureStoppedCheckout(
    plan: CapturePlan,
  ): Promise<StoppedCheckoutProof> {
    if (!this.options.checkout)
      throw new Error("Tart checkout capture is unavailable");
    const expected = new Map(
      plan.targets.map((target) => [capturedSlotKey(target.slot), target]),
    );
    if (
      expected.size === 0 ||
      expected.size !== plan.targets.length ||
      (plan.retainExecution && (!plan.checkoutId || !expected.has("system")))
    )
      throw new Error("Tart capture target selection is invalid");
    const proof = await this.options.checkout.captureStoppedCheckout(plan);
    if (
      !isDeepStrictEqual(proof.fence, plan.fence) ||
      !proof.stopPointId ||
      proof.disks.length !== expected.size
    )
      throw new Error(
        "Tart capture write-stop proof did not match the operation",
      );
    for (const disk of proof.disks) {
      const key = capturedSlotKey(disk.slot);
      const target = expected.get(key);
      if (
        !target ||
        disk.parentVersionId !== target.parentVersionId ||
        disk.replicaId !== target.replicaId ||
        disk.stopPointId !== proof.stopPointId ||
        !disk.evidenceId ||
        !Number.isSafeInteger(disk.logicalBytes) ||
        disk.logicalBytes < 1
      )
        throw new Error(
          "Tart capture disk proof did not match its reserved target",
        );
      expected.delete(key);
    }
    const checkpoint = proof.nativeCheckpoint;
    if (
      checkpoint &&
      (!plan.retainExecution ||
        checkpoint.checkoutId !== plan.checkoutId ||
        checkpoint.stopPointId !== proof.stopPointId ||
        checkpoint.scope.kind !== "same_host")
    )
      throw new Error("Tart checkpoint did not match its reserved checkout");
    return proof;
  }

  async restoreNative(
    ...args: Parameters<TartCheckoutPort["restoreNative"]>
  ): Promise<ExecutionRestoreFenceProof> {
    const [checkpoint, previous, next, , , resources] = args;
    if (
      !this.options.checkout ||
      checkpoint.scope.kind !== "same_host" ||
      previous.leaseId === next.leaseId ||
      previous.allocationId === next.allocationId ||
      resources.accelerators.length > 0
    )
      throw new Error(
        "Tart native checkpoint is unavailable for this lease and placement",
      );
    const proof = await this.options.checkout.restoreNative(...args);
    if (
      !isDeepStrictEqual(proof.checkpoint, checkpoint) ||
      !isDeepStrictEqual(proof.previous, previous) ||
      !isDeepStrictEqual(proof.next, next) ||
      proof.previousAccessRevoked !== true ||
      proof.writesFenced !== true ||
      !proof.evidenceId ||
      !proof.writableBranchId
    )
      throw new Error(
        "Tart execution restore proof did not match the new lease fence",
      );
    return proof;
  }

  async create(
    plan: ProvisionPlan,
    journal: ResourceJournal,
  ): Promise<readonly OwnedResource[]> {
    assertProvisionPhase(plan);
    assertSupportedPlan(plan);
    const resolved = await this.runtime(plan);
    if (
      plan.guestProject &&
      (!journal.guestNetwork || !resolved.runtime.projectNetwork)
    )
      throw new Error("Tart project enrollment is unavailable");
    const identity = tartIdentity(plan);
    const networkPlan = tartNetworkPlanFor(plan);
    let observed = tartInspectionSchema.parse(
      await resolved.runtime.inspect(identity),
    );
    assertInspectionOwner(observed, identity);
    if (observed.presence === "unknown")
      throw new Error("Tart VM ownership is unknown");

    const effect: CreateEffect = {
      kind: "vm",
      name: tartVmName(identity),
      requestHash: sha256({
        identity,
        artifactDigest: plan.artifact.digest,
        template: resolved.template,
        resources: tartResources(plan),
        network: networkPlan,
      }),
    };
    requireJournal(journal);
    if (observed.presence === "absent") await journal.beforeCreate(effect);
    else {
      assertOwnedVmShape(observed, plan);
      await journal.recordCreated(this.ownedVm(plan, resolved, observed));
    }
    await journal.assertActive();

    const project = plan.projectDisk
      ? {
          disk: tartProjectDiskSchema.parse(plan.projectDisk),
          storage: boundEngineStorageSchema.parse(
            plan.retainedProjectStorage ?? plan.engineStorage,
          ),
        }
      : undefined;
    // Reconcile checks an existing manifest before any clone and repairs only that owned VM.
    const reconciled = tartInspectionSchema.parse(
      await resolved.runtime.reconcile({
        identity,
        ...(plan.engineStorage
          ? {
              engineStorage: {
                ...plan.engineStorage,
                requiredMiB: plan.resources.request.scratchMiB,
              },
            }
          : {}),
        ...(project ? { project } : {}),
        template: resolved.template,
        resources: tartResources(plan),
        network: networkPlan,
      }),
    );
    assertInspectionOwner(reconciled, identity);
    if (
      reconciled.presence === "unknown" &&
      reconciled.reason.startsWith("tart_execution_")
    )
      throw new Error(
        `Tart execution restore could not be verified (${reconciled.reason})`,
      );
    observed =
      reconciled.presence === "present"
        ? reconciled
        : tartInspectionSchema.parse(await resolved.runtime.inspect(identity));
    assertInspectionOwner(observed, identity);
    if (observed.presence !== "present")
      throw new Error("Tart VM creation outcome is not verified");
    assertOwnedVmShape(observed, plan);
    const resource = this.ownedVm(plan, resolved, observed);
    await journal.recordCreated(resource);
    if (
      observed.projectEndpoint &&
      !matchesGuestProject(plan, observed.projectEndpoint)
    )
      throw new Error("Tart VM has an unclaimed project endpoint");
    if (!plan.guestProject) return [resource];
    const guest = await journal.guestNetwork?.(resource);
    if (!guest || !matchesGuestProject(plan, guest))
      throw new Error("Tart project membership is unavailable");
    await journal.assertActive();
    const registered = await this.ensureProject(plan, resolved, observed, {
      origin: guest.origin,
      hostname: guest.hostname,
      ...(guest.setupKey && { setupKey: guest.setupKey }),
    });
    await journal.assertActive();
    await guest.confirm(registered.projectEndpoint!.proof);
    const enrolled = this.ownedVm(plan, resolved, registered);
    await journal.recordCreated(enrolled);
    return [enrolled];
  }

  async inspect(plan: ProvisionPlan): Promise<Inspection> {
    let resolved: ResolvedTartRuntime | ResolvedTartCleanupRuntime;
    try {
      assertSupportedPlan(plan);
      resolved =
        plan.executionPhase === "cleanup"
          ? await this.cleanupRuntime(plan)
          : await this.runtime(plan);
    } catch {
      return { presence: "unknown", reason: "runtime_identity_mismatch" };
    }
    const identity = tartIdentity(plan);
    let observed: TartInspection;
    try {
      observed = tartInspectionSchema.parse(
        await resolved.runtime.inspect(identity),
      );
    } catch {
      return { presence: "unknown", reason: "inventory_incomplete" };
    }
    if (!inspectionOwnerMatches(observed, identity))
      return { presence: "unknown", reason: "inventory_incomplete" };
    if (observed.presence === "unknown") {
      if (
        plan.executionPhase === "cleanup" &&
        observed.reason === "owned_project_disk_remains"
      ) {
        const object = plan.cleanupResources?.find(
          (item) =>
            item.kind === "vm" &&
            item.ownership === "owned" &&
            item.id === tartVmName(identity),
        );
        if (object) cleanupVm(plan, object);
        if (object)
          return {
            presence: "present",
            evidence: {
              completeness: "complete",
              runtime: runtimeBinding(plan),
              identity: plan.identity,
              objects: [object],
            },
          };
      }
      return { presence: "unknown", reason: "inventory_incomplete" };
    }
    if (observed.presence === "absent")
      return {
        presence: "absent",
        evidence: {
          completeness: "complete",
          runtime: runtimeBinding(plan),
          identity: plan.identity,
        },
      };
    if (plan.executionPhase === "observe") {
      if (!sameProvisionIdentity(observed.identity, identity))
        return { presence: "unknown", reason: "inventory_incomplete" };
      if (!isResolvedTartRuntime(resolved))
        return { presence: "unknown", reason: "runtime_identity_mismatch" };
      return this.inspectIntegrity(plan, resolved, observed);
    }
    if (!this.vmObservationMatches(observed, plan, resolved))
      return { presence: "unknown", reason: "inventory_incomplete" };
    const object = this.ownedVm(plan, resolved, observed);
    return {
      presence: "present",
      evidence: {
        completeness: "complete",
        runtime: runtimeBinding(plan),
        identity: plan.identity,
        objects: [object],
      },
    };
  }

  private async ensureProject(
    plan: ProvisionPlan,
    resolved: ResolvedTartRuntime,
    current: Extract<TartInspection, { presence: "present" }>,
    request: TartProjectRequest,
  ) {
    const identity = tartIdentity(plan);
    if (
      !resolved.runtime.projectNetwork ||
      identity.purpose !== "tenant" ||
      (plan.artifact.guestOS !== "linux" &&
        plan.artifact.guestOS !== "macos") ||
      tartNetworkPlanFor(plan).mode !== "trusted_nat"
    )
      throw Error("Tart VM project networking is not available");
    const fresh = tartInspectionSchema.parse(
      await resolved.runtime.projectNetwork(identity, request),
    );
    assertInspectionOwner(fresh, identity);
    if (
      fresh.presence !== "present" ||
      !fresh.projectEndpoint ||
      fresh.projectEndpoint.hostname !== request.hostname ||
      fresh.projectEndpoint.origin !== request.origin ||
      current.vmName !== fresh.vmName ||
      current.ipAddress !== fresh.ipAddress ||
      current.sshLoopbackPort !== fresh.sshLoopbackPort ||
      !sameJson(current.bootstrapReceipt, fresh.bootstrapReceipt) ||
      (current.projectEndpoint &&
        !sameJson(current.projectEndpoint, fresh.projectEndpoint))
    )
      throw Error(
        "Tart VM project endpoint did not match the original allocation",
      );
    assertVmObservation(fresh, plan, resolved);
    return fresh;
  }

  async ready(
    plan: ProvisionPlan,
    inventory: InventoryEvidence,
  ): Promise<ReadyReceipt> {
    assertProvisionPhase(plan);
    assertSupportedPlan(plan);
    const resolved = await this.runtime(plan);
    const identity = tartIdentity(plan);
    assertInventory(plan, inventory, resolved);

    const observed = tartInspectionSchema.parse(
      await resolved.runtime.inspect(identity),
    );
    assertInspectionOwner(observed, identity);
    if (observed.presence !== "present")
      throw new Error("Tart VM is not completely present");
    assertVmObservation(observed, plan, resolved);
    assertInventoryVmMatches(inventory, this.ownedVm(plan, resolved, observed));
    // Recovery can reach ready without replaying create. A live NAT address
    // cannot stand in for the project that the tenant requested.
    if (
      !matchesGuestProject(plan, observed.projectEndpoint) ||
      (plan.guestProject && !resolved.runtime.projectNetwork)
    )
      throw new Error("Tart VM project endpoint is not confirmed");

    const network = await this.networkEvidence(plan, observed);
    const materials = await this.options.accessMaterials.getOrCreate(
      identity.allocationId,
    );
    const request = makeBootstrapRequest(
      plan,
      identity,
      network,
      materials.publicKey,
      materials.fingerprint,
      observed.bootstrapEvidenceExpiresAt,
    );
    const bootstrapResult = tartInspectionSchema.parse(
      await resolved.runtime.bootstrapApply(identity, request),
    );
    assertInspectionOwner(bootstrapResult, identity);
    if (
      bootstrapResult.presence !== "present" ||
      bootstrapResult.bootstrapStatus !== "applied" ||
      !bootstrapResult.bootstrapReceipt
    )
      throw new Error("Tart guest bootstrap did not return an applied receipt");
    const receipt = tartGuestBootstrapReceiptSchema.parse(
      bootstrapResult.bootstrapReceipt,
    );
    assertBootstrapReceipt(receipt, request, plan, this.now());

    // Runtime returns an inspection of the committed receipt and live VM.
    assertVmObservation(bootstrapResult, plan, resolved);

    const ssh = await this.options.ssh.verify({
      ...sshEndpoint(bootstrapResult, resolved),
      username: plan.access.account,
      privateKey: materials.privateKey,
      hostPublicKey: receipt.hostPublicKey,
      hostKeyFingerprint: receipt.hostKeyFingerprint,
      clientPublicKeyFingerprint: materials.fingerprint,
      guestOS: tartGuestOS(plan),
      architecture: "arm64",
      includeOsRelease: true,
      deadlineMs: await provisionCommandDeadline(plan),
    });
    if (
      (plan.deadlineMs !== null && this.now() >= plan.deadlineMs) ||
      Date.parse(network.expiresAt) <= this.now() ||
      ssh.authenticated !== true ||
      ssh.username !== plan.access.account ||
      ssh.hostKeyFingerprint !== receipt.hostKeyFingerprint ||
      ssh.clientPublicKeyFingerprint !== materials.fingerprint ||
      ssh.guestOS !== plan.artifact.guestOS ||
      ssh.architecture !== plan.artifact.architecture ||
      ssh.scratchWritable !== true ||
      (ssh.observedScratchMiB !== undefined &&
        (!Number.isSafeInteger(ssh.observedScratchMiB) ||
          ssh.observedScratchMiB < 0))
    )
      throw new Error("Tart SSH readiness evidence does not match the request");

    const finalInspection = tartInspectionSchema.parse(
      await resolved.runtime.inspect(identity),
    );
    assertInspectionOwner(finalInspection, identity);
    if (finalInspection.presence !== "present")
      throw new Error("Tart VM changed during SSH readiness verification");
    assertVmObservation(finalInspection, plan, resolved);
    if (
      !sameJson(finalInspection.projectEndpoint, observed.projectEndpoint) ||
      finalInspection.vmName !== bootstrapResult.vmName ||
      finalInspection.ipAddress !== bootstrapResult.ipAddress ||
      finalInspection.sshLoopbackPort !== bootstrapResult.sshLoopbackPort ||
      !sameJson(finalInspection.bootstrapReceipt, receipt)
    )
      throw new Error(
        "Tart VM readiness facts changed during SSH verification",
      );

    if (finalInspection.projectEndpoint) {
      const { hostname, origin } = finalInspection.projectEndpoint;
      await this.ensureProject(plan, resolved, finalInspection, {
        hostname,
        origin,
      });
    }
    const scratchMiB =
      ssh.observedScratchMiB === undefined
        ? plan.resources.limit.scratchMiB
        : Math.min(plan.resources.limit.scratchMiB, ssh.observedScratchMiB);
    const objects = [this.ownedVm(plan, resolved, finalInspection)];
    const hashes = provisionHashes(plan);
    const effectiveResources: EffectiveResources = {
      limits: {
        cpuMillis: finalInspection.resources.cpus * 1000,
        memoryMiB: finalInspection.resources.memoryMiB,
        scratchMiB,
      },
      cpuEnforcement: "hard",
      memoryEnforcement: "hard",
      scratchEnforcement: "best_effort",
      acceleratorAssignments: [],
    };
    return {
      identity: plan.identity,
      artifactDigest: plan.artifact.digest,
      contractHash: plan.resolved.contractHash,
      ...resourceManifest(plan, objects),
      objectIds: objects.map((item) => item.id).sort(),
      effectiveResources,
      networkRevisionId: plan.resolved.network.revisionId,
      networkContractHash: hashes.networkHash,
      mountContractHash: hashes.mountsHash,
      accessProtocol: "ssh",
      bootstrapComplete: true,
      offlineLeaseEnforcement: "unsupported",
      ...(ssh.guestOsRelease ? { guestOsRelease: ssh.guestOsRelease } : {}),
      access: {
        ...sshEndpoint(finalInspection, resolved),
        username: plan.access.account,
        hostKeyFingerprint: receipt.hostKeyFingerprint,
        clientPublicKeyFingerprint: materials.fingerprint,
      },
    };
  }

  async revokeStop(plan: ProvisionPlan): Promise<void> {
    const resolved = await this.cleanupRuntime(plan);
    const identity = tartIdentity(plan);
    const network = tartNetworkPlanFor(plan);
    const result = tartInspectionSchema.parse(
      await resolved.runtime.revokeNetwork(
        identity,
        network,
        plan.projectDisk?.disposition,
      ),
    );
    assertInspectionOwner(result, identity);
    const resultRules = assertNetworkCleanupReceipt(
      plan,
      network,
      "networkCleanupReceipt" in result
        ? result.networkCleanupReceipt
        : undefined,
    );
    const confirmed = tartInspectionSchema.parse(
      await resolved.runtime.inspect(identity),
    );
    assertInspectionOwner(confirmed, identity);
    const confirmedRules = assertNetworkCleanupReceipt(
      plan,
      network,
      "networkCleanupReceipt" in confirmed
        ? confirmed.networkCleanupReceipt
        : undefined,
    );
    if (resultRules !== confirmedRules)
      throw new Error("Tart network cleanup receipt changed on readback");
    if (
      network.mode === "trusted_nat" &&
      [result, confirmed].some(
        (observation) =>
          (observation.presence === "unknown" &&
            observation.reason !== "owned_project_disk_remains") ||
          (observation.presence === "present" &&
            observation.state !== "stopped"),
      )
    )
      throw new Error("Tart NAT VM stop is not verified");
  }

  async destroy(
    plan: ProvisionPlan,
    resource: OwnedResource,
  ): Promise<CleanupReceipt> {
    const resolved = await this.cleanupRuntime(plan);
    cleanupVm(plan, resource);
    const identity = tartIdentity(plan);
    const result = tartInspectionSchema.parse(
      await resolved.runtime.destroy(identity, plan.projectDisk?.disposition),
    );
    assertInspectionOwner(result, identity);
    if (result.presence === "unknown")
      throw new Error("Tart VM deletion outcome is unknown");
    if (result.presence !== "absent")
      throw new Error("Tart VM remains after deletion request");
    const confirmed = tartInspectionSchema.parse(
      await resolved.runtime.inspect(identity),
    );
    assertInspectionOwner(confirmed, identity);
    if (confirmed.presence !== "absent")
      throw new Error("Tart VM absence is not verified");
    const network = tartNetworkPlanFor(plan);
    const resultRules = assertNetworkCleanupReceipt(
      plan,
      network,
      result.networkCleanupReceipt,
    );
    const confirmedRules = assertNetworkCleanupReceipt(
      plan,
      network,
      confirmed.networkCleanupReceipt,
    );
    if (
      resultRules !== confirmedRules ||
      !sameJson(result.networkCleanupReceipt, confirmed.networkCleanupReceipt)
    )
      throw new Error("Tart network cleanup receipt changed on readback");
    return {
      resourceId: resource.id,
      kind: "vm",
      runtime: runtimeBinding(plan),
      identity: plan.identity,
      presence: "absent",
      networkRules: resultRules,
      verifiedAtMs: this.now(),
    };
  }

  private async runtime(plan: ProvisionPlan): Promise<ResolvedTartRuntime> {
    assertProvisionPhase(plan);
    const resolved = await this.options.resolveRuntime(plan);
    tartLocalTemplateRefSchema.parse(resolved.template);
    if (
      resolved.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
      resolved.connectionRevisionId !== plan.identity.connectionRevisionId ||
      resolved.artifactDigest !== plan.artifact.digest ||
      resolved.template.name !== plan.artifact.ref ||
      resolved.template.source !== "local" ||
      resolved.template.guestArch !== plan.artifact.architecture ||
      resolved.template.guestArch !== "arm64" ||
      resolved.template.guestOS !==
        (plan.artifact.guestOS === "macos" ? "darwin" : "linux")
    )
      throw new Error("Resolved Tart runtime differs from the frozen plan");
    return resolved;
  }

  private async cleanupRuntime(
    plan: ProvisionPlan,
  ): Promise<ResolvedTartCleanupRuntime> {
    assertSupportedPlan(plan);
    const authorization = plan.cleanupAuthorization;
    if (plan.executionPhase !== "cleanup" || !authorization)
      throw new Error("Tart cleanup requires a claimed cleanup operation");
    if (
      authorization.createOperationId !== plan.identity.operationId ||
      !authorization.cleanupOperationId ||
      !authorization.ownerToken ||
      !Number.isSafeInteger(authorization.operationVersion) ||
      authorization.operationVersion < 1
    )
      throw new Error("Tart cleanup authorization does not match the plan");
    const resolved = await this.options.resolveCleanupRuntime(
      plan,
      authorization,
    );
    if (
      resolved.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
      resolved.connectionRevisionId !== plan.identity.connectionRevisionId ||
      resolved.artifactDigest !== plan.artifact.digest
    )
      throw new Error("Tart cleanup runtime differs from the frozen owner");
    return resolved;
  }

  private async inspectIntegrity(
    plan: ProvisionPlan,
    resolved: ResolvedTartRuntime,
    observed: Extract<TartInspection, { presence: "present" }>,
  ): Promise<Inspection> {
    const evidence: InventoryEvidence = {
      completeness: "complete",
      runtime: runtimeBinding(plan),
      identity: plan.identity,
      objects: [this.ownedVm(plan, resolved, observed)],
    };
    const unknown = (): Inspection => ({
      presence: "unknown",
      reason: "inventory_incomplete",
    });
    const lost = (reason: string): Inspection => ({
      presence: "present",
      evidence,
      integrity: { state: "lost", reason },
    });
    if (resolved.artifactDigest !== plan.artifact.digest) return unknown();
    if (observed.vmName !== tartVmName(tartIdentity(plan)))
      return lost("TART_VM_IDENTITY_MISMATCH");
    if (observed.state !== "running") return lost("TART_VM_NOT_RUNNING");
    if (
      observed.resources.cpus !== tartResources(plan).cpus ||
      observed.resources.memoryMiB !== tartResources(plan).memoryMiB
    )
      return lost("TART_VM_RESOURCE_MISMATCH");
    if (observed.networkCleanupReceipt) {
      const receipt = observed.networkCleanupReceipt;
      if (!sameProvisionIdentity(receipt.identity, plan.identity))
        return unknown();
      if (receipt.status === "removed" || receipt.status === "process_exited")
        return lost("TART_NETWORK_REVOKED");
    }
    if (
      observed.bootstrapStatus === "unknown" ||
      observed.bootstrapStatus === "pending"
    )
      return unknown();
    if (observed.bootstrapStatus !== "applied" || !observed.bootstrapReceipt)
      return lost("TART_BOOTSTRAP_NOT_APPLIED");
    const bootstrap = tartGuestBootstrapReceiptSchema.parse(
      observed.bootstrapReceipt,
    );
    if (bootstrap.status !== "applied") return unknown();
    if (!sameProvisionIdentity(bootstrap.identity, plan.identity))
      return unknown();

    const saved = readyReceiptSnapshot(plan.integritySnapshot);
    if (!saved) return unknown();
    const savedIdentity = recordValue(saved.identity);
    const savedAccess = recordValue(saved.access);
    let parsedSavedIdentity: TartAllocationIdentity;
    try {
      parsedSavedIdentity = tartAllocationIdentitySchema.parse(savedIdentity);
    } catch {
      return unknown();
    }
    if (
      !savedIdentity ||
      !savedAccess ||
      !sameProvisionIdentity(parsedSavedIdentity, plan.identity) ||
      saved.artifactDigest !== plan.artifact.digest ||
      saved.contractHash !== plan.resolved.contractHash ||
      saved.networkRevisionId !== plan.resolved.network.revisionId ||
      saved.networkContractHash !== sha256(plan.resolved.network)
    )
      return unknown();
    const username = savedAccess.username;
    const savedHost = savedAccess.host;
    const savedPort = savedAccess.port ?? 22;
    const hostFingerprint = savedAccess.hostKeyFingerprint;
    const clientFingerprint = savedAccess.clientPublicKeyFingerprint;
    if (
      typeof username !== "string" ||
      typeof savedHost !== "string" ||
      !isIPv4(savedHost) ||
      typeof hostFingerprint !== "string" ||
      typeof clientFingerprint !== "string"
    )
      return unknown();
    if (
      bootstrap.nonce !== expectedBootstrapNonce(plan) ||
      bootstrap.projectVolumeId !==
        (plan.projectDisk
          ? tartProjectDiskSchema.parse(plan.projectDisk).base.volumeId
          : undefined) ||
      bootstrap.account !== plan.access.account ||
      username !== plan.access.account ||
      bootstrap.clientPublicKeyFingerprint !== clientFingerprint ||
      bootstrap.hostKeyFingerprint !== hostFingerprint
    )
      return lost("TART_BOOTSTRAP_RECEIPT_MISMATCH");
    const receiptObservedAt = Date.parse(bootstrap.observedAt);
    const receiptEvidenceExpiry = Date.parse(
      bootstrap.networkEvidenceExpiresAt,
    );
    if (
      !Number.isFinite(receiptObservedAt) ||
      !Number.isFinite(receiptEvidenceExpiry) ||
      receiptObservedAt > this.now() ||
      receiptEvidenceExpiry <= receiptObservedAt
    )
      return unknown();

    if (observed.network.status === "unknown") {
      if (
        observed.network.reason === "network_policy_revoked" ||
        observed.network.reason === "network_policy_readback_mismatch"
      )
        return lost("TART_NETWORK_POLICY_MISMATCH");
      return unknown();
    }
    const expectedNetwork = tartNetworkPlanFor(plan);
    if (!sameProvisionIdentity(observed.network.identity, plan.identity))
      return unknown();
    if (
      observed.network.revisionId !== expectedNetwork.revisionId ||
      observed.network.contractHash !== expectedNetwork.contractHash ||
      observed.network.vm.vmName !== observed.vmName
    )
      return lost("TART_NETWORK_POLICY_MISMATCH");
    let currentNetwork: TartNetworkEvidence;
    try {
      currentNetwork = await this.networkEvidence(
        {
          ...plan,
          deadlineMs: Math.min(
            plan.deadlineMs ?? Infinity,
            this.now() + EVIDENCE_MAX_AGE_MS,
          ),
        },
        observed,
      );
    } catch {
      return unknown();
    }
    if (bootstrap.networkEvidenceReference !== currentNetwork.reference)
      return lost("TART_BOOTSTRAP_NETWORK_MISMATCH");
    if (!observed.ipAddress || !isIPv4(observed.ipAddress)) return unknown();
    if (!matchesGuestProject(plan, observed.projectEndpoint)) return unknown();
    if (observed.projectEndpoint) {
      // A stable NAT address proves nothing about the guest project service.
      if (!plan.assertGuestActive) return unknown();
      const { hostname, origin } = observed.projectEndpoint;
      try {
        await plan.assertGuestActive(evidence.objects[0]!);
        await this.ensureProject(plan, resolved, observed, {
          hostname,
          origin,
        });
        await plan.assertGuestActive(evidence.objects[0]!);
      } catch {
        return unknown();
      }
    }
    let endpoint: ReturnType<typeof sshEndpoint>;
    try {
      endpoint = sshEndpoint(observed, resolved);
    } catch {
      return unknown();
    }
    if (endpoint.host === savedHost && endpoint.port === savedPort)
      return { presence: "present", evidence, integrity: { state: "healthy" } };

    let materials: Awaited<
      ReturnType<typeof this.options.accessMaterials.readExisting>
    >;
    let ssh: TartSshProbeEvidence;
    const deadlineMs = Math.min(
      plan.deadlineMs ?? Infinity,
      this.now() + EVIDENCE_MAX_AGE_MS,
    );
    try {
      if (deadlineMs <= this.now()) return unknown();
      materials = await this.options.accessMaterials.readExisting(
        plan.identity.allocationId,
      );
      if (
        deadlineMs <= this.now() ||
        materials.fingerprint !== clientFingerprint
      )
        return unknown();
      ssh = await this.options.ssh.verify({
        ...endpoint,
        username,
        privateKey: materials.privateKey,
        hostPublicKey: bootstrap.hostPublicKey,
        hostKeyFingerprint: hostFingerprint,
        clientPublicKeyFingerprint: clientFingerprint,
        guestOS: tartGuestOS(plan),
        architecture: "arm64",
        deadlineMs,
      });
    } catch {
      return unknown();
    }
    if (
      this.now() >= deadlineMs ||
      ssh.authenticated !== true ||
      ssh.username !== username ||
      ssh.hostKeyFingerprint !== hostFingerprint ||
      ssh.clientPublicKeyFingerprint !== clientFingerprint ||
      ssh.guestOS !== plan.artifact.guestOS ||
      ssh.architecture !== plan.artifact.architecture ||
      ssh.scratchWritable !== true
    )
      return unknown();
    let confirmed: TartInspection;
    try {
      confirmed = tartInspectionSchema.parse(
        await resolved.runtime.inspect(tartIdentity(plan)),
      );
    } catch {
      return unknown();
    }
    if (
      confirmed.presence !== "present" ||
      !sameProvisionIdentity(confirmed.identity, plan.identity) ||
      confirmed.vmName !== observed.vmName ||
      !sameJson(confirmed.projectEndpoint, observed.projectEndpoint) ||
      confirmed.ipAddress !== observed.ipAddress ||
      confirmed.sshLoopbackPort !== observed.sshLoopbackPort ||
      !sameJson(confirmed.bootstrapReceipt, bootstrap)
    )
      return unknown();
    return {
      presence: "present",
      evidence,
      integrity: { state: "healthy" },
      accessEndpointUpdate:
        endpoint.port === 22 && savedPort === 22
          ? { host: endpoint.host }
          : endpoint,
    };
  }

  private async networkEvidence(
    plan: ProvisionPlan,
    observed: Extract<TartInspection, { presence: "present" }>,
  ): Promise<TartNetworkEvidence> {
    const networkPlan = tartNetworkPlanFor(plan);
    const evidence = tartNetworkObservationSchema.parse(observed.network);
    const now = this.now();
    const verifiedAt = Date.parse(evidence.observedAt);
    const expiresAtMs = await provisionCommandDeadline(plan);
    if (networkPlan.mode === "trusted_nat") {
      if (
        evidence.status !== "not_enforced" ||
        evidence.backend !== "nat" ||
        !sameProvisionIdentity(evidence.identity, plan.identity) ||
        evidence.revisionId !== networkPlan.revisionId ||
        evidence.contractHash !== networkPlan.contractHash ||
        evidence.vm.vmName !== observed.vmName ||
        observed.vmName !== tartVmName(tartIdentity(plan)) ||
        !Number.isFinite(verifiedAt) ||
        verifiedAt > now ||
        now - verifiedAt > EVIDENCE_MAX_AGE_MS ||
        expiresAtMs <= now
      )
        throw new Error("Tart NAT identity observation is stale or mismatched");
      return {
        runtimeIdentityId: plan.identity.runtimeIdentityId,
        allocationId: plan.identity.allocationId,
        generation: plan.identity.generation,
        revisionId: plan.resolved.network.revisionId,
        contractHash: sha256(plan.resolved.network),
        reference: `nat:${networkPlan.contractHash}`,
        verifiedAt: evidence.observedAt,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    }
    if (
      evidence.status !== "policy_match" ||
      evidence.backend !== "softnet" ||
      !sameProvisionIdentity(evidence.identity, plan.identity) ||
      evidence.revisionId !== networkPlan.revisionId ||
      evidence.contractHash !== networkPlan.contractHash ||
      evidence.policyHash !== hashSoftnetReadback(evidence.readback) ||
      evidence.vm.vmName !== tartVmName(tartIdentity(plan)) ||
      evidence.vm.vmName !== observed.vmName ||
      !evidence.vm.device ||
      !evidence.vm.inode ||
      !evidence.vm.macAddress ||
      !Number.isSafeInteger(evidence.process.pid) ||
      !Number.isFinite(Date.parse(evidence.process.startedAt)) ||
      evidence.control.transport !== "unix_stream_fd" ||
      evidence.control.connected !== true ||
      !Number.isSafeInteger(evidence.readback.ruleCount) ||
      evidence.readback.ruleCount < 0 ||
      evidence.readback.ruleCount > 8192 ||
      !Number.isFinite(verifiedAt) ||
      verifiedAt > now ||
      now - verifiedAt > EVIDENCE_MAX_AGE_MS ||
      expiresAtMs <= now
    )
      throw new Error("Tart network verification is stale or mismatched");
    return {
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      allocationId: plan.identity.allocationId,
      generation: plan.identity.generation,
      revisionId: plan.resolved.network.revisionId,
      // Keep the ledger's existing network hash distinct from the Tart policy-plan hash.
      contractHash: sha256(plan.resolved.network),
      reference: evidence.policyHash,
      verifiedAt: evidence.observedAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  private ownedVm(
    plan: ProvisionPlan,
    resolved: TartResolvedIdentity,
    observed: Extract<TartInspection, { presence: "present" }>,
    extraDetails: Readonly<Record<string, unknown>> = {},
  ): OwnedResource {
    const hashes = provisionHashes(plan);
    return {
      id: tartVmName(tartIdentity(plan)),
      kind: "vm",
      ownership: "owned",
      identity: plan.identity,
      contractHash: plan.resolved.contractHash,
      evidence: {
        artifactDigest: resolved.artifactDigest,
        resourcesHash: hashes.resourcesHash,
        networkHash: hashes.networkHash,
        mountsHash: hashes.mountsHash,
        accessProtocol: "ssh",
      },
      details: {
        nativeName: tartVmName(tartIdentity(plan)),
        vmName: observed.vmName,
        state: observed.state,
        ipAddress: observed.ipAddress ?? null,
        resources: observed.resources,
        ...(plan.guestProject && {
          guestProject: plan.guestProject,
          guestOs: tartGuestOS(plan),
        }),
        ...(observed.projectEndpoint && {
          projectEndpoint: observed.projectEndpoint,
        }),
        ...(observed.bootstrapReceipt
          ? { bootstrapReceipt: observed.bootstrapReceipt }
          : {}),
        ...extraDetails,
      },
    };
  }

  private vmObservationMatches(
    observed: Extract<TartInspection, { presence: "present" }>,
    plan: ProvisionPlan,
    resolved: TartResolvedIdentity,
  ): boolean {
    return (
      sameVmAllocationOwner(observed.identity, tartIdentity(plan)) &&
      observed.vmName === tartVmName(tartIdentity(plan)) &&
      resolved.artifactDigest === plan.artifact.digest
    );
  }
}

function cleanupVm(plan: ProvisionPlan, resource: OwnedResource): void {
  const vm = new VirtualMachine(resource, plan);
  if (
    vm.nativeId !== tartVmName(tartIdentity(plan)) ||
    vm.identity.operationId !== plan.cleanupAuthorization?.createOperationId ||
    vm.identity.controlVersion > plan.identity.controlVersion
  )
    throw new Error("Tart destroy resource ownership does not match plan");
}

function capturedSlotKey(slot: CapturedDiskReceipt["slot"]): string {
  return slot.kind === "system" ? "system" : "workspace:" + slot.slotId;
}

function matchesGuestProject(
  plan: ProvisionPlan,
  endpoint: Pick<TartProjectRequest, "hostname"> | undefined,
): boolean {
  const project = plan.guestProject;
  return project
    ? endpoint?.hostname === "h-" + project.ticketId.replaceAll("-", "")
    : endpoint === undefined;
}

function assertSupportedPlan(plan: ProvisionPlan): void {
  // Softnet enforcement alone cannot carry an isolated guest's project
  // traffic. Do not clone or report ready until that transport is available.
  if (
    plan.resolved.network.tartProject !== undefined ||
    plan.resolved.network.exit !== undefined ||
    (plan.guestProject && plan.resolved.network.mode !== "trusted_nat")
  )
    throw new Error("Tart isolated project transport is unavailable");
  if (
    (plan.guestProject && plan.identity.purpose !== "tenant") ||
    !["linux", "macos"].includes(plan.artifact.guestOS ?? "") ||
    plan.artifact.architecture !== "arm64" ||
    plan.resources.isolation !== "virtual_machine" ||
    !(plan.resolved.network.mode === "trusted_nat"
      ? plan.resolved.network.enforcement === "tart_nat" &&
        plan.resolved.network.verificationRequired === false &&
        plan.resolved.network.ipv6 === "not_enforced"
      : plan.resolved.network.mode === "isolated_vm" &&
        plan.resolved.network.enforcement === "tart_agent" &&
        plan.resolved.network.verificationRequired === true &&
        plan.resolved.network.ipv6 === "disabled") ||
    plan.bootstrap.mechanism !== "tart-guest-bootstrap-v1" ||
    plan.bootstrap.contractVersion !== "1" ||
    plan.bootstrap.identityReset !== true ||
    plan.access.discovery !== "guest_ipv4" ||
    plan.access.readiness !== "authenticated_ssh" ||
    plan.accessProtocol !== "ssh" ||
    !hasFixedSshEndpoint(plan.access.accessProtocols, plan.access.ports) ||
    plan.resolved.mounts.length > 0 ||
    plan.resources.scratchEnforcement === "required" ||
    plan.resources.accelerators.length > 0
  )
    throw new Error("Tart supports only local isolated SSH virtual machines");
  if (
    plan.resources.request.cpuMillis !== plan.resources.limit.cpuMillis ||
    plan.resources.request.memoryMiB !== plan.resources.limit.memoryMiB ||
    plan.resources.request.scratchMiB !== plan.resources.limit.scratchMiB ||
    plan.resources.limit.cpuMillis % 1000 !== 0
  )
    throw new Error("Tart requires whole-CPU frozen resource limits");
}

function assertProvisionPhase(plan: ProvisionPlan): void {
  if (plan.executionPhase === "cleanup" || plan.cleanupAuthorization)
    throw new Error("Tart cleanup plans cannot create or bootstrap VMs");
}

function tartCheckoutId(value: unknown): string {
  const hash = createHash("sha256").update(canonicalJson(value)).digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    "8" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
}

export function tartNetworkPlanFor(plan: ProvisionPlan): TartNetworkPlan {
  const network = plan.resolved.network;
  const project = network.tartProject;
  if (project !== undefined) {
    tartProjectGrantSchema.parse(network);
    if (
      plan.identity.purpose !== "tenant" ||
      plan.artifact.guestOS !== "linux" ||
      plan.artifact.architecture !== "arm64" ||
      plan.accessProtocol !== "ssh" ||
      !plan.access.allowedSourceCidrs.length ||
      plan.access.ports.length !== 1 ||
      plan.access.ports[0] !== 22
    )
      throw new Error("Tart isolated project requires a Linux SSH guest");
  } else if (network.exit !== undefined) {
    throw new Error("Tart exit has no isolated project grant");
  }
  return tartNetworkPlanFromBinding(network, plan.access);
}

export function tartNetworkPlanFromBinding(
  network: ProvisionPlan["resolved"]["network"],
  access: Pick<ProvisionPlan["access"], "allowedSourceCidrs" | "ports">,
): TartNetworkPlan {
  const unhashed = {
    ...(network.tartProject ? { tartProject: network.tartProject } : {}),
    grantId: network.grantId,
    revisionId: network.revisionId,
    frozenPlatformDenyRevisionId: network.frozenPlatformDenyRevisionId,
    platformDenyRevisionId: network.platformDenyRevisionId,
    mode: network.mode,
    enforcement: network.enforcement,
    ipv6: network.ipv6,
    allowedEgress: network.allowedEgress.map((rule) => ({
      cidr: rule.cidr,
      protocol: rule.protocol,
      ports: [...rule.ports],
    })),
    allowedIngressSourceCidrs: [...network.allowedIngressSourceCidrs],
    accessSourceCidrs: [...access.allowedSourceCidrs],
    accessPorts: [...access.ports],
    managementDenyRules: network.managementDenyRules.map((rule) => ({
      cidr: rule.cidr,
      protocol: rule.protocol,
      ports: rule.ports === "any" ? "any" : [...rule.ports],
    })),
  };
  const contractHash = `sha256:${createHash("sha256")
    .update(canonicalTartNetworkPlan(unhashed))
    .digest("hex")}`;
  return tartNetworkPlanSchema.parse({ ...unhashed, contractHash });
}

function assertNetworkCleanupReceipt(
  plan: ProvisionPlan,
  network: TartNetworkPlan,
  rawReceipt: TartNetworkCleanupReceipt | undefined,
): "removed" | "never_installed" | "not_applicable" {
  if (network.mode === "trusted_nat") {
    if (rawReceipt)
      throw new Error("NAT must not claim a Softnet removal receipt");
    return "not_applicable";
  }
  if (!rawReceipt) throw new Error("Tart network removal outcome is unknown");
  const receipt = tartNetworkCleanupReceiptSchema.parse(rawReceipt);
  const identityMatches = sameProvisionIdentity(
    receipt.identity,
    plan.identity,
  );
  if (
    receipt.backend !== "softnet" ||
    !identityMatches ||
    receipt.revisionId !== network.revisionId ||
    receipt.contractHash !== network.contractHash
  )
    throw new Error("Tart network cleanup receipt does not match the plan");
  if (receipt.status === "not_started") {
    if (receipt.vmName !== tartVmName(tartIdentity(plan)))
      throw new Error("Tart network never-started receipt is not owned");
    return "never_installed";
  }
  if (receipt.status === "process_exited") {
    if (
      receipt.vm.vmName !== tartVmName(tartIdentity(plan)) ||
      receipt.processExitObserved !== true ||
      receipt.vmStopped !== true
    )
      throw new Error("Tart stopped-process receipt is not owned");
    return "removed";
  }
  if (
    receipt.status !== "removed" ||
    receipt.vm.vmName !== tartVmName(tartIdentity(plan)) ||
    receipt.processExitObserved !== true ||
    !receipt.readback ||
    receipt.readback.allow.length !== 0 ||
    !receipt.readback.block.includes("in 0.0.0.0/0") ||
    !receipt.readback.block.includes("out 0.0.0.0/0") ||
    !Number.isSafeInteger(receipt.readback.ruleCount) ||
    receipt.readback.ruleCount < 0 ||
    receipt.readback.ruleCount > 8192
  )
    throw new Error("Tart network removal is not verified");
  return "removed";
}

function tartResources(plan: ProvisionPlan) {
  return {
    cpus: plan.resources.limit.cpuMillis / 1000,
    memoryMiB: plan.resources.limit.memoryMiB,
  };
}

function tartIdentity(plan: ProvisionPlan): TartAllocationIdentity {
  const identity = plan.identity;
  return {
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    connectionRevisionId: identity.connectionRevisionId,
    allocationId: identity.allocationId,
    generation: identity.generation,
    operationId: identity.operationId,
    controlVersion: identity.controlVersion,
    purpose: identity.purpose,
  };
}

function runtimeBinding(plan: ProvisionPlan) {
  return {
    runtimeIdentityId: plan.identity.runtimeIdentityId,
    connectionRevisionId: plan.identity.connectionRevisionId,
  };
}

function sameProvisionIdentity(
  left: TartAllocationIdentity,
  right: TartAllocationIdentity,
): boolean {
  return (
    sameVmAllocationOwner(left, right) &&
    left.operationId === right.operationId &&
    left.controlVersion === right.controlVersion
  );
}

function inspectionOwnerMatches(
  inspection: TartInspection,
  expected: TartAllocationIdentity,
): boolean {
  return matchesVmAllocationObservation(inspection.identity, expected);
}

function assertInspectionOwner(
  inspection: TartInspection,
  expected: TartAllocationIdentity,
): void {
  if (!inspectionOwnerMatches(inspection, expected))
    throw new Error("Tart runtime identity differs from the provision plan");
}

function assertOwnedVmShape(
  observed: Extract<TartInspection, { presence: "present" }>,
  plan: ProvisionPlan,
): void {
  if (
    !sameVmAllocationOwner(observed.identity, tartIdentity(plan)) ||
    observed.vmName !== tartVmName(tartIdentity(plan))
  )
    throw new Error("Tart VM ownership does not match the frozen plan");
}

function sshEndpoint(
  vm: Extract<TartInspection, { presence: "present" }>,
  binding: ResolvedTartRuntime,
) {
  if (!vm.ipAddress) throw Error("Tart VM address unavailable");
  if (vm.sshLoopbackPort === undefined) return { host: vm.ipAddress, port: 22 };
  if (!binding.localRuntime || vm.network.backend !== "nat")
    throw Error("Tart SSH forward requires a local trusted NAT runtime");
  return { host: "127.0.0.1", port: vm.sshLoopbackPort };
}

function assertVmObservation(
  observed: Extract<TartInspection, { presence: "present" }>,
  plan: ProvisionPlan,
  resolved: TartResolvedIdentity,
): void {
  if (
    !sameVmAllocationOwner(observed.identity, tartIdentity(plan)) ||
    observed.identity.controlVersion > plan.identity.controlVersion ||
    (observed.identity.controlVersion === plan.identity.controlVersion &&
      observed.identity.operationId !== plan.identity.operationId) ||
    observed.vmName !== tartVmName(tartIdentity(plan)) ||
    observed.resources.cpus !== tartResources(plan).cpus ||
    observed.resources.memoryMiB !== tartResources(plan).memoryMiB ||
    observed.state !== "running" ||
    !observed.ipAddress ||
    !isIPv4(observed.ipAddress) ||
    resolved.artifactDigest !== plan.artifact.digest
  )
    throw new Error("Tart VM readback differs from the frozen plan");
}

function assertInventory(
  plan: ProvisionPlan,
  inventory: InventoryEvidence,
  resolved: ResolvedTartRuntime,
): void {
  if (
    inventory.completeness !== "complete" ||
    !sameProvisionIdentity(inventory.identity, tartIdentity(plan)) ||
    inventory.runtime.runtimeIdentityId !== resolved.runtimeIdentityId ||
    inventory.runtime.connectionRevisionId !== resolved.connectionRevisionId ||
    inventory.objects.length !== 1
  )
    throw new Error("Tart inventory does not match the frozen plan");
}

function assertInventoryVmMatches(
  inventory: InventoryEvidence,
  current: OwnedResource,
): void {
  const prior = inventory.objects[0];
  if (
    !prior ||
    prior.kind !== "vm" ||
    prior.ownership !== "owned" ||
    prior.id !== current.id ||
    prior.contractHash !== current.contractHash ||
    !sameProvisionIdentity(prior.identity, current.identity) ||
    !sameJson(
      prior.details?.projectEndpoint,
      current.details?.projectEndpoint,
    ) ||
    !sameJson(prior.evidence, current.evidence)
  )
    throw new Error("Tart VM inventory changed before readiness verification");
}

function makeBootstrapRequest(
  plan: ProvisionPlan,
  identity: TartAllocationIdentity,
  network: TartNetworkEvidence,
  clientPublicKey: string,
  clientPublicKeyFingerprint: string,
  frozenEvidenceExpiry?: string,
): TartGuestBootstrapRequest {
  if (fingerprint(clientPublicKey) !== clientPublicKeyFingerprint)
    throw new Error("Tart client key material does not match its fingerprint");
  const nonce = expectedBootstrapNonce(plan);
  return tartGuestBootstrapRequestSchema.parse({
    identity,
    nonce,
    account: plan.access.account,
    clientPublicKey,
    clientPublicKeyFingerprint,
    ...(plan.projectDisk
      ? {
          projectVolumeId: tartProjectDiskSchema.parse(plan.projectDisk).base
            .volumeId,
        }
      : {}),
    networkEvidence: {
      reference: network.reference,
      revisionId: network.revisionId,
      // A worker renewal must not change or extend the original bootstrap request.
      expiresAt:
        frozenEvidenceExpiry &&
        Date.parse(frozenEvidenceExpiry) <= Date.parse(network.expiresAt)
          ? frozenEvidenceExpiry
          : network.expiresAt,
    },
  });
}

function assertBootstrapReceipt(
  receipt: TartGuestBootstrapReceipt,
  request: TartGuestBootstrapRequest,
  plan: ProvisionPlan,
  now: number,
): asserts receipt is Extract<
  TartGuestBootstrapReceipt,
  { status: "applied" }
> {
  if (
    receipt.status !== "applied" ||
    receipt.projectVolumeId !== request.projectVolumeId ||
    !sameProvisionIdentity(receipt.identity, request.identity) ||
    receipt.nonce !== request.nonce ||
    receipt.account !== request.account ||
    receipt.clientPublicKeyFingerprint !== request.clientPublicKeyFingerprint ||
    receipt.networkEvidenceReference !== request.networkEvidence.reference ||
    receipt.networkEvidenceExpiresAt !== request.networkEvidence.expiresAt ||
    Date.parse(receipt.observedAt) > now ||
    (plan.deadlineMs !== null &&
      Date.parse(receipt.observedAt) > plan.deadlineMs) ||
    Date.parse(receipt.networkEvidenceExpiresAt) <= now ||
    (plan.deadlineMs !== null &&
      Date.parse(receipt.networkEvidenceExpiresAt) > plan.deadlineMs) ||
    fingerprint(receipt.hostPublicKey) !== receipt.hostKeyFingerprint
  )
    throw new Error("Tart guest bootstrap receipt does not match the request");
}

function fingerprint(publicKey: string): string {
  const parsed = sshUtils.parseKey(publicKey);
  if (parsed instanceof Error || parsed.isPrivateKey())
    throw new Error("Tart SSH public key is invalid");
  return `SHA256:${createHash("sha256").update(parsed.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
}

function tartVmName(identity: TartAllocationIdentity): string {
  const ownerKey = JSON.stringify(tartAllocationOwnerTuple(identity));
  return `hitchlet-${createHash("sha256").update(ownerKey).digest("hex").slice(0, 32)}`;
}

function provisionHashes(plan: ProvisionPlan) {
  return {
    resourcesHash: sha256(plan.resources),
    networkHash: sha256(plan.resolved.network),
    mountsHash: sha256(plan.resolved.mounts),
  };
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function hashSoftnetReadback(readback: {
  allow: readonly string[];
  block: readonly string[];
}): string {
  return `sha256:${sha256({
    allow: [...readback.allow].sort(),
    block: [...readback.block].sort(),
  })}`;
}

function readyReceiptSnapshot(
  value: unknown,
): Record<string, unknown> | undefined {
  const snapshot =
    typeof value === "string"
      ? (() => {
          try {
            return recordValue(JSON.parse(value));
          } catch {
            return undefined;
          }
        })()
      : recordValue(value);
  return snapshot ? recordValue(snapshot.receipt) : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isResolvedTartRuntime(
  value: ResolvedTartRuntime | ResolvedTartCleanupRuntime,
): value is ResolvedTartRuntime {
  return (
    "template" in value &&
    tartLocalTemplateRefSchema.safeParse(value.template).success
  );
}

function expectedBootstrapNonce(plan: ProvisionPlan): string {
  const identity = tartIdentity(plan);
  return createHash("sha256")
    .update(
      JSON.stringify([
        identity.installationId,
        identity.runtimeIdentityId,
        identity.connectionRevisionId,
        identity.allocationId,
        identity.generation,
        identity.purpose,
        plan.resolved.contractHash,
      ]),
    )
    .digest("base64url");
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function requireJournal(
  journal: ResourceJournal,
): asserts journal is Required<ResourceJournal> {
  if (!journal.beforeCreate || !journal.assertActive || !journal.recordCreated)
    throw new Error("Tart create requires a durable VM resource journal");
}

function tartGuestOS(plan: ProvisionPlan): "linux" | "macos" {
  const os = plan.artifact.guestOS;
  if (os !== "linux" && os !== "macos")
    throw Error("Tart guest OS is unavailable");
  return os;
}
