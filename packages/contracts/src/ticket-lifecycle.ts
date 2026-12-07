import type { TerminalReason, TicketState } from "./common.js";
import type { TicketEndOperations } from "./ticket-operations.js";

/** The durable Ticket phases shared by the existing schemas and adapters. */
export type { TicketState as TicketPhase } from "./common.js";

/** Durable facts of one committed Hitchlet Ticket. */
export interface TicketLifecycleSnapshot {
  /** Identity persists from admission through Environment return. */
  readonly ticketId: string;
  /** Operational phase, independent of the Foundation contract and Lease. */
  readonly phase: TicketState;
  /** Expected committed revision for the next write. */
  readonly version: number;
  /** Whether the committed Lease records first use. */
  readonly firstUseConfirmed?: boolean;
  /** Original terminal decision, when one was recorded. */
  readonly terminalReason?: TerminalReason | null;
}

/** Ticket-owned phase changes. Worker attempts and Lease changes have their own states. */
export enum TicketLifecycleAction {
  /** Establishes a new accepted Ticket. */
  Issue = "issue",
  /** Commits placement and the original provisioning intent. */
  Reserve = "reserve",
  /** Records that the reserved Environment is being provisioned. */
  BeginProvisioning = "begin_provisioning",
  /** Confirms the verified handoff, before lease first use. */
  ConfirmDelivery = "confirm_delivery",
  /** Withdraws, returns, or revokes the original Ticket. */
  End = "end",
  /** Ends a Ticket whose authoritative deadline has elapsed. */
  Expire = "expire",
  /** Ends the return after receiving verified cleanup evidence. */
  ConfirmReturn = "confirm_return",
}

/** The initial phase and revision to write with successful admission. */
export type IssuedTicket = Pick<TicketLifecycleSnapshot, "ticketId"> & {
  /** The action that creates this Ticket. */
  readonly action: TicketLifecycleAction.Issue;
  /** The Ticket is accepted without a placement. */
  readonly phase: "queued";
  /** Revision of the newly issued Ticket. */
  readonly version: 1;
};

/** A phase change to commit together with its original atomic effects. */
export interface TicketPhaseTransition<
  Action extends TicketLifecycleAction = TicketLifecycleAction,
  From extends TicketState = TicketState,
  To extends TicketState = TicketState,
> {
  /** Domain action generating the proposed phase change. */
  readonly action: Action;
  /** Ticket targeted by the phase change. */
  readonly ticketId: string;
  /** Phase that must still match when the write runs. */
  readonly from: From;
  /** Phase to write if the original fences pass. */
  readonly to: To;
  /** Ticket version that must still match when the write runs. */
  readonly expectedVersion: number;
}

/** A legal termination from a live Ticket phase and the reason to persist. */
export type TicketTerminationTransition = (
  | TicketPhaseTransition<
      TicketLifecycleAction.End | TicketLifecycleAction.Expire,
      "queued",
      "released"
    >
  | TicketPhaseTransition<
      TicketLifecycleAction.End | TicketLifecycleAction.Expire,
      "reserved" | "provisioning" | "ready",
      "releasing"
    >
) & {
  /** First terminal reason selected by the Ticket. */
  readonly reason: TerminalReason;
  /** A first-use fact behind the decision that must also match under the write lock. */
  readonly expectedFirstUse?: boolean;
};

/** The Ticket return authorized by a failed first-use decision. */
export type FirstUseTimeoutTransition = TicketPhaseTransition<
  TicketLifecycleAction.Expire,
  "ready",
  "releasing"
> & {
  /** Stable reason for a timed-out first-use proposal. */
  readonly reason: "lease_expired";
  /** The Lease must remain unclaimed when the transition commits. */
  readonly expectedFirstUse: false;
};

// Public module ports keep their existing narrow owners. Application, delivery,
// and return callers need distinct capabilities even though they share a Ticket.
export type { TicketApplication, TicketPlacement } from "./ticket-admission.js";
export type {
  TicketCleanupProofPort,
  TicketEndOperations,
  TicketReadOperations,
  TicketReadyInventoryPort,
} from "./ticket-operations.js";
export type { TicketReturnOperations } from "./ticket-return.js";

/** Owner-facing application port to end usage or withdraw the original Ticket. */
export type TicketOwnerEnd = Pick<TicketEndOperations, "requestConsumerEnd">;

/** Operator-facing application port for an audited, versioned revocation. */
export type TicketOperatorEnd = Pick<TicketEndOperations, "requestRevoke">;

/** Compatibility application port for the old, explicitly separated owner commands. */
export type LegacyTicketOwnerEnd = Pick<
  TicketEndOperations,
  "requestCancel" | "requestRelease"
>;

// The tenant-facing command/read interface and its representation are published separately.
export type {
  ConsumerTicketProgress,
  ConsumerTicketStatus,
  TicketClient,
} from "./consumer-ticket.js";
