import type { HitchletPlatformConsumer } from "@hitchlet/contracts/admin";
import type { ResourceAmounts, ResourceContract } from "@hitchlet/contracts";
import type { PlacedPlatformTicket } from "@hitchlet/contracts/ticket-admission";
import type {
  DirectDockerEvidence,
  HyperVUbuntuRequest,
  HyperVUbuntuView,
} from "@hitchlet/contracts/admin";
import type {
  HyperVUbuntuDrainDecision,
  HyperVUbuntuDrainFacts,
  HyperVUbuntuLifecycleFacts,
} from "./hyperv-ubuntu.js";

/** Installed infrastructure and the proof used to evaluate its lifecycle. */
export interface HyperVUbuntuBaseRecord {
  /** Stable parent allocation identity. */
  readonly id: string;
  /** Hitchlet’s Ticket that owns the environment. */
  readonly ticketId: string | null;
  /** The platform Consumer’s lease over the VM. */
  readonly leaseId: string | null;
  /** Hash of the original reservation request for replay. */
  readonly requestHash: string;
  /** Hash of the original Docker attachment request, if applied. */
  readonly dockerRequestHash: string | null;
  /** Current allocation generation. */
  readonly generation: number;
  /** Allocation revision that owns the running-state evidence. */
  readonly allocationVersion: number;
  /** Hyper-V node executing the parent VM. */
  readonly nodeId: string;
  /** Physical host backing the allocation. */
  readonly machineId: string;
  /** Durable operation that originally provisions the base. */
  readonly provisionOperationId: string;
  /** Sanitized provisioning diagnostic. */
  readonly provisionDiagnostic: string | null;
  /** Consistent window into the parent environment lifecycle. */
  readonly lifecycleFacts: HyperVUbuntuLifecycleFacts;
  /** Capacity reserved on the host. */
  readonly rootClaim: ResourceAmounts;
  /** Physical pool backing the allocation. */
  readonly rootPoolId: string;
  /** Native identity proved by the parent during provisioning. */
  readonly guest: HyperVUbuntuView["guest"];
  /** Current child registration, when present. */
  readonly docker: HyperVUbuntuView["docker"];
}

/** A proposed placement with the revisions required for its atomic reservation. */
export interface HyperVUbuntuCandidate {
  /** Physical host selected by the inventory lookup. */
  readonly machineId: string;
  /** Current Node version used by reservation. */
  readonly nodeVersion: number;
  /** Configuration for the native runtime. */
  readonly runtimeConfig: unknown;
  /** Verified connection revision selected by inventory. */
  readonly connectionRevisionId: string;
  /** Physical pool for the parent claim. */
  readonly poolId: string;
  /** Image artifact identity. */
  readonly artifactId: string;
  /** Source registry or artifact reference. */
  readonly artifactRef: string;
  /** Verified content digest. */
  readonly contentDigest: string;
  /** Provider-specific bootstrap requirements. */
  readonly requirements: unknown;
  /** Frozen recipe used by the guest. */
  readonly access: unknown;
  /** Guest operating system in catalog metadata. */
  readonly guestOs: string;
  /** Guest architecture in catalog metadata. */
  readonly architecture: string;
  /** Kind of provisionable artifact. */
  readonly environmentKind: string;
  /** Minimum requested resources for this artifact. */
  readonly minimum: ResourceAmounts;
  /** Image version metadata used by reservation. */
  readonly imageVersion: number;
  /** Selected network profile revision. */
  readonly networkRevisionId: string;
  /** Decoded network policy for the selected revision. */
  readonly networkPolicy: unknown;
  /** Platform network deny revision in effect at selection. */
  readonly denyRevisionId: string;
}

/** Verified Docker connection facts used when attaching a child Engine. */
export interface HyperVUbuntuDockerConnection {
  /** Runtime identity related to the connection. */
  readonly runtimeIdentityId: string;
  /** Current verified connection revision. */
  readonly currentRevisionId: string;
  /** Engine identity compared with the parent's proof. */
  readonly nativeId: string;
  /** Provider endpoint published on the child node. */
  readonly providerEndpointId: string;
  /** Native evidence interpreted by the Docker provider. */
  readonly evidence: unknown;
}

/** One parent reservation and its provision command. */
export interface ReserveHyperVUbuntu {
  /** Parent allocation requested by the operator. */
  readonly id: string;
  /** Target Hyper-V node identity. */
  readonly nodeId: string;
  /** Issued Ticket and legal reservation prepared by Ticket admission. */
  readonly ticket: PlacedPlatformTicket;
  /** Initial identity for this placement, when no service Consumer exists yet. */
  readonly consumer: HitchletPlatformConsumer;
  /** Placement and immutable catalog revisions required by the reservation. */
  readonly target: HyperVUbuntuCandidate;
  /** Stable hash for replaying the original request. */
  readonly hash: string;
  /** Provision document frozen by the application and its business modules. */
  readonly accepted: Readonly<Record<string, unknown>>;
  /** Resource contract covering the full parent reservation. */
  readonly resources: ResourceContract;
  /** Operator who requested the reservation. */
  readonly actorId: string;
  /** Controller time at the start of the action. */
  readonly now: number;
}

/** Authenticated daemon and the exact parent delivery that identified it. */
export interface HyperVGuestDockerProof {
  /** Generation of the parent allocation. */
  readonly generation: number;
  /** Successful Hyper-V provision command. */
  readonly operationId: string;
  /** Native VM identifier. */
  readonly vmId: string;
  /** Current authenticated guest address. */
  readonly guestHost: string;
  /** Encrypted credential reference for the verified guest account. */
  readonly secretVersionRef: string;
  /** Native daemon evidence recorded by the Docker provider. */
  readonly evidence: DirectDockerEvidence;
}

/** One proved child Engine attachment and delegated capacity. */
export interface BindHyperVUbuntuDocker {
  /** Parent allocation identity. */
  readonly id: string;
  /** Stable hash for replaying the original attachment request. */
  readonly hash: string;
  /** Display name of the registered child. */
  readonly name: string;
  /** Guest SSH evidence committed with the child pool. */
  readonly proof: HyperVGuestDockerProof;
  /** Physical machine associated with the parent allocation. */
  readonly machineId: string;
  /** Parent allocation revision read with the running-state evidence. */
  readonly allocationVersion: number;
  /** Verified guest Engine identity. */
  readonly guestEngineId: string;
  /** Total capacity allocated to the child pool. */
  readonly total: ResourceAmounts;
  /** System reservation within the child pool. */
  readonly reserve: ResourceAmounts;
  /** Operator who attached the child. */
  readonly actorId: string;
  /** Exclusive deadline of the parent observation used to approve attachment. */
  readonly validBeforeMs: number;
  /** Controller time at the start of the action. */
  readonly now: number;
}

/** Explicit result of a write conditioned on a previously read candidate. */
export type HyperVUbuntuWriteOutcome = "committed" | "conflict";

/** Persistence needed by the application to manage a platform-owned environment. */
export interface HyperVUbuntuStore extends HyperVUbuntuReclamationStore {
  /**
   * Reads a base with its committed resources and verified native receipt.
   * @param id - Platform allocation identity.
   * @returns Current facts when the parent exists.
   */
  base(id: string): Promise<HyperVUbuntuBaseRecord | undefined>;
  /**
   * Reads candidate placements for the reservation.
   * @param input - Operator's selection of node, image, policy and resources.
   * @param now - Current controller observation time.
   * @returns Candidate placements with immutable revision facts.
   */
  candidates(
    input: HyperVUbuntuRequest,
    now: number,
  ): Promise<readonly HyperVUbuntuCandidate[]>;
  /**
   * Commits parent placement, capacity and provision work atomically.
   * @param input - Reservation decision and its observed facts.
   * @returns Whether the previously observed facts still allowed the reservation.
   */
  reserve(input: ReserveHyperVUbuntu): Promise<HyperVUbuntuWriteOutcome>;
  /**
   * Writes the child relationship and its delegated pool atomically.
   * @param input - Attachment decision and proof bound to the parent.
   * @returns Whether the previously observed facts still allowed the attachment.
   */
  bindDocker(input: BindHyperVUbuntuDocker): Promise<HyperVUbuntuWriteOutcome>;
  /**
   * Records release intent and stops admission to the child node.
   * @param id - Parent allocation identity.
   * @param now - Time when release was requested.
   */
  requestRelease(id: string, now: number): Promise<void>;
}

/** Read and transactional write boundary for parent reclamation. */
export interface HyperVUbuntuReclamationStore {
  /**
   * Reads due parents in release order.
   * @returns A bounded set of parent state and child-claim facts.
   */
  drainCandidates(): Promise<readonly HyperVUbuntuDrainFacts[]>;
  /**
   * Revalidates the decision and schedules cleanup in the same atomic transaction.
   * @param decision - Expected parent state and authorized cleanup action.
   * @returns Whether the transaction still matched the decision's facts.
   */
  beginCleanup(decision: HyperVUbuntuDrainDecision): Promise<boolean>;
}
