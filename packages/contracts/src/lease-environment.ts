import type {
  LeaseRenewalView,
  RenewOutcome,
  RenewReceipt,
  RenewRequest,
} from "./consumer.js";

/** Domain outcome before the HTTP adapter adds a polling path. */
export type LeaseRenewalResult =
  | Exclude<RenewOutcome, { readonly outcome: "pending" }>
  | (Omit<
      Extract<RenewOutcome, { readonly outcome: "pending" }>,
      "location"
    > & {
      readonly outcome: "pending";
    });
import type {
  TicketLifecycleAction,
  TicketPhaseTransition,
} from "./ticket-lifecycle.js";

/** Confirmed Lease facts needed to decide whether a Ticket owner can use an environment. */
export interface LeaseUsageFacts {
  /** Last committed Lease state. */
  readonly state: string | null;
  /** First accepted use in Unix milliseconds, or null before acceptance. */
  readonly claimedAtMs: number | null;
  /** Current confirmed expiry in Unix milliseconds. */
  readonly expiresAtMs: number | null;
  /** Effective delegation cutoff in Unix milliseconds when this Ticket is a child. */
  readonly authorityUntilMs?: number;
}

/** Lease-owned interpretation of committed first-use and expiry facts. */
export interface LeaseUsagePort {
  /**
   * Checks whether the Lease is confirmed for use at this instant.
   * @param facts - Committed Lease facts.
   * @param now - Observation time in Unix milliseconds.
   * @returns Whether the Lease permits use.
   */
  isUsable(facts: LeaseUsageFacts, now: number): boolean;
}

/** Frozen terms used to calculate the initial Lease window. */
export interface ProvisioningLeaseTerms {
  /** Initial duration approved in the resource request, in seconds. */
  readonly requestedSeconds: number;
  /** Maximum total duration approved for renewal, in seconds. */
  readonly maximumLifetimeSeconds: number;
  /** Effective delegation cutoff in Unix milliseconds when this Ticket is a child. */
  readonly authorityUntilMs?: number;
}

/** Lease window to commit with the verified environment handoff. */
export interface InitialLeaseWindow {
  /** Lease start in Unix milliseconds. */
  readonly starts: number;
  /** Initial claim deadline in Unix milliseconds. */
  readonly claimBy: number;
  /** Initial expiry in Unix milliseconds. */
  readonly expires: number;
  /** Maximum renewal horizon in Unix milliseconds. */
  readonly renewUntil: number;
}

/** Lease policy used when a provisioned environment is ready for handoff. */
export interface InitialLeaseWindowPort {
  /**
   * Establishes the initial window from the approved Lease terms.
   * @param terms - Frozen duration and renewal limit.
   * @param starts - Start of the verified handoff in Unix milliseconds.
   * @returns The window, or undefined when the approved terms or timestamp cannot produce a valid window.
   */
  openInitialWindow(
    terms: ProvisioningLeaseTerms,
    starts: number,
  ): InitialLeaseWindow | undefined;
}

/** Consumer-facing Lease decisions and recovery of pending decisions. */
export interface LeaseOperations {
  /**
   * Proposes a Lease decision under the owner's manual authority.
   * @param consumerId - Authenticated Ticket owner.
   * @param ticketId - Original Ticket identifier.
   * @param key - Original request key.
   * @param request - Observed generation and version with optional duration.
   * @returns The original or newly proposed decision.
   */
  renew(
    consumerId: string,
    ticketId: string,
    key: string,
    request: RenewRequest,
  ): Promise<LeaseRenewalResult>;

  /**
   * Proposes first use or a renewal under the owner's previously approved authority.
   * @param consumerId - Owner of the enrolled Ticket.
   * @param ticketId - Original Ticket identifier.
   * @param request - Observed allocation generation and Lease version.
   */
  maintainAutomatically(
    consumerId: string,
    ticketId: string,
    request: Pick<RenewRequest, "generation" | "expectedLeaseVersion">,
  ): Promise<void>;

  /**
   * Resolves pending decisions in durable order.
   * @returns Number of confirmed or rejected decisions.
   */
  reconcilePending(): Promise<number>;

  /**
   * Reads the original decision in the authenticated owner's scope.
   * @param consumerId - Authenticated Ticket owner.
   * @param ticketId - Original Ticket identifier.
   * @param renewalId - Original proposal identifier.
   * @returns The current view when the decision is visible to the owner.
   */
  get(
    consumerId: string,
    ticketId: string,
    renewalId: string,
  ): Promise<LeaseRenewalView | null>;
}

/** Looks up whether a consumer requested automatic handling on their Ticket. */
export interface LeaseEnrollment {
  /**
   * Reads the frozen handling mode in the authenticated owner's scope.
   * @param consumerId - Authenticated Ticket owner.
   * @param ticketId - Original Ticket identifier.
   * @returns Whether automatic handling was approved for this Ticket.
   */
  isAutomaticTicket(consumerId: string, ticketId: string): Promise<boolean>;
}

/** Records the proposed Lease decision and the receipt tied to that proposal. */
export interface ConfirmLeaseDecision {
  /** Original proposal identifier. */
  readonly renewalId: string;
  /** Ticket on which the Lease was granted. */
  readonly ticketId: string;
  /** Ticket owner whose identity authorizes the decision. */
  readonly consumerId: string;
  /** Decision time in Unix milliseconds. */
  readonly now: number;
  /** Confirmed first use in Unix milliseconds. */
  readonly claimedAt: number;
  /** Receipt recorded with the Lease decision. */
  readonly receipt: RenewReceipt;
}

/** Atomic transaction shared by Lease first use and Ticket acceptance. */
export interface FirstUseLeaseTransaction {
  /**
   * Confirms first use, accepts the matching Ticket contract and records the receipt.
   * @param input - Original proposal, identity, time, and calculated receipt.
   * @returns Whether the original decision won under the current revisions and deadlines.
   */
  confirmFirstUse(input: ConfirmLeaseDecision): Promise<boolean>;
}

/** Expired first-use decision prepared by the Lease workflow. */
export interface ExpiredFirstUseProposal {
  /** Original proposal identifier. */
  readonly renewalId: string;
  /** Identity for the corresponding cleanup if the Ticket still requires it. */
  readonly cleanupId: string;
  /** Time of the Lease decision in Unix milliseconds. */
  readonly now: number;
}

/** Joint rejection and return for a timed-out first-use proposal. */
export interface FirstUseTimeoutPort {
  /**
   * Applies the rejected first-use proposal and any Ticket return in one transaction.
   * @param proposal - Expired decision on the original Lease.
   * @returns Whether the proposal was rejected by this call.
   */
  expireFirstUse(proposal: ExpiredFirstUseProposal): Promise<boolean>;
}

/** Verified native allocation and the original operation fence for its handoff. */
export interface EnvironmentHandoff<Receipt, Resource> {
  /** Verified readiness receipt. */
  readonly receipt: Receipt;
  /** Mode used to create and inspect the allocated resources. */
  readonly executionMode: string;
  /** Identifier of the original provisioning operation. */
  readonly operationId: string;
  /** Owner token for the current operation claim. */
  readonly token: string;
  /** Version of the claimed operation. */
  readonly operationVersion: number;
  /** Allocation receiving the verified evidence. */
  readonly allocationId: string;
  /** Native allocation generation represented by the receipt. */
  readonly generation: number;
  /** Current allocation control version. */
  readonly controlVersion: number;
  /** Ticket receiving the environment. */
  readonly ticketId: string;
  /** Resolved provisioning contract for this allocation. */
  readonly contractId: string;
  /** Owned resources and references verified for this generation. */
  readonly objects: readonly Resource[];
  /** Latest time at which the workflow can commit readiness, in epoch milliseconds. */
  readonly provisionDeadline: number | null;
}

/** Verified handoff and its initial Lease window, ready for a single commit. */
export type ReadyEnvironmentHandoff<Receipt, Resource> = Omit<
  EnvironmentHandoff<Receipt, Resource>,
  "provisionDeadline"
> &
  InitialLeaseWindow;

/** Environment-owned delivery for a verified handoff tied to the original execution. */
export interface EnvironmentDeliveryPort<Receipt, Resource> {
  /**
   * Completes delivery from verified native evidence.
   * @param input - Verified handoff bound to the original operation.
   * @returns Whether the handoff was still eligible.
   */
  confirm(input: EnvironmentHandoff<Receipt, Resource>): Promise<boolean>;
}

/** Atomic transaction shared by an environment delivery and its Ticket, Lease and capacity effects. */
export interface EnvironmentReadyTransaction<Receipt, Resource> {
  /**
   * Stores the native receipt, confirms delivery, opens the Lease and commits capacity in one write.
   * @param input - Verified handoff and its explicitly computed Lease window.
   * @param ticket - The Ticket owner's phase decision at the committed revision.
   * @remarks The writer rechecks operation ownership, revisions and eligibility inside the transaction.
   */
  completeReady(
    input: ReadyEnvironmentHandoff<Receipt, Resource>,
    ticket: TicketPhaseTransition<
      TicketLifecycleAction.ConfirmDelivery,
      "provisioning",
      "ready"
    >,
  ): Promise<void>;
}
