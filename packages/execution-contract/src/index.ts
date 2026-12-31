import type { VerifyNativeCheckoutProvider } from "@hitchlet/contracts/internal";
import type {
  StorageReclaimGrant,
  StorageReclaimOutcome,
} from "@hitchlet/resources/checkout-storage";
import type { EngineStorageRevision } from "@hitchlet/contracts/admin";
import type { ComputeArtifact } from "@hitchlet/resources/compute";
import type {
  NetworkDenyRule,
  ProvisionNetwork,
} from "@hitchlet/resources/network";
import type { StorageProtocol } from "@hitchlet/resources/storage";
import type {
  AcceptedAcquireRequest,
  CheckoutDiskSet,
  RestoreExecutionMode,
  ResourceContract,
  StartupToolReceipt,
} from "@hitchlet/contracts";
import type {
  CheckoutOperationFence,
  RegistryClosureProof,
  ResolvedStorageMount,
  EffectiveResources,
  NetworkDestination,
  PrivateRouteTarget,
  ContainerGroup,
  CheckoutVolumeCreateEffectKey,
} from "@hitchlet/contracts/internal";

export type { EffectiveResources };

/** Placement facts read by each adapter before a runtime is selected. */
export interface ProviderPlacementRequest {
  /** Whether the request requires a container or a virtual machine. */
  readonly kind: AcceptedAcquireRequest["kind"];
  /** Requested compute envelope and isolation guarantees. */
  readonly resources: Readonly<
    Pick<ResourceContract, "request" | "isolation" | "scratchEnforcement">
  >;
  /** Protocol the provider must supply to the consumer. */
  readonly access: Readonly<Pick<AcceptedAcquireRequest["access"], "protocol">>;
  /** Bindings that the provider would have to resolve. */
  readonly storage: readonly unknown[];
}

/** Capabilities registered by a provisioner for placement and recovery. */
export interface ProviderExecutionPolicy {
  /** Whether external creation requires a durable ownership journal. */
  readonly requiresCreateJournal: boolean;
  /** Count at which recovery switches to inspection, or null for journal-driven retries. */
  readonly createAttemptLimit: number | null;

  /**
   * Checks whether this provider can run the frozen consumer request.
   * @param request - Normalized request submitted for placement.
   * @param guestOs - Guest operating system recorded by the artifact.
   * @returns The rejection code if the provider cannot run the request.
   */
  environmentReason(
    request: ProviderPlacementRequest,
    guestOs?: unknown,
  ): string | null;
}

export type { NetworkDestination };
export type { NetworkDenyRule, StorageProtocol };
export type RuntimeBinding = Readonly<{
  runtimeIdentityId: string;
  connectionRevisionId: string;
}>;
export type ProvisionIdentity = RuntimeBinding &
  Readonly<{
    installationId: string;
    allocationId: string;
    generation: number;
    operationId: string;
    controlVersion: number;
    purpose: "tenant" | "validation" | "infrastructure";
  }>;
/** Full Docker receipts for one isolated project workload. */
export type ProjectIds = Readonly<{
  workloadId: string;
  peerId: string;
  wireId: string;
}>;
/** Replacement steps always identify the original three receipts. */
export type ProjectReplacement = ProjectIds &
  Readonly<{
    replacementId: string;
    step: "begin" | "peer" | "wire" | "commit";
    newPeerId?: string;
    newWireId?: string;
  }>;
/** Exact disk set and original reservation authority, independent of provider paths. */
export type ResolvedCheckout = Readonly<{
  fence: CheckoutOperationFence;
  disks: CheckoutDiskSet;
  restoreExecution: RestoreExecutionMode;
  consumerId: string;
  checkoutId?: string;
  /** Exact immutable Registry sources selected at reservation for native cold staging. */
  registrySources?: readonly Readonly<{
    versionId: string;
    replicaId: string;
    targetRef: string;
    proof: RegistryClosureProof;
  }>[];
}>;
export type ProvisionPlan = Readonly<{
  /** Frozen preparation deadline, or null when none was requested. */
  deadlineMs: number | null;
  /** Current operation ownership for native calls that require a finite command credential. */
  provisionClaim?: Readonly<{ renew(): Promise<number>; signal: AbortSignal }>;
  runtimeConfig?: Readonly<Record<string, unknown>>;
  /** The backing location promised by the selected engine at Ticket acceptance. */
  engineStorage?: EngineStorageRevision;
  /** Provider-facing work disk bound to the original Consumer and storage revision. */
  projectDisk?: import("@hitchlet/contracts/internal").EngineProjectDisk;
  /** Retained work disks stay on the backing of their original lease. */
  retainedProjectStorage?: EngineStorageRevision;
  identity: ProvisionIdentity;
  artifact: ComputeArtifact;
  resources: ResourceContract;
  containerGroup?: ContainerGroup;
  /** Derived only from the registered group; not a consumer privilege switch. */
  containerRole?: "workload" | "gateway";
  ownedVolumeTarget?: string;
  gatewayIpv4Forwarding?: boolean;
  resolved: Readonly<{
    id: string;
    contractHash: string;
    selectionHash: string;
    network: ProvisionNetwork;
    mounts: readonly ResolvedStorageMount[];
    checkout?: ResolvedCheckout;
  }>;
  /** The create deadline stays frozen when operations use their own cleanup authority. */
  executionPhase?: "provision" | "cleanup" | "observe";
  /** Saved ready evidence supplied only to read-only integrity observation. */
  integritySnapshot?: unknown;
  /** Original tenant project required by the accepted virtual machine request. */
  guestProject?: Readonly<{ ticketId: string; networkId: string }>;
  /** Lease and generation confirmation before resuming an original guest endpoint. */
  assertGuestActive?(vm: OwnedResource): Promise<void>;
  /** Renewable audit authority, including optional isolated project recovery. */
  observationClaim?: Readonly<{
    projectIds?: ProjectIds;
    replaceProject?(change: ProjectReplacement): Promise<void>;
    renew(): Promise<number>;
    signal: AbortSignal;
  }>;
  /** In-memory proof inputs for the exact durable cleanup operation holding this plan. */
  cleanupAuthorization?: Readonly<{
    cleanupOperationId: string;
    createOperationId: string;
    ownerToken: string;
    operationVersion: number;
    /** Present for Docker cleanup that owns a renewable Controller claim. */
    liveClaim?: Readonly<{
      signal: AbortSignal;
      renew(): Promise<number>;
    }>;
  }>;
  /** Persisted resources supplied only to cleanup so a missing container does
   * not erase the original network ports/bridge facts needed to revoke rules. */
  cleanupResources?: readonly OwnedResource[];
  accessProtocol: "ssh" | "rdp" | "vnc" | "none";
  bootstrap: Readonly<{
    mechanism: string;
    contractVersion: string;
    identityReset: true;
  }>;
  access: Readonly<{
    accessProtocols: readonly ("ssh" | "rdp" | "vnc")[];
    ports: readonly number[];
    account: string;
    allowedSourceCidrs: readonly string[];
    discovery: string;
    readiness: string;
  }>;
}>;
export type OwnedResource = Readonly<{
  id: string;
  kind:
    | "container"
    | "vm"
    | "network_policy"
    | "endpoint"
    | "storage_reference"
    | "volume";
  ownership: "owned" | "reference";
  referenceKey?: string;
  /** Provider-only inspectable facts persisted alongside the receipt. */
  details?: Readonly<Record<string, unknown>>;
  identity: ProvisionIdentity;
  contractHash: string;
  evidence: Readonly<{
    artifactDigest: string;
    resourcesHash: string;
    networkHash: string;
    mountsHash: string;
    accessProtocol: "ssh" | "rdp" | "vnc" | "none";
  }>;
}>;
export type InventoryEvidence = Readonly<{
  completeness: "complete" | "incomplete";
  runtime: RuntimeBinding;
  identity: ProvisionIdentity;
  objects: readonly OwnedResource[];
}>;
export type Inspection =
  | {
      presence: "present";
      evidence: InventoryEvidence;
      /** An in-memory repair capability scoped to the open Docker audit claim. */
      repairProject?: (
        endpoint: ProjectEndpoint,
        ids: ProjectIds,
      ) => Promise<void | ProjectIds>;
      /** Populated only by an explicit read-only integrity inspection. */
      integrity?: Readonly<{
        state: "healthy" | "lost";
        reason?: string;
      }>;
      /** Reverified native identity of a platform-owned Hyper-V guest. */
      infrastructure?: NonNullable<ReadyReceipt["infrastructure"]>;
      /** Provider-verified endpoint refresh for the existing ready receipt. */
      accessEndpointUpdate?: Readonly<{ host: string; port?: number }>;
    }
  | {
      presence: "absent";
      evidence: Readonly<{
        completeness: "complete";
        runtime: RuntimeBinding;
        identity: ProvisionIdentity;
      }>;
    }
  | {
      presence: "unknown";
      reason:
        | "runtime_identity_mismatch"
        | "inventory_incomplete"
        | "runtime_resolution_failed"
        | "runtime_agent_authentication_failed"
        | "runtime_agent_transport_unavailable"
        | "CERT_HAS_EXPIRED"
        | "storage_evidence_unverified"
        | "native_inventory_failed"
        | "native_inventory_incomplete"
        | "native_facts_unverified"
        | "access_facts_changed"
        | "ssh_endpoint_failed"
        | "ssh_verification_failed"
        | "final_native_recheck_failed";
    };
export type ReadyReceipt = Readonly<{
  identity: ProvisionIdentity;
  artifactDigest: string;
  contractHash: string;
  manifestId: string;
  manifestHash: string;
  objectIds: readonly string[];
  effectiveResources: EffectiveResources;
  networkRevisionId: string;
  networkContractHash: string;
  mountContractHash: string;
  accessProtocol: "ssh" | "rdp" | "vnc" | "none";
  bootstrapComplete: true;
  /** The Runtime created this lease's Windows workspace account and can set its login password. */
  managedConsole?: true;
  offlineLeaseEnforcement: "unsupported";
  /** Guest OS release read over its authenticated readiness channel, when available. */
  guestOsRelease?: string;
  /** Exact tools verified in the original workload before delivery. */
  startupTools?: readonly StartupToolReceipt[];
  infrastructure?: Readonly<{
    vmId: string;
    guestSystemUuid: string;
    engineId: string;
    /** Native guest address verified by SSH for this VM and Engine. */
    guestHost?: string;
  }>;
  access?: Readonly<{
    host: string;
    port: number;
    username: string;
    hostKeyFingerprint: string | null;
    clientPublicKeyFingerprint: string | null;
  }>;
}>;

export type CleanupReceipt = Readonly<{
  resourceId: string;
  kind: OwnedResource["kind"];
  runtime: RuntimeBinding;
  identity: ProvisionIdentity;
  presence: "absent";
  networkRules: "removed" | "never_installed" | "not_applicable";
  verifiedAtMs: number;
  agentResult?: Readonly<Record<string, unknown>>;
}>;

/** Absence proof for workloads contained in a destroyed native VM. */
export type MissingParentCleanup = Readonly<{
  parentVm: { identity: ProvisionIdentity; nativeVmId: string };
  network: "guest_only" | "verified_external";
  storage: {
    sharedGrantIds: readonly string[];
    toolRoot: "none" | "verified_external";
  };
  authorization: "revoked";
  destructionReceipts: readonly CleanupReceipt[];
}>;

export type CreateEffect = Readonly<{
  kind: "network_policy" | "volume" | "container" | "vm";
  name: string;
  requestHash: string;
  key?:
    | "container_gateway"
    | "volume_gateway"
    | "container_peer"
    | "container_wire"
    | CheckoutVolumeCreateEffectKey;
}>;

/** Native endpoint facts correlated with the original workload generation. */
export type ProjectProof = {
  peerContainerId: string;
  address: string;
  fqdn: string;
  publicKey: string;
};

/** Controller-selected endpoint. Enrollment material must never enter a receipt. */
export interface ProjectEndpoint {
  /** A published service is expected to accept the first request from a registered device. */
  publishedForDevices?: true;
  /** Install the gateway's private service listener before enrolling this peer. */
  deviceService?: Readonly<{
    origin: string;
    bind(workloadId: string, peerId: string): Promise<void>;
  }>;
  /** Frozen exit identity and its overlay address, resolved by the gateway. */
  exit?: Readonly<{
    name: string;
    address: string;
    /** Optional, verified authority for the project directory suffix only. */
    projectResolver?: Readonly<{
      domain: string;
      address: string;
      port: number;
    }>;
    /** Site DNS and the narrow private route carried by a different peer. */
    privateNetwork?: PrivateRouteTarget & Readonly<{ address: string }>;
  }>;
  isolated?: Readonly<{
    remoteIpv4: string;
    port: number;
    remotePort?: number | undefined;
    remotePortEnd?: number | undefined;
    bindIpv4?: string | undefined;
  }>;
  launcher: Uint8Array;
  image: string;
  origin: string;
  hostname: string;
  enroll(
    containerId: string,
    allocationId: string,
    generation: number,
  ): Promise<string>;
  /** Recheck the original membership and allocation before activating a private endpoint. */
  assertCurrent?(): Promise<void>;
  /** Only an already verified, attached ticket may resume its original endpoint. */
  assertResume?(
    workloadId: string,
    peerId: string,
    allocationId: string,
    generation: number,
  ): Promise<void>;
  confirm(proof: ProjectProof): Promise<void>;
}

/** Returns the only project workload. The tenant gateway never owns a project peer. */
export function projectWorkload<
  T extends {
    id: string;
    kind: string;
    ownership: string;
    details?: Readonly<Record<string, unknown>>;
  },
>(resources: readonly T[]): T | undefined {
  const entries = resources.filter(
    (r) => r.kind === "container" && r.ownership === "owned",
  );
  if (entries.length === 1 && entries[0]?.details?.memberName === undefined)
    return entries[0];
  const workload = entries.find((r) => r.details?.memberName === "workload");
  const gateway = entries.find((r) => r.details?.memberName === "gateway");
  return entries.length === 2 &&
    workload &&
    gateway &&
    workload.id !== gateway.id
    ? workload
    : undefined;
}

/** A single-namespace endpoint cannot fulfill a frozen multi-member recipe. */
export class UnsupportedProjectGroupError extends Error {
  constructor() {
    super("managed_endpoint_group_unsupported");
  }
}

/** A single operation may use a setup credential in memory, never as evidence. */
export interface GuestNetwork {
  readonly hostname: string;
  readonly origin: string;
  readonly setupKey?: string;
  confirm(proof: Omit<ProjectProof, "peerContainerId">): Promise<void>;
}

export interface ResourceJournal {
  guestNetwork?(vm: OwnedResource): Promise<GuestNetwork | undefined>;
  endpoint?(): Promise<ProjectEndpoint | undefined>;
  /** Current native ingress authority for a single unfiltered project bridge. */
  bridgeIngress?(): Promise<string | undefined>;
  /** Resume the original native resources after a confirmed exit without replacing any of them. */
  readonly restartExisting?: true;
  /** Complete absence observed in the first claimed attempt, before create. */
  readonly initialAbsence?: Extract<
    Inspection,
    { presence: "absent" }
  >["evidence"];
  /** Durable unknown intent precedes a Docker create; an existing intent must never resend. */
  beforeCreate?(effect: CreateEffect): Promise<void>;
  /** Check the durable operation fence immediately before each new side effect. */
  assertActive?(): Promise<void>;
  /** Persist each verified side effect immediately; failure leaves capacity reserved for reconciliation. */
  recordCreated(resource: OwnedResource): Promise<void>;
  /** Offers the complete native inventory already read back within this create attempt. */
  reportCreateInventory?(evidence: InventoryEvidence): void;
}

/** Small internal D04 execution boundary; providers return evidence, never Ticket state. */
export interface ExecutionPort {
  /** Optional authenticated provider capability verification, independent of ordinary ticket provisioning. */
  verifyCheckoutCapabilities?: VerifyNativeCheckoutProvider;
  /** Optional Storage-owned replica reclaim; no retired consumer lease authorization. */
  reclaimStorageReplica?(
    grant: StorageReclaimGrant,
  ): Promise<StorageReclaimOutcome>;
  /** Read-only runtime path resolution before binding the immutable provision contract. */
  resolveMounts?(
    plan: ProvisionPlan,
  ): Promise<ProvisionPlan["resolved"]["mounts"]>;
  create(
    plan: ProvisionPlan,
    journal: ResourceJournal,
  ): Promise<readonly OwnedResource[]>;
  inspect(plan: ProvisionPlan): Promise<Inspection>;
  ready(
    plan: ProvisionPlan,
    inventory: InventoryEvidence,
  ): Promise<ReadyReceipt>;
  revokeStop(plan: ProvisionPlan): Promise<void>;
  /** Deletes an allocation credential after native absence has been verified. */
  retireAccessMaterial?(plan: ProvisionPlan): Promise<string | undefined>;
  /** Reconciles guest-contained resources and independent effects when their VM is gone. */
  reconcileMissingParent?(
    plan: ProvisionPlan,
  ): Promise<MissingParentCleanup | undefined>;
  destroy(
    plan: ProvisionPlan,
    resource: OwnedResource,
  ): Promise<CleanupReceipt | void>;
}

export type {
  BoundProvisionContract,
  ClaimedIntegrityAudit,
  ClaimedOperation,
  FrozenProvisionInputs,
  DockerProvisionRecovery,
  FailedOperationFacts,
  OperationDeferral,
  OperationRetryIntent,
  OperationRetryStore,
  JournaledResource,
  ProvisionAttemptFacts,
  ProvisionCompletionClaim,
  ProvisionContractBinding,
  ResourceJournalEntry,
  ValidationCompletionClaim,
} from "./operation-facts.js";

export type {
  IVirtualMachine,
  IVirtualMachineProvider,
} from "./virtual-machine.js";

/** A provider attempt's finite authorization when its protocol requires a timestamp. */
export async function provisionCommandDeadline(
  plan: ProvisionPlan,
): Promise<number> {
  plan.provisionClaim?.signal.throwIfAborted();
  if (plan.deadlineMs !== null) return plan.deadlineMs;
  if (!plan.provisionClaim)
    throw new Error("Native command requires current provision ownership");
  return plan.provisionClaim.renew();
}
