import type { ManagedNetworkLifetime } from "./managed-network.js";
import type { AdmissionLimit } from "./application-errors.js";
import type { TicketDelegationIntent } from "./ticket-delegation.js";
import type { ResourceAmounts } from "./common.js";
import type { AcquireRequest, EnvironmentAcquireRequest } from "./consumer.js";
import type {
  AcquireClosedReceiptFacts,
  AcquireDecision,
} from "./ticket-acquisition.js";
import type { AcceptedAcquireRequestSchema } from "./schemas.js";

export type {
  AcquireClosedCleanupReceiptFacts,
  AcquireClosedReceiptFacts,
  AcquireClosedReason,
} from "./ticket-acquisition.js";
import type {
  IssuedTicket,
  TicketLifecycleAction,
  TicketPhaseTransition,
} from "./ticket-lifecycle.js";

/** Accepted application produced by validating and normalizing the frozen request. */
export type AcceptedTicketApplication = ReturnType<
  typeof AcceptedAcquireRequestSchema.parse
>;

/** Accepted platform application with a fixed placement and reserved Ticket revision. */
export interface PlacedPlatformTicket {
  /** Legal reservation from the newly issued Ticket. */
  readonly reservation: TicketPhaseTransition<
    TicketLifecycleAction.Reserve,
    "queued",
    "reserved"
  >;
  /** Normalized application retained on the original Ticket. */
  readonly application: AcceptedTicketApplication;
  /** Identity of the Consumer entitled to the placed Ticket. */
  readonly consumerId: string;
  /** Absolute end of the queue window, or null when waiting has no deadline. */
  readonly queueDeadlineMs: number | null;
  /** Absolute end of the provision window. */
  readonly provisionDeadlineMs: number;
}

/** Request-specific controls for the selected consumer contract. */
export interface AcquireOptions {
  /** Whether Hitchlet should automatically accept and renew eligible leases. */
  readonly automaticLease?: boolean;
  /** Whether the caller may recover an existing application without starting a new one. */
  readonly replayOnly?: boolean;
  /** Authenticated parent grant when issuing a delegated Ticket. */
  readonly delegation?: TicketDelegationIntent;
}

/** Accepted application receipt returned after an atomic write or replay. */
export interface AcquireResult {
  /** Original Ticket identifier. */
  readonly ticketId: string;
  /** Phase at acceptance. */
  readonly phase: "queued";
  /** Whether the original application was already recorded. */
  readonly replayed: boolean;
}

/** Eligibility snapshot with no claim reserved. */
export interface AcquirePreview {
  readonly observedAtMs: number;
  readonly capacityGuaranteed: false;
  readonly availability: PlacementAvailability;
  readonly eligibleNodeIds: string[];
  readonly reasons: string[];
}

/** Durable outcome for an application key, independent of its storage representation. */
export interface AcquireReceipt {
  readonly requestHash: string;
  readonly ticketId: string | null;
  readonly rejectedCode?: string;
  readonly admissionLimit?: AdmissionLimit;
  /** Terminal closure recorded under the same idempotency key. */
  readonly closed?: AcquireClosedReceiptFacts;
}

/** Candidate accepted request and frozen grants passed to the persistence adapter. */
export interface AdmissionCommitCommand {
  /** Consumer who will hold the admitted Ticket. */
  readonly consumerId: string;
  /** Principal who owns the submitted key and can recover its decision. */
  readonly receiptOwnerId: string;
  readonly key: string;
  readonly requestHash: string;
  /** The accepted Ticket's initial phase, identity, and revision. */
  readonly issued: IssuedTicket;
  readonly prepared: PreparedAdmission;
  readonly frozenSelection: Record<string, unknown>;
  /** Absolute queue deadline calculated from the accepted policy, if any. */
  readonly queueDeadlineMs: number | null;
  /** Whether the recipient may later grant its own child Tickets. */
  readonly delegable?: boolean;
  /** Authenticated grant and caller idempotency when this is a child. */
  readonly delegation?: TicketDelegationIntent;
}

/** Persistence result keeps transaction details behind the application boundary. */
export type AdmissionCommitOutcome =
  | { readonly kind: "created"; readonly ticketId: string }
  | { readonly kind: "receipt"; readonly receipt: AcquireReceipt }
  | {
      readonly kind: "write_failed";
      /** Original failure to report when the rechecked facts explain no rejection. */
      readonly error: unknown;
      /** Current consumer status after a failed versioned write, when rechecked. */
      readonly consumerActive: boolean | undefined;
      /** Number of queued tickets at the post-failure read, when rechecked. */
      readonly queuedCount: number | undefined;
    };

/** Frozen authorization to reserve one managed network membership. */
export type NetworkAdmission = Readonly<{
  networkId: string;
  ownerId: string;
  access: { gatewayId: string; groupId: string };
  nodeIds: readonly string[];
  /** Node-local transport support for authorized containers. Never public. */
  docker?: {
    readonly routeNodeIds: readonly string[];
    readonly endpointNodeIds: readonly string[];
    readonly isolatedNodeIds: readonly string[];
    readonly transport?: "route" | "endpoint";
  };
  /** Authorized Tart hosts with managed Linux guest endpoints. */
  guestNodeIds?: readonly string[];
  /** Tart hosts configured for managed macOS guests. */
  macosGuestNodeIds?: readonly string[];
  /** Authorized Hyper-V hosts with managed Linux tenant guest endpoints. */
  hypervGuestNodeIds?: readonly string[];
  /** Authorized project endpoints that can publish stable member names. */
  serviceNodeIds?: readonly string[];
  /** Available exits for this network. Only the selected fingerprint is frozen. */
  exits?: Readonly<
    Record<
      string,
      { readonly fingerprint: string; readonly nodeIds: readonly string[] }
    >
  >;
  create?: { name: string; lifetime: ManagedNetworkLifetime };
}>;

/** Prepared admission facts consumed by the atomic persistence operation. */
export interface PreparedAdmission {
  readonly managedNetwork?: NetworkAdmission;
  readonly workspace?: WorkspaceAdmission;
  readonly contract: AcceptedTicketApplication;
  readonly versionId: string;
  readonly networkRevisionId: string;
  readonly frozen: Record<string, unknown>;
  readonly observedAtMs: number;
  readonly commitFacts: AdmissionCommitFacts;
}

/** Semantic application boundary. Implementations map their own persistence model. */
export interface RequestAdmissionPort {
  readonly now: () => number;
  readonly id: () => string;
  /**
   * Freezes the accepted request and authorization used by an application.
   * @param consumerId - Authenticated consumer.
   * @param request - Validated application.
   * @returns The prepared application snapshot.
   */
  prepare(
    consumerId: string,
    request: AcquireRequest,
  ): Promise<PreparedAdmission>;
  /**
   * Finds a previously accepted or rejected application.
   * @param consumerId - Consumer owning the key.
   * @param key - Application key to recover.
   * @returns The original durable receipt, if present.
   */
  receipt(consumerId: string, key: string): Promise<AcquireReceipt | undefined>;
  /**
   * Records the outcome of a rejected application using the same key as acceptance.
   * @param consumerId - Consumer owning the key.
   * @param key - Application key to record.
   * @param requestHash - Canonical request fingerprint.
   * @param code - Public rejection code.
   * @param now - Rejection time.
   * @param admissionLimit - Safe limit feedback to retain with the original decision.
   * @returns The winner of the idempotency-key write.
   */
  reject(
    consumerId: string,
    key: string,
    requestHash: string,
    code: string,
    now: number,
    admissionLimit?: AdmissionLimit,
  ): Promise<AcquireReceipt>;
  /**
   * Atomically seals the original application key as closed when no decision exists.
   * @param consumerId - Consumer owning the key.
   * @param key - Application key being withdrawn.
   * @param requestHash - Canonical original request fingerprint.
   * @param now - Closure time.
   * @returns The winning receipt: accepted, rejected, closed or the new closure.
   */
  withdrawAcquire(
    consumerId: string,
    key: string,
    requestHash: string,
    now: number,
  ): Promise<AcquireReceipt>;
  /**
   * Evaluates currently available candidates against the frozen request.
   * @param prepared - Original accepted authorization and request.
   * @returns Candidate decisions in scheduling order.
   */
  candidates(
    prepared: PreparedAdmission,
  ): Promise<readonly AdmissionCandidate[]>;
  /**
   * Commits the issue and application effects against the same observed facts.
   * @param input - Original application command and frozen selection.
   * @returns The original acceptance, receipt replay or facts about the failed write.
   */
  commit(input: {
    readonly command: AdmissionCommitCommand;
  }): Promise<AdmissionCommitOutcome>;
  /**
   * Broadcasts that an automatic lease may start processing.
   * @param ticketId - Original accepted Ticket.
   */
  queued(ticketId: string): void;
}

/** Candidate facts needed to make an admission decision. */
export interface AdmissionCandidate {
  readonly imageCached?: boolean;
  readonly nodeId: string;
  readonly decision: PlacementDecision;
}

/** Authorized consumer policy facts read from the authoritative store. */
export interface ConsumerAdmissionFacts {
  readonly active: boolean;
  readonly authorization: unknown;
  readonly quota: unknown;
  readonly version: number;
}

/** Published image facts used to resolve and authorize the requested image. */
export interface ImageAdmissionFacts {
  readonly imageId: string;
  readonly status: string;
  readonly imageStatus: string;
  readonly ownerConsumerId: string | null;
}

/** Current network authorization revision. */
export interface NetworkAdmissionFacts {
  readonly revisionId: string;
  readonly policy: unknown;
}

/** Current storage authorization revision. */
export interface StorageAdmissionFacts {
  readonly revisionId: string;
  readonly protocol: string;
  readonly configuration: unknown;
  readonly secretVersionRef: string | null;
}

/** Authorized image-to-node directory entry. */
export interface DirectoryAdmissionFact {
  /** Host architecture, independent of other variants of this version. */
  readonly nodeArchitecture?: string;
  /** The workload needs its existing companion container. */
  readonly containerGroup?: boolean;
  readonly engineStorage?: import("./engine-storage.js").EngineStorageRevision;
  readonly nodeId: string;
  readonly machineId: string;
  readonly siteId: string;
  readonly provider: string;
  readonly architecture: string;
}

/** Published artifact choice and its existing runtime and cache evidence. */
export interface EnvironmentChoice {
  readonly versionId: string;
  readonly kind: "container" | "vm";
  readonly os: "linux" | "windows" | "macos";
  readonly minimum: ResourceAmounts;
  readonly access: "ssh" | "rdp" | "vnc" | "none";
  readonly cached: boolean;
}

export interface EnvironmentDirectorySelection {
  readonly consumerId: string;
  readonly environment: EnvironmentAcquireRequest["environment"];
  readonly imageIds?: readonly string[];
  readonly nodeIds?: readonly string[];
}

/** Semantic read port for current admission facts. */
export interface AdmissionFactsPort {
  environmentChoices?(
    selection: EnvironmentDirectorySelection,
  ): Promise<readonly EnvironmentChoice[]>;
  defaultNetworkProfile?(
    authorizedIds?: readonly string[],
  ): Promise<string | undefined>;

  /**
   * Reads current admission policy for the applicant.
   * @param consumerId - The authenticated consumer.
   * @returns Current consumer facts if present.
   */
  consumer(consumerId: string): Promise<ConsumerAdmissionFacts | undefined>;
  /**
   * Resolves an alias to a currently published version.
   * @param imageId - Image owning the alias.
   * @param alias - Consumer-supplied alias.
   * @returns Resolved version ID if currently published.
   */
  imageAlias(imageId: string, alias: string): Promise<string | undefined>;
  /**
   * Reads the ownership and publication facts for an exact version.
   * @param versionId - The requested image version.
   * @returns The current version and owner if present.
   */
  imageVersion(versionId: string): Promise<ImageAdmissionFacts | undefined>;
  /**
   * Reads the current revision of an active network profile.
   * @param profileId - Authorized network profile.
   * @returns The exact current revision and its policy if available.
   */
  networkRevision(
    profileId: string,
  ): Promise<NetworkAdmissionFacts | undefined>;
  /**
   * Reads the current revision of an active storage profile.
   * @param profileId - Authorized storage profile.
   * @returns The exact current revision and mount metadata if available.
   */
  storageRevision(
    profileId: string,
  ): Promise<StorageAdmissionFacts | undefined>;
  /**
   * Reads the inventory scopes on which the image could run.
   * @param versionId - Published image version.
   * @param nodeIds - Optional authorized Node IDs.
   * @returns Allowed inventory entries.
   */
  authorizedDirectory(
    versionId: string,
    nodeIds?: readonly string[],
    platform?: Pick<EnvironmentChoice, "kind" | "os">,
  ): Promise<readonly DirectoryAdmissionFact[]>;
  /**
   * Looks up the required expiry policy.
   * @param policyId - Explicit requested or configured policy.
   * @returns The matching or default policy ID if available.
   */
  lifecyclePolicy(policyId?: string): Promise<string | undefined>;
  /**
   * Reads the latest system management deny revision.
   * @returns The current revision and rules if configured.
   */
  networkDenyBaseline(): Promise<NetworkDenyAdmissionFacts | undefined>;
}

/** Latest platform management deny revision included in accepted network policy. */
export interface NetworkDenyAdmissionFacts {
  readonly revisionId: string;
  readonly rules: unknown;
}

/** Ticket fields needed by the atomic writer after admission is decided. */
export interface AdmissionCommitFacts {
  readonly consumerId: string;
  readonly consumerVersion: number;
  readonly maxQueued: number | null;
  readonly quotaSnapshot: unknown;
  readonly networkProfileId: string;
  readonly denyRevisionId: string;
  readonly storageGrants: readonly AdmissionStorageGrant[];
  readonly automaticLeaseHorizonSeconds?: number;
}

/** Hitchlet application use cases exposed to transport and composition. */
export interface TicketApplication {
  /**
   * Records or replays an application under the original consumer key.
   * @param consumerId - Authenticated consumer making the application.
   * @param key - Consumer idempotency key.
   * @param input - Submitted resource requirements and preferences.
   * @param options - Controls for accepting a new application or replaying an existing one.
   * @returns Receipt for the accepted Ticket.
   */
  acquire(
    consumerId: string,
    key: string,
    input: unknown,
    options?: AcquireOptions,
  ): Promise<AcquireResult>;

  /**
   * Reads the durable decision for an original consumer acquisition key without changing state.
   * @param consumerId - Authenticated consumer owning the original key.
   * @param key - Original acquisition idempotency key.
   * @param requestHash - Canonical original request fingerprint computed by the shared helper.
   * @returns The original decision, or unknown when no receipt exists for this consumer.
   */
  lookupAcquire(
    consumerId: string,
    key: string,
    requestHash: string,
  ): Promise<AcquireDecision>;

  /**
   * Seals an undecided consumer acquisition key as closed, or returns its original decision.
   * @param consumerId - Authenticated consumer owning the original intent.
   * @param key - Original acquisition idempotency key.
   * @param input - Original acquisition request used to recompute its canonical fingerprint.
   * @returns The accepted, rejected or closed decision; never unknown.
   */
  withdrawAcquire(
    consumerId: string,
    key: string,
    input: unknown,
  ): Promise<AcquireDecision>;

  /**
   * Evaluates an application without reserving capacity.
   * @param consumerId - Authenticated consumer making the inquiry.
   * @param input - Submitted resource requirements and preferences.
   * @returns An advisory eligibility snapshot.
   */
  preview(consumerId: string, input: unknown): Promise<AcquirePreview>;
}

/** Receipt and transaction dependencies for application admission. */
export interface AdmissionPersistence extends AdmissionFactsPort {
  /**
   * Reads the authoritative receipt under a consumer and application key.
   * @param consumerId - Consumer owning the key.
   * @param key - Application key to recover.
   * @returns The original receipt if present.
   */
  admissionReceipt(
    consumerId: string,
    key: string,
  ): Promise<AcquireReceipt | undefined>;
  /**
   * Persists the rejection using the same key race as acceptance.
   * @param consumerId - Consumer owning the key.
   * @param key - Application key to record.
   * @param requestHash - Canonical request fingerprint.
   * @param code - Public rejection code.
   * @param now - Rejection time.
   * @param admissionLimit - Safe limit feedback to retain with the original decision.
   * @returns The winner of the idempotency-key write.
   */
  rejectApplication(
    consumerId: string,
    key: string,
    requestHash: string,
    code: string,
    now: number,
    admissionLimit?: AdmissionLimit,
  ): Promise<AcquireReceipt>;
  /**
   * Seals an undecided key as closed and returns the winning receipt.
   * @param consumerId - Consumer owning the key.
   * @param key - Application key being withdrawn.
   * @param requestHash - Canonical original request fingerprint.
   * @param now - Closure time.
   * @returns The accepted, rejected or closed receipt for the key.
   */
  withdrawAcquire(
    consumerId: string,
    key: string,
    requestHash: string,
    now: number,
  ): Promise<AcquireReceipt>;
  /**
   * Issues the Ticket and commits its receipt and grants atomically.
   * @param command - Prepared acceptance command.
   * @returns The result of the versioned application write.
   */
  admit(command: AdmissionCommitCommand): Promise<AdmissionCommitOutcome>;
}

/** Approved mount fields persisted alongside the issuance transaction. */
export interface AdmissionStorageGrant {
  readonly grantId: string;
  readonly profileId: string;
  readonly revisionId: string;
  readonly path: string;
  readonly mount: string;
  readonly mode: string;
}

/** Whether at least one currently eligible placement can meet the frozen request. */
export type PlacementAvailability =
  | "unsupported"
  | "temporarily_unavailable"
  | "available";

/** Structural fit and current blockers for an environment candidate. */
export interface PlacementDecision {
  readonly environmentMatches: boolean;
  readonly matches: boolean;
  readonly reasonCodes: string[];
}

/** Immutable placement selection and current Node/Machine observations. */
export interface PlacementCandidateFacts {
  /** Transport committed by another project member since acceptance. */
  readonly projectTransport?: "route" | "endpoint";
  readonly imageCached?: boolean;
  readonly nodeId: string;
  readonly nodeVersion: number;
  readonly machineId: string;
  readonly machineVersion: number;
  readonly runtimeIdentityId: string;
  readonly connectionRevisionId: string | null;
  readonly provider: string;
  readonly poolId: string;
  readonly poolVersion: number;
  readonly capabilities: Record<string, unknown>;
  readonly labels: Record<string, unknown>;
  readonly executionMode: PlacementExecutionMode;
  /** Opaque persisted observation echoed back for the atomic write. */
  readonly executionConfigurationFence: string;
  readonly startupToolSession?: boolean;
  readonly artifact: PlacementArtifactFacts | null;
  readonly power: PlacementPowerFacts;
}

/** Published image artifact and provider access metadata for one candidate. */
export interface PlacementArtifactFacts {
  readonly id: string;
  readonly architecture: string;
  readonly guestOs: string;
  readonly minimum: ResourceAmounts;
  readonly requirements: Record<string, unknown>;
  readonly accessRecipe: Record<string, unknown>;
}

/** Inventory and Maintenance decisions consumed by Scheduling. */
export interface PlacementPowerFacts {
  readonly standby: boolean;
  readonly wakeForDemand: boolean;
}

/** Runtime implementations permitted by the installed providers. */
export type PlacementExecutionMode =
  | "simulator"
  | "docker"
  | "tart"
  | "hyperv"
  | "unconfigured";

/** Authorized scopes used to find placements for a frozen request. */
export interface PlacementSearch {
  readonly projectId?: string;
  readonly imageVersion: string;
  readonly providers: readonly string[];
  readonly siteIds: readonly string[];
  readonly nodeIds: readonly string[];
  readonly machineIds: readonly string[];
  readonly kind: string;
  readonly architectures: readonly string[];
  readonly guestOs?: string;
}

/** Inventory and capacity observations needed by candidate matching. */
export interface PlacementDirectory {
  /** Shares advisory machine observations for one scheduling pass. Writes still reread and fence current facts. */
  forSchedulingPass?(now: number): PlacementDirectory;
  /**
   * Reads current placements allowed by the application snapshot.
   * @param query - Image and authorized placement scope.
   * @returns Candidate observations in scheduling order.
   */
  schedulingCandidates(
    query: PlacementSearch,
  ): Promise<readonly PlacementCandidateFacts[]>;
  /**
   * Rechecks current capacity and business admission for a Node.
   * @param candidate - Node and parent machine identity.
   * @param now - Time of placement assessment.
   * @param requested - Resources the Ticket would reserve.
   * @returns Current blockers.
   */
  machineAdmission(
    candidate: Pick<PlacementCandidateFacts, "machineId" | "nodeId">,
    now: number,
    requested: ResourceAmounts,
  ): Promise<PlacementAdmission>;
}

/** Current admission blockers for one Node and resource request. */
export interface PlacementAdmission {
  readonly reasonCodes: readonly string[];
}

/** Installed capabilities that qualify a candidate for the accepted Ticket request. */
export interface PlacementCapabilityChecks {
  /**
   * Checks whether this installation permits new reservations in the candidate's mode.
   * @param mode - Runtime selected by the candidate.
   * @returns Whether this mode is enabled for placement.
   */
  executionEnabled(mode: PlacementExecutionMode): boolean;

  /**
   * Explains a provider or guest incompatibility with the accepted request.
   * @param provider - Registered provider family advertised by the candidate.
   * @param contract - Frozen accepted request.
   * @param guestOs - Guest operating system advertised by the selected artifact.
   * @returns The existing incompatibility reason or null when supported.
   */
  environmentContractReason(
    provider: string,
    contract: AcceptedTicketApplication,
    guestOs: string | null,
  ): string | null;

  /**
   * Checks whether the candidate's implementation supports the requested image access.
   * @param candidate - Registered provider family and selected runtime mode.
   * @param contract - Environment kind and requested access.
   * @param artifact - Published image bootstrap requirements and access recipe.
   * @returns Whether the installed implementation supports the recipe.
   */
  supportsPlacementArtifactAccess(
    candidate: Pick<PlacementCandidateFacts, "provider" | "executionMode">,
    contract: Pick<AcceptedTicketApplication, "kind" | "access">,
    artifact: Pick<PlacementArtifactFacts, "requirements" | "accessRecipe">,
  ): boolean;

  /**
   * Verifies the candidate capability document against the inventory's attestation checks.
   * @param capabilities - Capability evidence advertised by the Node.
   * @returns Whether the reported capability is attested.
   */
  validAttestedCapability(capabilities: Record<string, unknown>): boolean;

  /**
   * Checks current maintenance and admission restrictions for the Node.
   * @param nodeId - Candidate Node.
   * @param now - Time of the placement assessment.
   * @returns Whether the Node is currently open to admission.
   */
}

/** Candidate operations shared by previews and queued placement. */
export interface TicketPlacementMatcher {
  /** Obtains advisory facts scoped to this pass's timestamp and authorization filters. */
  forSchedulingPass?(now: number): TicketPlacementMatcher;
  /**
   * Looks up placements allowed by the original application.
   * @param contract - Frozen accepted request.
   * @param imageVersion - The resolved version.
   * @returns Candidates in established scheduling order.
   */
  findCandidates(
    contract: AcceptedTicketApplication,
    imageVersion: string,
  ): Promise<readonly PlacementCandidateFacts[]>;
  /**
   * Evaluates structural fit and current eligibility for one candidate.
   * @param candidate - Candidate inventory, capability and power facts.
   * @param contract - Frozen accepted request.
   * @param networkRevisionId - The frozen network profile revision.
   * @param frozen - Frozen network and storage selection.
   * @param now - Time of placement assessment.
   * @returns Whether this placement fits and what currently blocks it.
   */
  decide(
    candidate: PlacementCandidateFacts,
    contract: AcceptedTicketApplication,
    networkRevisionId: string,
    frozen: Record<string, unknown>,
    now: number,
    consumerId?: string,
  ): Promise<PlacementDecision>;
}

/** Frozen queue entry examined by placement. */
export interface QueuedTicketPlacement {
  /** Compares the last persisted decision without refreshing its timestamp or version. */
  hasAssessment?(assessment: TicketPlacementAssessment): boolean;
  readonly queueDeadlineMs: number;
  readonly ticketId: string;
  readonly consumerId: string;
  readonly version: number;
  readonly contract: AcceptedTicketApplication;
  readonly frozenSelection: Record<string, unknown>;
  readonly imageVersionId: string;
  readonly networkRevisionId: string;
}

/** Current Resource limits and concurrency limit of the requesting consumer. */
export interface PlacementQuota {
  readonly version: number;
  /** Opaque persisted quota observation echoed back for the atomic write. */
  readonly fence: string;
  readonly limits: ResourceAmounts & {
    readonly maxActiveTickets: number | null;
  };
}

/** Snapshot needed to check the current blockers for one reservation. */
export interface PlacementReservationCheck {
  readonly consumerId: string;
  readonly ticketId: string;
  readonly nodeId: string;
  readonly artifactId: string;
  readonly requested: ResourceAmounts;
  readonly consumerLimits: PlacementQuota["limits"];
}

/** Tentative identities assigned to one attempt before testing quota. */
export interface PlacementAllocation {
  readonly allocationId: string;
  readonly claimId: string;
}

/** Lease and provision operation identities accompanying the new allocation. */
export interface PlacementIntent extends PlacementAllocation {
  readonly leaseId: string;
  readonly operationId: string;
}

/** Proposed reservation and identities of its atomically committed records. */
export interface PlacementReservation extends PlacementIntent {
  readonly check: PlacementReservationCheck;
  readonly ticket: QueuedTicketPlacement;
  /** Ticket phase change to commit in the same transaction as placement. */
  readonly transition: TicketPhaseTransition<
    TicketLifecycleAction.Reserve,
    "queued",
    "reserved"
  >;
  readonly candidate: PlacementCandidateFacts;
  readonly quota: PlacementQuota;
  readonly installationId: string | null;
  readonly controllerEpoch: number;
  readonly now: number;
  readonly deadline: number | null;
}

/** Outcome of attempting to place the same version of a queued Ticket. */
export type PlacementReservationOutcome =
  | { readonly kind: "reserved" }
  | { readonly kind: "changed"; readonly reasons: readonly string[] };

/** Final assessment of an unreserved Ticket for the attempted placement pass. */
export interface TicketPlacementAssessment {
  readonly reasonCodes: readonly string[];
  readonly matchingNodeCount: number;
  readonly availability: PlacementAvailability;
}

/** Persistence and transaction operations needed by the scheduling composition. */
export interface TicketPlacementPersistence {
  /** Join one bounded wake operation without creating a lease or reserving resources. */
  requestWake(
    ticket: QueuedTicketPlacement,
    candidate: PlacementCandidateFacts,
    check: PlacementReservationCheck,
    quota: PlacementQuota,
    now: number,
  ): Promise<boolean>;
  /**
   * Reads queued Tickets that remain within their admission window.
   * @param now - Time shared across the placement pass.
   * @returns Versioned queue entries.
   */
  queuedTickets(now: number): Promise<readonly QueuedTicketPlacement[]>;
  /**
   * Reads the requesting consumer’s current placement limits.
   * @param consumerId - Authenticated consumer for the Ticket.
   * @returns Versioned quota and limits if available.
   */
  consumerQuota(consumerId: string): Promise<PlacementQuota | undefined>;
  /**
   * Checks current conditions that prevent placement.
   * @param input - Observed candidate and requested capacity.
   * @returns Current blockers before attempting the write.
   */
  reservationBlockers(input: PlacementReservationCheck): Promise<string[]>;
  /**
   * Reserves capacity and records the allocation and original execution intent atomically.
   * @param reservation - Proposed placement tied to the observed Ticket and candidate.
   * @returns Whether the versioned write won or current blockers if the facts changed.
   */
  reservePlacement(
    reservation: PlacementReservation,
  ): Promise<PlacementReservationOutcome>;
  /**
   * Records the placement assessment for the same version of a queued Ticket.
   * @param ticketId - Original queued Ticket.
   * @param ticketVersion - Version observed by the placement pass.
   * @param now - Time used to evaluate the Ticket.
   * @param assessment - Eligibility and reasons to persist.
   */
  setSchedulingReason(
    ticketId: string,
    ticketVersion: number,
    now: number,
    assessment: TicketPlacementAssessment,
  ): Promise<void>;
}

/** A Ticket and allocation placed atomically on the selected Node. */
export interface TicketReservation {
  readonly ticketId: string;
  readonly allocationId: string;
  readonly nodeId: string;
}

/** Scheduling operations available to the surrounding Ticket workflow. */
export interface TicketPlacement {
  /**
   * Attempts to place the next eligible queued Ticket.
   * @returns The committed allocation or null when none can proceed.
   */
  reserveNext(): Promise<TicketReservation | null>;
}

/** Project storage selected alongside the Ticket, before any allocation exists. */
export interface WorkspaceAdmission {
  readonly id: string;
  readonly consumerId: string;
  readonly versionId: string;
  readonly bases: Readonly<
    Record<string, import("./project-workspace.js").ProjectBaseLocation>
  >;
  readonly retainedStorage?: import("./engine-storage.js").EngineStorageRevision;
  readonly retainedRuntimeId?: string;
}
