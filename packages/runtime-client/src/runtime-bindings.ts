import type {
  DirectDockerEvidence,
  HostEnrollmentAttachment,
  HyperVNodeRuntimeConfigInput,
  SshEngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";

/** Reads the protected value for one secret reference. */
export interface SecretReader {
  get(ref: string): Promise<string>;
}

/** Cleanup claim facts needed to fence a native runtime resolution. */
export interface RuntimeCleanupOwnership {
  readonly cleanupOperationId: string;
  readonly createOperationId: string;
  readonly ownerToken: string;
  readonly operationVersion: number;
}

/** SSH and socket identity from a committed Hyper-V guest delivery. */
export interface HyperVGuestDockerTarget {
  readonly identity: VmAllocationIdentity;
  readonly vmId: string;
  readonly controlVersion: number;
  readonly guestSystemUuid: string | null;
  readonly guestHost: string;
  readonly engineId: string;
  readonly ssh: NonNullable<
    HyperVNodeRuntimeConfigInput["infrastructureGuest"]
  >;
  readonly relay: HyperVNodeRuntimeConfigInput["sshRelay"];
}

/** The authenticated source of one durable Docker SSH connection revision. */
export type DockerSshRevision =
  | {
      readonly attachment: HostEnrollmentAttachment;
      readonly secretVersionRef: string;
    }
  | {
      readonly guest: HyperVGuestDockerTarget;
      readonly secretVersionRef: string;
    };

/** Device enrollment and native Engine bound to one Docker connection revision. */
export interface DockerDeviceRevisionBinding {
  readonly enrollmentId: string;
  readonly engineId: string;
}

/** Frozen image-cache target whose current Docker connection revision is needed. */
export interface DockerImageCacheTarget {
  readonly nodeId: string;
  readonly runtimeIdentityId: string;
  readonly nativeEngineId: string;
  readonly connectionRevisionId: string;
  readonly providerEndpointId: string;
}

/** Activated Docker connection revision returned to recovery callers. */
export interface DockerConnectionRevision {
  readonly connectionId: string;
  readonly revisionId: string;
}

/** Durable Docker connection facts read by native connection adapters. */
export interface DockerConnectionBindings {
  hyperVGuestDockerTarget(
    allocationId: string,
  ): Promise<HyperVGuestDockerTarget | undefined>;
  dockerDeviceRevision(
    revisionId: string,
  ): Promise<DockerDeviceRevisionBinding | undefined>;
  dockerSshRevision(
    revisionId: string,
    cleanup?: boolean,
  ): Promise<DockerSshRevision | undefined>;
  dockerImageCacheRevision(
    target: DockerImageCacheTarget,
  ): Promise<string | undefined>;
  recoveryRevision(
    revisionId: string,
  ): Promise<DockerRecoveryRevision | undefined>;
}

/** Durable Docker connection mutations performed after native verification. */
export interface DockerConnectionActivations {
  connectDockerOverSsh(
    target: SshEngineDeploymentTarget,
    secretRef: string,
    evidence: DirectDockerEvidence,
  ): Promise<void>;
  activateDockerSshRevision(
    previousRevisionId: string,
    secretRef: string,
    evidence: DirectDockerEvidence,
  ): Promise<DockerConnectionRevision>;
}

/** Immutable SSH connection facts used to prove credential recovery. */
export interface DockerRecoveryRevision {
  readonly endpointRef: string;
  readonly providerEndpointId: string;
  readonly secretVersionRef: string;
  readonly nativeEngineId: string;
  readonly transport: "ssh";
}

/** Original Docker Runtime request identity for an offline recovery. */
export interface DockerRecoveryNode {
  readonly installationId: string;
  readonly runtimeIdentityId: string;
  readonly nativeEngineId: string;
}

/** Ownership claim that recovery reconciles against live Runtime inventory. */
export interface DockerRecoveryAllocation {
  readonly allocationId: string;
  readonly generation: string;
  readonly contractHash: string | null;
  readonly operationId: string | null;
}

/** Durable facts needed by Docker credential and takeover recovery. */
export interface DockerRecoveryBindings
  extends Pick<DockerConnectionBindings, "recoveryRevision"> {
  recoveryNode(nodeId: string): Promise<DockerRecoveryNode | undefined>;
  recoveryAllocations(
    nodeId: string,
  ): Promise<readonly DockerRecoveryAllocation[]>;
}

/** Native checks proving the old credential is revoked and the Engine is the same. */
export interface DockerRecoveryProbes {
  assertCredentialRevoked(revisionId: string): Promise<void>;
  probe(revisionId: string): Promise<DirectDockerEvidence>;
}

/** Platform-wide management deny revision applied to a Docker connection. */
export interface DockerRuntimeProtection {
  readonly revisionId: string;
  readonly rules: unknown;
}

/** Current authenticated Docker runtime binding for an allocation operation. */
export interface DockerAllocationBinding {
  readonly revisionId: string;
  readonly endpointRef: string;
  readonly providerEndpointId: string;
  readonly nativeEngineId: string;
  readonly recoveredGuest: boolean;
  readonly runtimeProfile: unknown;
  readonly providerEvidence: Readonly<{ dockerVersion: string }>;
  readonly protection?: DockerRuntimeProtection | undefined;
}

/** One independent storage grant read for retired guest verification. */
export interface RetiredGuestStorageGrant {
  readonly id: string;
  readonly revisionId: string;
  readonly target: string;
  readonly mode: string;
  readonly authorizedSubpath: string;
}

/** One independent storage reference read for retired guest verification. */
export interface RetiredGuestReference {
  readonly kind: string;
  readonly id: string | null;
  readonly source: string | null;
  readonly target: string | null;
  readonly mode: string | null;
  readonly persistent: boolean;
}

/** Independent resources and credentials that must match a frozen cleanup plan. */
export interface RetiredGuestDependencies {
  readonly accessSecretRef: string | null;
  readonly storageGrants: readonly RetiredGuestStorageGrant[];
  readonly references: readonly RetiredGuestReference[];
}

/** Durable Docker allocation binding and recovery reads. */
export interface DockerAllocationBindings {
  dockerAllocation(
    identity: VmAllocationIdentity,
    cleanup?: RuntimeCleanupOwnership,
  ): Promise<DockerAllocationBinding | undefined>;
  recordTransportRevision(
    operationId: string,
    revisionId: string,
  ): Promise<void>;
  retiredGuestDependencies(
    identity: VmAllocationIdentity,
  ): Promise<RetiredGuestDependencies | undefined>;
}

/** Immutable Controller binding of a current owned Docker workload. */
export interface DockerToolPackRuntimeTarget {
  readonly allocationId: string;
  readonly generation: number;
  readonly containerId: string;
  readonly connectionRevisionId: string;
  readonly runtimeIdentityId: string;
  readonly nodeId: string;
}

/** Current Runtime tool binding for the original Docker workload. */
export interface DockerToolRuntimeBinding {
  readonly nativeEngineId: string;
  readonly runtimeProfile: unknown;
  readonly managedToolSession: boolean;
  readonly authorizedUntilMs: number;
}

/** Durable reads resolving the frozen Docker tool Runtime. */
export interface DockerToolPackBindings {
  toolRuntime(
    target: DockerToolPackRuntimeTarget,
    includeReturned?: boolean,
  ): Promise<DockerToolRuntimeBinding | undefined>;
}

/** Verified Docker allocation target resolved for lease profiling. */
export interface DockerLeaseProfileAllocation {
  readonly provider: string;
  readonly identity: VmAllocationIdentity;
  readonly nativeIds: readonly string[];
  readonly engineId: string;
  readonly contractHash: string;
  readonly revisionId: string;
}

/** Durable allocation lookup used before sampling a Docker workload. */
export interface DockerLeaseProfileAllocations {
  target(
    allocationId: string,
  ): Promise<DockerLeaseProfileAllocation | undefined>;
}

/** Durable runtime binding for an authorized VM provision or cleanup. */
export interface VmNodeRuntimeBinding {
  readonly installationId: string;
  readonly runtimeIdentityId: string;
  readonly connectionRevisionId: string;
  readonly nativeRuntimeNamespaceId: string;
  readonly executionMode: string;
  readonly runtimeProfile: unknown;
}

/** Durable VM runtime bindings shared by provision and cleanup resolution. */
export interface VmRuntimeBindings {
  vmProvision(
    identity: VmAllocationIdentity,
  ): Promise<VmNodeRuntimeBinding | undefined>;
  vmCleanup(
    identity: VmAllocationIdentity,
    authorization: RuntimeCleanupOwnership,
    controllerEpoch: number,
    now: number,
  ): Promise<VmNodeRuntimeBinding | undefined>;
}

/** Durable VM runtime bindings for Tart operations. */
export type TartRuntimeBindings = VmRuntimeBindings;

/** Durable VM runtime bindings and activated guest key lookup for Hyper-V. */
export interface HyperVRuntimeBindings extends VmRuntimeBindings {
  hyperVGuestDockerCredential(
    allocationId: string,
    generation: number,
  ): Promise<string | undefined>;
}

/** Current Hyper-V console transport and authorization facts. */
export interface HyperVConsoleTarget {
  readonly nodeConfig: Readonly<Record<string, unknown>>;
  readonly connectionRevisionId: string;
  readonly controllerEpoch: number;
  readonly authorizedUntilMs: number;
}

/** Durable reads resolving a current Hyper-V console target. */
export interface HyperVConsoleTargets {
  readHyperVConsoleTarget(
    identity: VmAllocationIdentity,
  ): Promise<HyperVConsoleTarget | undefined>;
}
