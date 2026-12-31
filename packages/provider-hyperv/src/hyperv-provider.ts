import {
  hyperVProjectDiskSchema,
  boundEngineStorageSchema,
  canonicalJson,
} from "@hitchlet/contracts/internal";
import type { SshReadinessInput } from "@hitchlet/provider-ssh";
import { enrollProject, observeProject } from "./hyperv-guest-project.js";
import { verifyHyperVCheckoutAccess } from "./hyperv-checkout-readiness.js";
import {
  hyperVQualificationEvidenceId,
  verifyHyperVCheckoutQualification,
  type HyperVCheckoutQualificationScope,
} from "./hyperv-checkout-qualification.js";
import { provisionCommandDeadline } from "@hitchlet/execution-contract";
import { createHash, randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { HYPERV_UBUNTU_PLATFORM_BOOTSTRAP } from "@hitchlet/contracts/admin";
import type { CheckoutDiskSet } from "@hitchlet/contracts";
import {
  hyperVInspectionSchema,
  hyperVGuestBootstrapRequestSchema,
  hyperVGuestBootstrapReceiptSchema,
  hyperVReturnFenceMatches,
  type HyperVInspection,
  type HyperVRequest,
  type HyperVGuestBootstrapRequest,
  type VmAllocationIdentity,
  type CapturePlan,
  type CheckoutOperationFence,
  type ExecutionRestoreFenceProof,
  type FrozenNetworkIntent,
  type NativeCheckpointRef,
  type StoppedCheckoutProof,
  type HyperVCheckoutReplicaRelease,
  type HyperVCheckoutReplicaReleaseProof,
} from "@hitchlet/contracts/internal";
import type { HyperVRuntimeHttpClient } from "./hyperv-runtime-client.js";

import { VirtualMachine, resourceManifest } from "@hitchlet/environments";
import {
  hyperVSshKeyFingerprint as fingerprint,
  probeHyperVInfrastructure,
} from "./hyperv-ssh-readiness.js";
import type {
  ProvisionPlan,
  ResourceJournal,
  OwnedResource,
  InventoryEvidence,
  ReadyReceipt,
  CleanupReceipt,
  Inspection,
  IVirtualMachineProvider,
} from "@hitchlet/execution-contract";

export type HyperVRuntimePort = Readonly<{
  inspect(
    identity: VmAllocationIdentity,
    expectedVmId?: string,
    provisionAttemptId?: string,
  ): Promise<HyperVInspection>;
  reconcile(
    request: HyperVRequest,
    provisionAttemptId?: string,
  ): Promise<HyperVInspection>;
  bootstrapApply(
    request: HyperVGuestBootstrapRequest,
    provisionAttemptId?: string,
  ): Promise<HyperVInspection>;
  stop(
    identity: VmAllocationIdentity,
    projectDisposition?: "save" | "discard",
  ): Promise<HyperVInspection>;
  destroy(
    identity: VmAllocationIdentity,
    orphanedVmId?: string,
    projectDisposition?: "save" | "discard",
  ): Promise<HyperVInspection>;
}>;
export type HyperVSshRelayProfile =
  import("@hitchlet/contracts/admin").HyperVNodeRuntimeConfigInput["sshRelay"];
export type HyperVSshEndpoint = Readonly<{ host: string; port: number }>;
export type HyperVSshEndpointPort = Readonly<{
  ensure(input: {
    identity: VmAllocationIdentity;
    vmId: string;
    guestHost: string;
    profile: NonNullable<HyperVSshRelayProfile>;
    deadlineMs: number;
  }): Promise<HyperVSshEndpoint>;
  close(identity: VmAllocationIdentity): Promise<void>;
}>;
type Binding = {
  runtimeIdentityId: string;
  connectionRevisionId: string;
  artifactDigest: string;
};
export type ResolvedHyperVRuntime = Binding &
  Readonly<{
    template: HyperVRequest["template"];
    switchName: string;
    runtime: HyperVRuntimePort;
    // Storage resolves the physical layers before this point. The existing
    // Runtime operation remains the transport boundary for composition.
    checkout?: Readonly<{
      bindingHash: string;
      workspaces: readonly Readonly<{
        slotId: string;
        diskId: string;
        partitionId: string;
      }>[];
      reconcile: HyperVRuntimePort["reconcile"];
    }>;
    sshRelay?: HyperVSshRelayProfile;
    infrastructureGuest?: Readonly<{
      username: string;
      hostPublicKey: string;
      privateKey: string;
    }>;
  }>;
type ResolvedHyperVProvisionInventory = Binding &
  Readonly<{ runtime: Pick<HyperVRuntimePort, "inspect"> }>;
type HyperVNativeRestore = (
  checkpoint: NativeCheckpointRef,
  previous: CheckoutOperationFence,
  next: CheckoutOperationFence,
  disks: CheckoutDiskSet,
  network: FrozenNetworkIntent,
  resources: ProvisionPlan["resources"],
) => Promise<ExecutionRestoreFenceProof>;

type VerifyCheckout = NonNullable<
  IVirtualMachineProvider["verifyCheckoutCapabilities"]
>;
type ReclaimStorage = NonNullable<
  IVirtualMachineProvider["reclaimStorageReplica"]
>;
export type HyperVCheckoutQualificationPort = Readonly<{
  resolve(
    ...input: Parameters<VerifyCheckout>
  ): Promise<HyperVCheckoutQualificationScope | undefined>;
}>;
export type HyperVCheckoutReclaimPort = Readonly<{
  resolve(grant: Parameters<ReclaimStorage>[0]): Promise<
    | Readonly<{
        runtime: HyperVRuntimeHttpClient;
        original: VmAllocationIdentity;
        release: HyperVCheckoutReplicaRelease;
        revalidate(): Promise<void>;
      }>
    | undefined
  >;
  absent(
    grant: Parameters<ReclaimStorage>[0],
    proof: HyperVCheckoutReplicaReleaseProof,
  ): Awaited<ReturnType<ReclaimStorage>>;
  unknown(
    grant: Parameters<ReclaimStorage>[0],
  ): Awaited<ReturnType<ReclaimStorage>>;
}>;

export type ResolvedHyperVCleanupRuntime = Binding &
  Readonly<{
    runtime: Pick<HyperVRuntimePort, "inspect" | "stop" | "destroy">;
    captureStoppedCheckout?(
      identity: VmAllocationIdentity,
      vmId: string,
      capture: CapturePlan,
    ): Promise<StoppedCheckoutProof>;
    acceptCheckoutStorage?(
      identity: VmAllocationIdentity,
      vmId: string,
      fence: CheckoutOperationFence,
    ): Promise<HyperVInspection>;
  }>;
export type HyperVSshEvidence = Readonly<{
  authenticated: true;
  username: string;
  hostKeyFingerprint: string;
  clientPublicKeyFingerprint: string;
  guestOs: "windows" | "linux";
  architecture: "amd64";
  scratchWritable: true;
  toolDiskVerified?: true;
  projectDiskVerified?: true;
  guestOsRelease?: string;
}>;
export type HyperVExecutionProviderOptions = Readonly<{
  resolveRuntime(
    plan: ProvisionPlan,
    stage?: "create" | "ready",
  ): Promise<ResolvedHyperVRuntime>;
  /** Read the exact allocation without loading template data for a mutation. */
  resolveProvisionInventory(
    plan: ProvisionPlan,
  ): Promise<ResolvedHyperVProvisionInventory>;
  /** Caller verifies the exact durable cleanup Operation and effective credentials; no template/publish qualification needed. */
  resolveCleanupRuntime(
    plan: ProvisionPlan,
    authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
  ): Promise<ResolvedHyperVCleanupRuntime>;
  resolveCaptureAllocation?(
    fence: CheckoutOperationFence,
  ): Promise<ProvisionPlan>;
  checkoutQualification?: HyperVCheckoutQualificationPort;
  checkoutReclaim?: HyperVCheckoutReclaimPort;
  /** The Runtime resolver and lease authority are bound by the composition. */
  restoreNative?: HyperVNativeRestore;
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
  ssh: {
    verify(
      input: Readonly<{
        host: string;
        port: number;
        username: string;
        privateKey: string;
        hostPublicKey: string;
        hostKeyFingerprint: string;
        clientPublicKeyFingerprint: string;
        guestOs: "windows" | "linux";
        architecture: "amd64";
        includeOsRelease?: boolean;
        toolDisk?: HyperVGuestBootstrapRequest["toolDisk"];
        checkWorkspaceWrites?: boolean;
        projectDisk?: boolean;
        deadlineMs: number;
      }>,
    ): Promise<HyperVSshEvidence>;
  };
  endpoints?: HyperVSshEndpointPort;
  verifyInfrastructure?: typeof probeHyperVInfrastructure;
  now?: () => number;
}>;
/** Existing ExecutionPort adapter; native execution and guest initialization remain explicit ports. */
export class HyperVExecutionProvider implements IVirtualMachineProvider {
  /** Native virtual machine engine used for this provider. */
  public readonly engineKind: "hyperv" = "hyperv";

  private readonly now: () => number;
  private readonly provisionAttempts = new WeakMap<ProvisionPlan, string>();
  // Enrollment needs the live create journal. Hand the authenticated
  // result to ready exactly once within this provision attempt.
  private readonly projectAttempts = new WeakMap<
    ProvisionPlan,
    { inventory: InventoryEvidence; ready: ReadyReceipt }
  >();
  constructor(private readonly options: HyperVExecutionProviderOptions) {
    this.now = options.now ?? Date.now;
  }
  async verifyCheckoutCapabilities(
    ...input: Parameters<VerifyCheckout>
  ): ReturnType<VerifyCheckout> {
    const port = this.options.checkoutQualification;
    if (!port) return undefined;
    try {
      const challengeInput = canonicalJson(input);
      const challengeHash = createHash("sha256")
        .update(challengeInput)
        .digest("hex");
      const scope = await port.resolve(...input);
      if (scope?.challengeHash !== challengeHash) return undefined;
      const evidence = await verifyHyperVCheckoutQualification(
        scope,
        this.options.endpoints,
        this.now,
      );
      if (canonicalJson(input) !== challengeInput) return undefined;
      const [systemOnly, multiple] = evidence.cases;
      const { isolation, enforcePolicy, managedProject } = evidence.network;
      const network = { isolation, enforcePolicy, managedProject };
      const networkEvidenceId = hyperVQualificationEvidenceId("network", {
        challengeHash,
        revisionId: evidence.network.revisionId,
        switchName: evidence.network.switchName,
        vmId: multiple.resumedVmId,
        restoredDisks: multiple.restoredDisks,
      });
      const capabilityId = hyperVQualificationEvidenceId("capability", {
        installationId: evidence.installationId,
        runtimeIdentityId: evidence.runtimeIdentityId,
        connectionRevisionId: evidence.connectionRevisionId,
        guestOs: evidence.guestOs,
        artifactId: evidence.artifactId,
        artifactDigest: evidence.artifactDigest,
        resources: evidence.resources,
        storageBackingId: evidence.storageBackingId,
        workspaceLogicalBytes: evidence.workspaceLogicalBytes,
        workspaceSlotCount: multiple.workspaceSlotCount,
        networkRevisionId: evidence.network.revisionId,
        network,
      });
      const evidenceId = hyperVQualificationEvidenceId("combination", {
        challengeHash,
        capabilityId,
        multiple,
        networkEvidenceId,
      });
      return {
        source: input[1],
        completionEvidenceId: hyperVQualificationEvidenceId("completion", {
          challengeHash,
          evidenceId,
          systemOnly,
        }),
        combinations: [
          {
            capabilityId,
            evidenceId,
            kind: "vm",
            architecture: "amd64",
            guestOs: evidence.guestOs,
            accelerators: [],
            network,
            networkEvidenceId,
            capturePlan: multiple.capturePlan,
            stopped: multiple.stopped,
            restoredDisks: [...multiple.restoredDisks],
            cleanupEvidenceId: multiple.cleanupEvidenceId,
          },
        ],
      };
    } catch {
      return undefined;
    }
  }

  async reclaimStorageReplica(
    grant: Parameters<ReclaimStorage>[0],
  ): ReturnType<ReclaimStorage> {
    const port = this.options.checkoutReclaim;
    if (!port) throw Error("Hyper-V checkout reclaim authority unavailable");
    let proof: HyperVCheckoutReplicaReleaseProof;
    try {
      const scope = await port.resolve(grant);
      if (!scope) return port.unknown(grant);
      await scope.revalidate();
      proof = await scope.runtime.releaseCheckoutReplica(
        scope.original,
        scope.release,
      );
      await scope.revalidate();
    } catch {
      return port.unknown(grant);
    }
    return port.absent(grant, proof);
  }
  async resolveMounts(plan: ProvisionPlan) {
    assertPlan(plan);
    return [];
  }
  async create(
    plan: ProvisionPlan,
    journal: ResourceJournal,
  ): Promise<readonly OwnedResource[]> {
    assertNewWork(plan);
    assertPlan(plan);
    this.provisionAttempts.delete(plan);
    this.projectAttempts.delete(plan);
    if (
      plan.guestProject &&
      (!journal.guestNetwork || !journal.reportCreateInventory)
    )
      throw Error("Hyper-V guest project authority missing");
    if (!journal.beforeCreate || !journal.assertActive)
      throw Error("Hyper-V requires a durable resource journal");
    const resolved = await this.runtime(plan, "create");
    const linuxBootstrap =
      plan.artifact.guestOS === "linux" && plan.accessProtocol === "ssh"
        ? (await this.guestIdentity(plan)).identity
        : undefined;
    const projectSeed = plan.guestProject
      ? { linuxProjectOwner: projectOwner(plan) }
      : {};
    const original = journal.initialAbsence;
    if (original) {
      assertIdentity(original.identity, plan.identity);
      if (!equal(original.runtime, binding(plan)))
        throw Error("Hyper-V create inventory runtime changed");
    }
    const project = plan.projectDisk
      ? {
          disk: hyperVProjectDiskSchema.parse(plan.projectDisk),
          storage: boundEngineStorageSchema.parse(
            plan.retainedProjectStorage ?? plan.engineStorage,
          ),
        }
      : undefined;
    if (
      resolved.checkout &&
      (project || !/^sha256:[a-f0-9]{64}$/.test(resolved.checkout.bindingHash))
    )
      throw Error("Hyper-V checkout storage binding changed");
    const prior =
      original &&
      plan.identity.purpose === "tenant" &&
      plan.artifact.guestOS === "windows" &&
      !plan.resources.toolDisk
        ? undefined
        : await inspect(resolved.runtime, plan);
    if (prior?.presence === "unknown")
      throw Error("Hyper-V creation inventory is unknown");
    if (!prior || prior.presence === "absent")
      await journal.beforeCreate({
        kind: "vm",
        name: "hyperv-" + hash(owner(plan.identity)),
        requestHash: hash({
          identity: plan.identity,
          template: resolved.template,
          switchName: resolved.switchName,
          resources: plan.resources,
          ...(plan.engineStorage ? { engineStorage: plan.engineStorage } : {}),
          ...(project ? { project } : {}),
          ...(resolved.checkout
            ? { checkout: resolved.checkout.bindingHash }
            : {}),
          ...(linuxBootstrap ? { linuxBootstrap } : {}),
          ...projectSeed,
        }),
      });
    else await journal.recordCreated(this.resource(plan, prior));
    await journal.assertActive();
    const provisionAttemptId =
      plan.identity.purpose === "tenant" &&
      plan.artifact.guestOS === "windows" &&
      resolved.template.parentDisks &&
      !plan.resources.toolDisk
        ? randomUUID()
        : undefined;
    const request: HyperVRequest = {
      identity: plan.identity,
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
      switchName: resolved.switchName,
      ...(linuxBootstrap ? { linuxBootstrap } : {}),
      ...projectSeed,
      ...(plan.resources.toolDisk ? { toolDisk: plan.resources.toolDisk } : {}),
      resources: {
        cpus: plan.resources.limit.cpuMillis / 1000,
        memoryMiB: plan.resources.limit.memoryMiB,
      },
    };
    const observed = hyperVInspectionSchema.parse(
      resolved.checkout
        ? await resolved.checkout.reconcile(request, provisionAttemptId)
        : provisionAttemptId
          ? await resolved.runtime.reconcile(request, provisionAttemptId)
          : await resolved.runtime.reconcile(request),
    );
    assertIdentity(observed.identity, plan.identity);
    assertVm(observed, plan);
    if (resolved.checkout && observed.vm.templateParentsVerified !== true)
      throw Error("Hyper-V checkout disk closure unconfirmed");
    const resource = this.resource(plan, observed);
    await journal.recordCreated(resource);
    if (plan.guestProject) {
      const inventory: InventoryEvidence = {
        completeness: "complete",
        identity: plan.identity,
        runtime: binding(plan),
        objects: [resource],
      };
      let verified: OwnedResource | undefined;
      const ready = await this.initialize(plan, inventory, async (ssh) => {
        verified = await enrollProject(
          { plan, vm: resource, owner: projectOwner(plan), ssh, now: this.now },
          journal,
        );
      });
      if (!verified) throw Error("Hyper-V guest project not confirmed");
      await journal.assertActive();
      const complete = { ...inventory, objects: [verified] };
      await journal.recordCreated(verified);
      journal.reportCreateInventory!(complete);
      this.projectAttempts.set(plan, {
        inventory: structuredClone(complete),
        ready,
      });
      return complete.objects;
    }
    if (provisionAttemptId)
      this.provisionAttempts.set(plan, provisionAttemptId);
    if (
      plan.identity.purpose === "tenant" &&
      plan.artifact.guestOS === "windows" &&
      !plan.resources.toolDisk
    )
      journal.reportCreateInventory?.({
        completeness: "complete",
        identity: plan.identity,
        runtime: binding(plan),
        objects: [resource],
      });
    return [resource];
  }
  async inspect(plan: ProvisionPlan): Promise<Inspection> {
    let failureReason: Extract<Inspection, { presence: "unknown" }>["reason"] =
      "runtime_resolution_failed";
    try {
      const provisionInventory =
        plan.executionPhase !== "cleanup" &&
        plan.executionPhase !== "observe" &&
        plan.identity.purpose === "tenant" &&
        plan.artifact.guestOS === "windows" &&
        !plan.resources.toolDisk &&
        !plan.projectDisk;
      const provisionRuntime =
        plan.executionPhase === "cleanup" || provisionInventory
          ? undefined
          : await this.runtime(plan);
      const resolved = provisionInventory
        ? await this.provisionInventory(plan)
        : (provisionRuntime ?? (await this.cleanupRuntime(plan)));
      failureReason = "native_inventory_failed";
      const journaled =
        plan.executionPhase === "cleanup"
          ? journaledCleanupVm(plan)
          : undefined;
      const got = await inspect(resolved.runtime, plan, journaled?.id);
      if (journaled && ownedFilesRemain(got))
        return {
          presence: "present",
          evidence: {
            completeness: "complete",
            identity: plan.identity,
            runtime: binding(plan),
            objects: [journaled],
          },
        };
      if (got.presence === "unknown")
        return unknown("native_inventory_incomplete");
      if (got.presence === "absent") {
        if (plan.executionPhase === "cleanup") {
          failureReason = "ssh_endpoint_failed";
          await this.options.endpoints?.close(plan.identity);
        }
        return {
          presence: "absent",
          evidence: {
            completeness: "complete",
            identity: plan.identity,
            runtime: binding(plan),
          },
        };
      }
      if (plan.executionPhase === "observe" && got.vm?.state !== "running")
        return {
          presence: "present",
          evidence: {
            completeness: "complete",
            identity: plan.identity,
            runtime: binding(plan),
            objects: [this.resource(plan, got)],
          },
          integrity: { state: "lost", reason: "native_vm_not_running" },
        };
      if (plan.executionPhase !== "cleanup") {
        failureReason = "native_facts_unverified";
        assertVm(got, plan);
      }
      if (
        plan.executionPhase === "observe" &&
        plan.bootstrap.mechanism === HYPERV_UBUNTU_PLATFORM_BOOTSTRAP &&
        provisionRuntime
      ) {
        assertVm(got, plan);
        failureReason = "ssh_verification_failed";
        const { evidence, observation } = await this.infrastructureEvidence(
          plan,
          provisionRuntime,
          got,
          false,
        );
        return {
          presence: "present",
          evidence: {
            completeness: "complete",
            identity: plan.identity,
            runtime: binding(plan),
            objects: [this.resource(plan, observation)],
          },
          integrity: { state: "healthy" },
          infrastructure: evidence,
        };
      }
      if (plan.executionPhase === "observe" && provisionRuntime) {
        if (
          plan.resources.toolDisk &&
          got.reason === "guest_tool_volume_unconfirmed"
        )
          return unknown("storage_evidence_unverified");
        const receipt = got.bootstrapReceipt;
        failureReason = "access_facts_changed";
        const material = await this.options.accessMaterials.readExisting(
          plan.identity.allocationId,
        );
        if (
          got.bootstrapStatus !== "applied" ||
          !receipt ||
          !material ||
          !got.vm
        )
          return {
            presence: "present",
            evidence: {
              completeness: "complete",
              identity: plan.identity,
              runtime: binding(plan),
              objects: [this.resource(plan, got)],
            },
            integrity: {
              state: "lost",
              reason: "guest_bootstrap_or_access_material_missing",
            },
          };
        assertIdentity(receipt.identity, plan.identity);
        const host = got.vm.ipv4.find(isIPv4);
        if (
          !host ||
          !equal(receipt.toolDisk, plan.resources.toolDisk) ||
          receipt.projectVolumeId !==
            (plan.projectDisk
              ? hyperVProjectDiskSchema.parse(plan.projectDisk).base.volumeId
              : undefined) ||
          receipt.vmId !== got.vm.id ||
          receipt.account !== plan.access.account ||
          receipt.guestOs !== plan.artifact.guestOS ||
          receipt.architecture !== "amd64" ||
          fingerprint(receipt.hostPublicKey) !== receipt.hostKeyFingerprint ||
          fingerprint(material.publicKey) !==
            receipt.clientPublicKeyFingerprint ||
          receipt.clientPublicKeyFingerprint !== material.fingerprint ||
          (plan.deadlineMs !== null && this.now() >= plan.deadlineMs)
        )
          throw Error("Hyper-V observed access facts changed");
        failureReason = "ssh_endpoint_failed";
        const endpoint = await this.endpoint(
          plan,
          provisionRuntime,
          got.vm.id,
          host,
        );
        failureReason = "ssh_verification_failed";
        const probe = await this.options.ssh.verify({
          ...endpoint,
          username: receipt.account,
          privateKey: material.privateKey,
          hostPublicKey: receipt.hostPublicKey,
          hostKeyFingerprint: receipt.hostKeyFingerprint,
          clientPublicKeyFingerprint: material.fingerprint,
          guestOs: receipt.guestOs,
          architecture: "amd64",
          ...(receipt.toolDisk ? { toolDisk: receipt.toolDisk } : {}),
          ...(receipt.projectVolumeId ? { projectDisk: true } : {}),
          checkWorkspaceWrites: false,
          deadlineMs: await provisionCommandDeadline(plan),
        });
        if (
          probe.authenticated !== true ||
          (receipt.projectVolumeId !== undefined &&
            probe.projectDiskVerified !== true) ||
          probe.username !== receipt.account ||
          probe.guestOs !== receipt.guestOs ||
          probe.architecture !== "amd64" ||
          probe.scratchWritable !== true ||
          (receipt.toolDisk && probe.toolDiskVerified !== true) ||
          probe.hostKeyFingerprint !== receipt.hostKeyFingerprint ||
          probe.clientPublicKeyFingerprint !== material.fingerprint ||
          (plan.deadlineMs !== null && this.now() >= plan.deadlineMs)
        )
          throw Error("Hyper-V observed SSH evidence mismatch");
        const projectEndpoint = plan.guestProject
          ? await observeProject({
              plan,
              vm: this.resource(plan, got),
              owner: projectOwner(plan),
              now: this.now,
              ssh: {
                ...endpoint,
                username: receipt.account,
                privateKey: material.privateKey,
                hostPublicKey: receipt.hostPublicKey,
                hostKeyFingerprint: receipt.hostKeyFingerprint,
                clientPublicKeyFingerprint: material.fingerprint,
                deadlineMs: await provisionCommandDeadline(plan),
              },
            })
          : undefined;
        failureReason = "final_native_recheck_failed";
        const final = await inspect(resolved.runtime, plan);
        assertVm(final, plan);
        if (
          final.vm.id !== got.vm.id ||
          !final.vm.ipv4.includes(host) ||
          !equal(final.bootstrapReceipt, receipt)
        )
          throw Error("Hyper-V observed native identity changed");
        const resource = this.resource(plan, final);
        return {
          presence: "present",
          evidence: {
            completeness: "complete",
            identity: plan.identity,
            runtime: binding(plan),
            objects: [
              projectEndpoint
                ? {
                    ...resource,
                    details: { ...resource.details, projectEndpoint },
                  }
                : resource,
            ],
          },
          integrity: { state: "healthy" },
          accessEndpointUpdate: endpoint,
        };
      }
      return {
        presence: "present",
        evidence: {
          completeness: "complete",
          identity: plan.identity,
          runtime: binding(plan),
          objects: [this.resource(plan, got)],
        },
      };
    } catch (error) {
      return unknown(
        error instanceof RuntimeIdentityMismatch
          ? "runtime_identity_mismatch"
          : failureReason,
      );
    }
  }
  /** Freeze the same allocation-owned client key for first boot and delivery. */
  private async guestIdentity(plan: ProvisionPlan) {
    const access = await this.options.accessMaterials.getOrCreate(
      plan.identity.allocationId,
    );
    if (fingerprint(access.publicKey) !== access.fingerprint)
      throw Error("Hyper-V client key fingerprint mismatch");
    return {
      access,
      identity: {
        nonce: hash({
          identity: plan.identity,
          contract: plan.resolved.contractHash,
        }),
        account: plan.access.account,
        clientPublicKey: access.publicKey,
        clientPublicKeyFingerprint: access.fingerprint,
      },
    };
  }
  async ready(
    plan: ProvisionPlan,
    inventory: InventoryEvidence,
  ): Promise<ReadyReceipt> {
    if (!plan.guestProject) return this.initialize(plan, inventory);
    const attempt = this.projectAttempts.get(plan);
    this.projectAttempts.delete(plan);
    assertNewWork(plan);
    assertPlan(plan);
    if (
      !attempt ||
      !equal(attempt.inventory, inventory) ||
      !equal(inventory.objects[0]?.details?.guestProject, plan.guestProject) ||
      (plan.deadlineMs !== null && this.now() >= plan.deadlineMs)
    )
      throw Error("Hyper-V guest project inventory changed");
    plan.provisionClaim?.signal.throwIfAborted();
    return attempt.ready;
  }

  private async initialize(
    plan: ProvisionPlan,
    inventory: InventoryEvidence,
    enroll?: (input: SshReadinessInput) => Promise<void>,
  ): Promise<ReadyReceipt> {
    assertNewWork(plan);
    assertPlan(plan);
    const provisionAttemptId = this.provisionAttempts.get(plan);
    this.provisionAttempts.delete(plan);
    const resolved = await this.runtime(plan, "ready");
    assertIdentity(inventory.identity, plan.identity);
    if (
      inventory.completeness !== "complete" ||
      inventory.runtime.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
      inventory.runtime.connectionRevisionId !==
        plan.identity.connectionRevisionId
    )
      throw Error("Hyper-V ready inventory is incomplete");
    const objects = inventory.objects.filter(
      (o) => o.kind === "vm" && o.ownership === "owned",
    );
    const vm = objects[0];
    if (
      objects.length !== 1 ||
      !vm ||
      vm.contractHash !== plan.resolved.contractHash ||
      !equal(vm.evidence, resourceEvidence(plan))
    )
      throw Error("Hyper-V ready inventory changed");
    assertIdentity(vm.identity, plan.identity);
    const vmId = vm.id;
    const plainWindows =
      plan.artifact.guestOS === "windows" && !plan.resources.toolDisk;
    if (!plainWindows) {
      const before = await inspect(resolved.runtime, plan);
      assertVm(before, plan);
      if (before.vm.id !== vmId) throw Error("Hyper-V ready inventory changed");
      if (plan.bootstrap.mechanism === HYPERV_UBUNTU_PLATFORM_BOOTSTRAP) {
        const { evidence, observation, guestOsRelease } =
          await this.infrastructureEvidence(plan, resolved, before, true);
        return {
          ...this.readyReceipt(plan, observation),
          infrastructure: evidence,
          ...(guestOsRelease ? { guestOsRelease } : {}),
        };
      }
    }
    const { access, identity } = await this.guestIdentity(plan);
    const request = hyperVGuestBootstrapRequestSchema.parse({
      identity: plan.identity,
      vmId,
      ...identity,
      guestOs: plan.artifact.guestOS,
      architecture: plan.artifact.architecture,
      ...(plan.resources.toolDisk ? { toolDisk: plan.resources.toolDisk } : {}),
      ...(plan.projectDisk
        ? {
            projectVolumeId: hyperVProjectDiskSchema.parse(plan.projectDisk)
              .base.volumeId,
          }
        : {}),
    });
    // Ordinary Windows bootstrap checks live ownership, configuration and
    // this exact inventory GUID before touching the guest, then reads it back.
    const got = hyperVInspectionSchema.parse(
      provisionAttemptId
        ? await resolved.runtime.bootstrapApply(request, provisionAttemptId)
        : await resolved.runtime.bootstrapApply(request),
    );
    assertIdentity(got.identity, plan.identity);
    assertVm(got, plan);
    const receipt = hyperVGuestBootstrapReceiptSchema.parse(
      got.bootstrapReceipt,
    );
    if (
      got.bootstrapStatus !== "applied" ||
      got.vm.id !== vmId ||
      (request.guestOs === "linux" &&
        receipt.hostPublicKey !== got.vm.linuxHostPublicKey) ||
      !equal(receipt.toolDisk, request.toolDisk) ||
      receipt.vmId !== vmId ||
      receipt.nonce !== request.nonce ||
      receipt.projectVolumeId !== request.projectVolumeId ||
      receipt.account !== request.account ||
      receipt.guestOs !== request.guestOs ||
      receipt.architecture !== request.architecture ||
      receipt.clientPublicKeyFingerprint !==
        request.clientPublicKeyFingerprint ||
      fingerprint(receipt.hostPublicKey) !== receipt.hostKeyFingerprint
    )
      throw Error("Hyper-V bootstrap receipt mismatch");
    assertIdentity(receipt.identity, plan.identity);
    // Plain Windows bootstrap already returns a fresh matching native VM.
    // Keep a final read after the authenticated SSH probe.
    let readback =
      plainWindows && got.vm.ipv4.some(isIPv4)
        ? got
        : await inspect(resolved.runtime, plan);
    assertVm(readback, plan);
    if (readback.vm.id !== vmId || !equal(readback.bootstrapReceipt, receipt))
      throw Error("Hyper-V bootstrap readback changed");
    const deadline = await provisionCommandDeadline(plan);
    let host: string | undefined;
    let endpoint: HyperVSshEndpoint;
    let ssh: HyperVSshEvidence;
    const waitForAddress =
      request.guestOs === "linux" || resolved.checkout !== undefined;
    for (;;) {
      plan.provisionClaim?.signal.throwIfAborted();
      host = readback.vm.ipv4.find(isIPv4);
      if (host && this.now() < deadline) {
        endpoint = await this.endpoint(plan, resolved, vmId, host);
        try {
          const sshStart = performance.now();
          const sshAt = new Date().toISOString();
          ssh = await this.options.ssh
            .verify({
              ...endpoint,
              username: plan.access.account,
              privateKey: access.privateKey,
              hostPublicKey: receipt.hostPublicKey,
              hostKeyFingerprint: receipt.hostKeyFingerprint,
              clientPublicKeyFingerprint: access.fingerprint,
              guestOs: request.guestOs,
              architecture: "amd64",
              ...(request.toolDisk ? { toolDisk: request.toolDisk } : {}),
              ...(request.projectVolumeId ? { projectDisk: true } : {}),
              includeOsRelease: true,
              deadlineMs: deadline,
            })
            .finally(() => {
              if (process.env.HITCHLET_HYPERV_TIMINGS === "1")
                process.stderr.write(
                  JSON.stringify({
                    hypervTiming: "ssh.verify",
                    target: vmId,
                    at: sshAt,
                    ms: Math.round(performance.now() - sshStart),
                  }) + "\n",
                );
            });
          break;
        } catch (error) {
          if (
            !waitForAddress ||
            !(error instanceof Error) ||
            error.message !== "Hyper-V SSH readiness connection failed"
          )
            throw error;
        }
      }
      if (!waitForAddress || this.now() >= deadline)
        throw Error("Hyper-V SSH endpoint is unavailable");
      await delay(Math.min(1000, deadline - this.now()), undefined, {
        signal: plan.provisionClaim?.signal,
      });
      readback = await inspect(resolved.runtime, plan);
      assertVm(readback, plan);
      if (readback.vm.id !== vmId || !equal(readback.bootstrapReceipt, receipt))
        throw Error("Hyper-V bootstrap readback changed");
    }
    if (
      (plan.deadlineMs !== null && this.now() >= plan.deadlineMs) ||
      ssh.authenticated !== true ||
      (request.projectVolumeId !== undefined &&
        ssh.projectDiskVerified !== true) ||
      ssh.username !== plan.access.account ||
      ssh.hostKeyFingerprint !== receipt.hostKeyFingerprint ||
      ssh.clientPublicKeyFingerprint !== access.fingerprint ||
      ssh.guestOs !== request.guestOs ||
      ssh.architecture !== "amd64" ||
      ssh.scratchWritable !== true ||
      (request.toolDisk && ssh.toolDiskVerified !== true)
    )
      throw Error("Hyper-V authenticated guest facts mismatch");
    if (resolved.checkout)
      await verifyHyperVCheckoutAccess(
        {
          ...endpoint,
          username: plan.access.account,
          privateKey: access.privateKey,
          hostPublicKey: receipt.hostPublicKey,
          hostKeyFingerprint: receipt.hostKeyFingerprint,
          clientPublicKeyFingerprint: access.fingerprint,
          deadlineMs: await provisionCommandDeadline(plan),
        },
        request.guestOs,
        resolved.checkout.workspaces,
      );
    if (enroll)
      await enroll({
        ...endpoint,
        username: plan.access.account,
        privateKey: access.privateKey,
        hostPublicKey: receipt.hostPublicKey,
        hostKeyFingerprint: receipt.hostKeyFingerprint,
        clientPublicKeyFingerprint: access.fingerprint,
        deadlineMs: await provisionCommandDeadline(plan),
      });
    const final = provisionAttemptId
      ? await inspect(resolved.runtime, plan, vmId, provisionAttemptId)
      : await inspect(resolved.runtime, plan);
    assertVm(final, plan);
    if (
      final.vm.id !== vmId ||
      !final.vm.ipv4.includes(host) ||
      !equal(final.bootstrapReceipt, receipt)
    )
      throw Error("Hyper-V endpoint changed during readiness");
    return {
      ...this.readyReceipt(plan, final),
      ...(receipt.guestOs === "windows" &&
      receipt.account === "workspace" &&
      receipt.managedConsole
        ? { managedConsole: true }
        : {}),
      ...(ssh.guestOsRelease ? { guestOsRelease: ssh.guestOsRelease } : {}),
      access: {
        ...endpoint,
        username: plan.access.account,
        hostKeyFingerprint: receipt.hostKeyFingerprint,
        clientPublicKeyFingerprint: access.fingerprint,
      },
    };
  }

  /** Check the management channel and match it to the host's native VM inventory. */
  private async infrastructureEvidence(
    plan: ProvisionPlan,
    resolved: ResolvedHyperVRuntime,
    initial: RunningHyperVInspection,
    waitForBoot: boolean,
  ): Promise<
    Readonly<{
      evidence: NonNullable<ReadyReceipt["infrastructure"]>;
      observation: RunningHyperVInspection;
      guestOsRelease?: string;
    }>
  > {
    const guest = resolved.infrastructureGuest;
    if (!guest)
      throw Error("Hyper-V infrastructure guest credentials are unavailable");
    const hostKeyFingerprint = fingerprint(guest.hostPublicKey);
    const clientPublicKeyFingerprint = fingerprint(guest.privateKey, true);
    const verify =
      this.options.verifyInfrastructure ?? probeHyperVInfrastructure;
    const expires =
      performance.now() +
      (waitForBoot
        ? Math.max(0, (await provisionCommandDeadline(plan)) - this.now())
        : 0);
    let current = initial;
    for (;;) {
      plan.provisionClaim?.signal.throwIfAborted();
      const { id, ipv4, biosUuid, ethernetMac } = current.vm;
      if (id !== initial.vm.id)
        throw Error(
          "Hyper-V infrastructure VM identity changed during readiness",
        );
      const host = ipv4.find(isIPv4);
      if (host && biosUuid && ethernetMac) {
        const actual = await (async () => {
          const endpoint = await this.endpoint(plan, resolved, id, host);
          return verify(
            {
              ...endpoint,
              ...guest,
              hostKeyFingerprint,
              clientPublicKeyFingerprint,
              includeOsRelease: waitForBoot,
              deadlineMs: await provisionCommandDeadline(plan),
            },
            this.now,
          );
        })().catch((error: unknown) => {
          if (!waitForBoot || performance.now() >= expires) throw error;
          return undefined;
        });
        if (actual) {
          if (
            actual.guestSystemUuid !== biosUuid ||
            !actual.ethernetMacs.includes(ethernetMac)
          )
            throw Error(
              "Hyper-V infrastructure guest does not match the native VM identity",
            );
          const observation = await inspect(resolved.runtime, plan);
          assertVm(observation, plan);
          if (
            observation.vm.id !== id ||
            observation.vm.biosUuid !== biosUuid ||
            observation.vm.ethernetMac !== ethernetMac ||
            !observation.vm.ipv4.includes(host) ||
            (plan.deadlineMs !== null && this.now() >= plan.deadlineMs)
          )
            throw Error(
              "Hyper-V infrastructure endpoint changed during readiness",
            );
          return {
            observation,
            ...(actual.guestOsRelease
              ? { guestOsRelease: actual.guestOsRelease }
              : {}),
            evidence: {
              vmId: id,
              guestSystemUuid: biosUuid,
              engineId: actual.engineId,
              guestHost: host,
            },
          };
        }
      }
      if (
        performance.now() >= expires ||
        (plan.deadlineMs !== null && this.now() >= plan.deadlineMs)
      )
        throw Error(
          "Hyper-V infrastructure Ubuntu boot did not expose its native Docker Engine",
        );
      await delay(Math.min(1_000, Math.max(1, expires - performance.now())));
      const refreshed = await inspect(resolved.runtime, plan);
      assertVm(refreshed, plan);
      current = refreshed;
    }
  }

  /** Construct the common VM receipt after provider-owned readiness checks. */
  private readyReceipt(
    plan: ProvisionPlan,
    final: RunningHyperVInspection,
  ): ReadyReceipt {
    return {
      identity: plan.identity,
      artifactDigest: plan.artifact.digest,
      contractHash: plan.resolved.contractHash,
      ...resourceManifest(plan, [this.resource(plan, final)]),
      objectIds: [final.vm.id],
      effectiveResources: {
        limits: {
          cpuMillis: final.vm.cpus * 1000,
          memoryMiB: final.vm.memoryMiB,
          scratchMiB: plan.resources.limit.scratchMiB,
        },
        cpuEnforcement: "hard",
        memoryEnforcement: "hard",
        scratchEnforcement: "best_effort",
        acceleratorAssignments: [],
      },
      networkRevisionId: plan.resolved.network.revisionId,
      networkContractHash: hash(plan.resolved.network),
      mountContractHash: hash(plan.resolved.mounts),
      accessProtocol: plan.accessProtocol,
      bootstrapComplete: true,
      offlineLeaseEnforcement: "unsupported",
    };
  }
  async revokeStop(plan: ProvisionPlan): Promise<void> {
    const resolved = await this.cleanupRuntime(plan);
    const journaled = journaledCleanupVm(plan);
    await this.options.endpoints?.close(plan.identity);
    const got = hyperVInspectionSchema.parse(
      await resolved.runtime.stop(plan.identity, plan.projectDisk?.disposition),
    );
    assertIdentity(got.identity, plan.identity);
    const readback = await inspect(resolved.runtime, plan, journaled?.id);
    if (
      [got, readback].some(
        (o) =>
          (o.presence === "unknown" && !(journaled && ownedFilesRemain(o))) ||
          (o.presence === "present" && o.vm?.state !== "stopped"),
      )
    )
      throw Error("Hyper-V stop is not confirmed");
  }

  async captureStoppedCheckout(
    capture: CapturePlan,
  ): Promise<StoppedCheckoutProof> {
    if (capture.retainExecution && !capture.checkoutId)
      throw Error(
        "Hyper-V execution capture requires its preallocated checkout ID",
      );
    const { fence } = capture;
    const { allocation, resolved, vm } = await this.checkoutReturn(fence);
    if (!resolved.captureStoppedCheckout)
      throw Error("Hyper-V checkout capture is unavailable");
    await this.options.endpoints?.close(allocation.identity);
    const proof = await resolved.captureStoppedCheckout(
      allocation.identity,
      vm.id,
      capture,
    );
    const targets = proof.disks
      .map(({ slot, parentVersionId, replicaId }) =>
        canonical({ slot, parentVersionId, replicaId }),
      )
      .sort();
    if (
      !equal(proof.fence, fence) ||
      !equal(targets, capture.targets.map(canonical).sort()) ||
      proof.disks.some((disk) => disk.stopPointId !== proof.stopPointId)
    )
      throw Error("Hyper-V stopped checkout proof mismatched the capture plan");
    if (proof.nativeCheckpoint) {
      const checkpoint = proof.nativeCheckpoint;
      if (
        !capture.retainExecution ||
        checkpoint.checkoutId !== capture.checkoutId ||
        checkpoint.scope.kind !== "same_host" ||
        checkpoint.stopPointId !== proof.stopPointId ||
        checkpoint.nativeIdentityId !== vm.id ||
        !checkpoint.compatibilityId
      )
        throw Error(
          "Hyper-V native checkpoint proof mismatched its capture plan",
        );
    }
    return proof;
  }

  /** Confirms Storage's committed handoff and proves the old native VM absent. */
  async acceptCheckoutStorage(
    fence: CheckoutOperationFence,
  ): Promise<CleanupReceipt> {
    const { allocation, resolved, vm } = await this.checkoutReturn(fence);
    if (!resolved.acceptCheckoutStorage)
      throw Error("Hyper-V committed checkout acceptance is unavailable");
    await this.options.endpoints?.close(allocation.identity);
    const result = hyperVInspectionSchema.parse(
      await resolved.acceptCheckoutStorage(allocation.identity, vm.id, fence),
    );
    assertIdentity(result.identity, allocation.identity);
    if (
      result.presence !== "absent" ||
      !result.inventoryComplete ||
      result.absentVmId !== vm.id
    )
      throw Error("Hyper-V retired checkout VM absence not confirmed");
    return {
      resourceId: vm.id,
      kind: "vm",
      runtime: binding(allocation),
      identity: allocation.identity,
      presence: "absent",
      networkRules: "not_applicable",
      verifiedAtMs: this.now(),
    };
  }

  private async checkoutReturn(fence: CheckoutOperationFence) {
    const allocation = await this.options.resolveCaptureAllocation?.(fence);
    if (!allocation || !hyperVReturnFenceMatches(fence, allocation.identity))
      throw Error("Hyper-V checkout return has no bound cleanup allocation");
    const vm = journaledCleanupVm(allocation);
    if (!vm) throw Error("Hyper-V checkout return has no bound native VM");
    return { allocation, vm, resolved: await this.cleanupRuntime(allocation) };
  }

  async restoreNative(
    ...request: Parameters<HyperVNativeRestore>
  ): Promise<ExecutionRestoreFenceProof> {
    const [checkpoint, previous, next, , , resources] = request;
    if (
      !this.options.restoreNative ||
      checkpoint.scope.kind !== "same_host" ||
      previous.leaseId === next.leaseId ||
      previous.allocationId === next.allocationId ||
      resources.accelerators.length
    )
      throw Error("Hyper-V native restore is unavailable for this allocation");
    const proof = await this.options.restoreNative(...request);
    if (
      !equal(proof.checkpoint, checkpoint) ||
      !equal(proof.previous, previous) ||
      !equal(proof.next, next) ||
      proof.previousAccessRevoked !== true ||
      proof.writesFenced !== true ||
      !proof.writableBranchId ||
      !proof.evidenceId
    )
      throw Error("Hyper-V native restore lease fence was not confirmed");
    return proof;
  }

  async destroy(
    plan: ProvisionPlan,
    resource: OwnedResource,
  ): Promise<CleanupReceipt> {
    const vm = cleanupVm(plan, resource);
    const resolved = await this.cleanupRuntime(plan);
    const before = await inspect(resolved.runtime, plan, vm.nativeId);
    if (
      (before.presence === "present" && before.vm?.id !== vm.nativeId) ||
      (before.presence === "unknown" && !ownedFilesRemain(before))
    )
      throw Error("Hyper-V cleanup native identity unknown");
    await this.options.endpoints?.close(plan.identity);
    const got = hyperVInspectionSchema.parse(
      await resolved.runtime.destroy(
        plan.identity,
        ownedFilesRemain(before) ? vm.nativeId : undefined,
        plan.projectDisk?.disposition,
      ),
    );
    assertIdentity(got.identity, plan.identity);
    const after = await inspect(resolved.runtime, plan, vm.nativeId);
    if (got.presence !== "absent" || after.presence !== "absent")
      throw Error("Hyper-V cleanup absence not confirmed");
    return {
      resourceId: resource.id,
      kind: "vm",
      runtime: binding(plan),
      identity: plan.identity,
      presence: "absent",
      networkRules: "not_applicable",
      verifiedAtMs: this.now(),
    };
  }
  private async endpoint(
    plan: ProvisionPlan,
    resolved: ResolvedHyperVRuntime | ResolvedHyperVCleanupRuntime,
    vmId: string,
    host: string,
  ): Promise<HyperVSshEndpoint> {
    if (!("sshRelay" in resolved) || !resolved.sshRelay)
      return { host, port: 22 };
    if (!this.options.endpoints)
      throw Error("Hyper-V SSH relay transport is not configured");
    return this.options.endpoints.ensure({
      identity: plan.identity,
      vmId,
      guestHost: host,
      profile: resolved.sshRelay,
      deadlineMs: await provisionCommandDeadline(plan),
    });
  }
  private async provisionInventory(plan: ProvisionPlan) {
    assertPlan(plan);
    const resolved = await this.options.resolveProvisionInventory(plan);
    assertBinding(resolved, plan);
    return resolved;
  }
  private async runtime(plan: ProvisionPlan, stage?: "create" | "ready") {
    assertPlan(plan);
    const r = await this.options.resolveRuntime(plan, stage);
    assertBinding(r, plan);
    if (
      r.template.guestOs !== plan.artifact.guestOS ||
      r.template.architecture !== plan.artifact.architecture
    )
      throw Error("Hyper-V template environment mismatch");
    return r;
  }
  private async cleanupRuntime(plan: ProvisionPlan) {
    if (
      plan.executionPhase !== "cleanup" ||
      !plan.cleanupAuthorization ||
      plan.cleanupAuthorization.createOperationId !==
        plan.identity.operationId ||
      !plan.cleanupAuthorization.cleanupOperationId ||
      !plan.cleanupAuthorization.ownerToken ||
      !Number.isSafeInteger(plan.cleanupAuthorization.operationVersion) ||
      plan.cleanupAuthorization.operationVersion < 1
    )
      throw Error("Hyper-V cleanup requires its durable operation");
    const r = await this.options.resolveCleanupRuntime(
      plan,
      plan.cleanupAuthorization,
    );
    assertBinding(r, plan);
    return r;
  }
  private resource(plan: ProvisionPlan, got: HyperVInspection): OwnedResource {
    if (got.presence !== "present" || !got.vm)
      throw Error("Hyper-V resource is not present");
    return {
      id: got.vm.id,
      kind: "vm",
      ownership: "owned",
      identity: plan.identity,
      contractHash: plan.resolved.contractHash,
      evidence: resourceEvidence(plan),
      details: {
        // Correlate the pre-create intent while retaining Hyper-V’s actual GUID as id.
        nativeName: "hyperv-" + hash(owner(plan.identity)),
        nativeVmId: got.vm.id,
        ...(plan.guestProject && { guestProject: plan.guestProject }),
        state: got.vm.state,
        ipv4: got.vm.ipv4,
        ...(got.vm.biosUuid ? { biosUuid: got.vm.biosUuid } : {}),
        ...(got.vm.ethernetMac ? { ethernetMac: got.vm.ethernetMac } : {}),
        ...(got.bootstrapReceipt
          ? { bootstrapReceipt: got.bootstrapReceipt }
          : {}),
      },
    };
  }
}

function resourceEvidence(plan: ProvisionPlan): OwnedResource["evidence"] {
  return {
    artifactDigest: plan.artifact.digest,
    resourcesHash: hash(plan.resources),
    networkHash: hash(plan.resolved.network),
    mountsHash: hash(plan.resolved.mounts),
    accessProtocol: plan.accessProtocol,
  };
}

function projectOwner(p: ProvisionPlan) {
  return hash(
    canonical({
      owner: owner(p.identity),
      contract: p.resolved.contractHash,
      guestProject: p.guestProject,
    }),
  );
}
function assertPlan(p: ProvisionPlan) {
  const infrastructure =
    p.bootstrap.mechanism === HYPERV_UBUNTU_PLATFORM_BOOTSTRAP;
  if (
    (p.guestProject &&
      (infrastructure ||
        p.identity.purpose !== "tenant" ||
        p.artifact.guestOS !== "linux" ||
        p.accessProtocol !== "ssh")) ||
    !["windows", "linux"].includes(p.artifact.guestOS ?? "") ||
    p.artifact.architecture !== "amd64" ||
    p.resources.isolation !== "virtual_machine" ||
    p.resources.scratchEnforcement !== "best_effort" ||
    (p.resources.toolDisk && p.artifact.guestOS !== "windows") ||
    p.resources.accelerators.length ||
    p.resources.limit.cpuMillis % 1000 ||
    p.resources.limit.cpuMillis !== p.resources.request.cpuMillis ||
    p.resources.limit.memoryMiB !== p.resources.request.memoryMiB ||
    p.resources.limit.scratchMiB !== p.resources.request.scratchMiB ||
    p.resolved.mounts.length ||
    p.resolved.network.mode !== "trusted_nat" ||
    p.resolved.network.enforcement !== "hyperv_nat" ||
    p.resolved.network.verificationRequired ||
    p.resolved.network.ipv6 !== "not_enforced" ||
    (infrastructure
      ? (p.identity.purpose === "tenant" &&
          p.runtimeConfig?.managedHyperVUbuntu !== true) ||
        p.artifact.guestOS !== "linux" ||
        p.accessProtocol !== "none" ||
        p.bootstrap.contractVersion !== "1"
      : p.accessProtocol !== "ssh" ||
        p.identity.purpose === "infrastructure" ||
        p.bootstrap.mechanism !== "hyperv-guest-bootstrap-v1" ||
        p.bootstrap.contractVersion !== "1" ||
        p.access.account.length === 0 ||
        !equal(p.access.ports, [22]) ||
        !equal(p.access.accessProtocols, ["ssh"]))
  )
    throw Error(
      "Hyper-V supports whole-CPU amd64 SSH VMs on an existing trusted network without platform mounts",
    );
}
function assertNewWork(p: ProvisionPlan) {
  if (
    p.executionPhase === "cleanup" ||
    p.executionPhase === "observe" ||
    p.cleanupAuthorization
  )
    throw Error("Only provision plans can create or bootstrap Hyper-V");
}
function assertBinding(r: Binding, p: ProvisionPlan) {
  if (
    r.runtimeIdentityId !== p.identity.runtimeIdentityId ||
    r.connectionRevisionId !== p.identity.connectionRevisionId ||
    r.artifactDigest !== p.artifact.digest
  )
    throw Error("Hyper-V runtime binding mismatch");
}
async function inspect(
  r: Pick<HyperVRuntimePort, "inspect">,
  p: ProvisionPlan,
  expectedVmId?: string,
  provisionAttemptId?: string,
) {
  const o = hyperVInspectionSchema.parse(
    provisionAttemptId
      ? await r.inspect(p.identity, expectedVmId, provisionAttemptId)
      : await r.inspect(p.identity, expectedVmId),
  );
  assertIdentity(o.identity, p.identity);
  return o;
}
function cleanupVm(
  plan: ProvisionPlan,
  resource: OwnedResource,
): VirtualMachine {
  const vm = new VirtualMachine(resource, plan);
  if (
    vm.identity.operationId !== plan.cleanupAuthorization?.createOperationId ||
    vm.identity.controlVersion > plan.identity.controlVersion
  )
    throw Error("Hyper-V cleanup resource owner mismatch");
  return vm;
}
function journaledCleanupVm(plan: ProvisionPlan): OwnedResource | undefined {
  const resource = plan.cleanupResources?.find(
    (item) => item.kind === "vm" && item.ownership === "owned",
  );
  if (resource) cleanupVm(plan, resource);
  return resource;
}
// Native inventory proved the VM absent, but the exact owned directory remains.
function ownedFilesRemain(observation: HyperVInspection): boolean {
  return (
    observation.presence === "unknown" &&
    observation.inventoryComplete &&
    observation.reason === "owned_files_remain"
  );
}
type RunningHyperVInspection = HyperVInspection & {
  vm: NonNullable<HyperVInspection["vm"]>;
};
function assertVm(
  o: HyperVInspection,
  p: ProvisionPlan,
): asserts o is RunningHyperVInspection {
  if (
    o.presence !== "present" ||
    !o.inventoryComplete ||
    !o.vm ||
    !equal(
      o.vm.toolDisk,
      p.resources.toolDisk?.mode === "differencing"
        ? p.resources.toolDisk
        : undefined,
    ) ||
    o.vm.projectVolumeId !==
      (p.projectDisk
        ? hyperVProjectDiskSchema.parse(p.projectDisk).base.volumeId
        : undefined) ||
    o.vm.state !== "running" ||
    o.vm.dynamicMemory ||
    o.vm.cpus * 1000 !== p.resources.limit.cpuMillis ||
    o.vm.memoryMiB !== p.resources.limit.memoryMiB ||
    o.requestedEnvironment?.guestOs !== p.artifact.guestOS ||
    o.requestedEnvironment?.architecture !== p.artifact.architecture
  )
    throw Error("Hyper-V native resources/environment are not verified");
}
function owner(identity: VmAllocationIdentity) {
  const { operationId: _, controlVersion: __, ...value } = identity;
  return value;
}
function assertIdentity(a: VmAllocationIdentity, b: VmAllocationIdentity) {
  if (!equal(a, b)) throw new RuntimeIdentityMismatch();
}
class RuntimeIdentityMismatch extends Error {
  constructor() {
    super("Hyper-V action identity mismatch");
  }
}
function unknown(
  reason: Extract<Inspection, { presence: "unknown" }>["reason"],
): Inspection {
  return { presence: "unknown", reason };
}
function binding(p: ProvisionPlan) {
  return {
    runtimeIdentityId: p.identity.runtimeIdentityId,
    connectionRevisionId: p.identity.connectionRevisionId,
  };
}
function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.entries(v)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
      .join(",") +
    "}"
  );
}
function equal(a: unknown, b: unknown) {
  return canonical(a) === canonical(b);
}
function hash(v: unknown) {
  return createHash("sha256").update(JSON.stringify(v)).digest("hex");
}
