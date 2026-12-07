import type { TicketTerminationTransition } from "./ticket-lifecycle.js";

/** Durable resource action referenced by the Ticket contract. */
export enum LeaseContractEvidenceKind {
  /** The original allocation and the command that prepared it. */
  Provision = "provision",
  /** The verified cleanup operation that completed the return. */
  Cleanup = "cleanup",
}

/** Stable, non-secret references to a resource action and its generation. */
export interface LeaseContractEvidence {
  /** Kind of physical action recorded in Hitchlet. */
  readonly kind: LeaseContractEvidenceKind;
  /** Original Hitchlet Ticket. */
  readonly ticketId: string;
  /** Authoritative physical allocation. */
  readonly allocationId: string;
  /** Original lease of the allocation. */
  readonly leaseId: string;
  /** Allocation generation observed by the operation. */
  readonly generation: number;
  /** Allocation control version expected by the operation. */
  readonly controlVersion: number;
  /** Original provision or cleanup operation. */
  readonly operationId: string;
}

/** A recorded Ticket termination with the proof available for settlement. */
export interface TicketReturnCandidate {
  /** Original Hitchlet Ticket with a durable terminal reason. */
  readonly ticketId: string;
  /** Terminal reason last recorded by the Ticket workflow. */
  readonly reason: string;
  /** Verified cleanup of the matching resource generation, when available. */
  readonly evidence: LeaseContractEvidence | null;
}

/** Supplies recorded terminations together with verified resource evidence. */
export interface TicketReturnEvidenceSource {
  /**
   * Reads contracts that still need recall or settlement.
   * @returns Ordered termination facts with any verified return of the same Ticket and resource generation.
   */
  pendingReturns(): Promise<readonly TicketReturnCandidate[]>;
}

/** Cause of the platform closing a delegated Ticket. */
export type TicketBranchClosureCause =
  | "parent_ticket_recalled"
  | "delegation_expired";

/** Operational facts for a delegated Ticket whose inherited authority ended. */
export interface TicketBranchClosure {
  /** Ticket identifier in the original Foundation ledger. */
  readonly ticketId: string;
  /** Observed operational phase and version awaiting a guarded transition. */
  readonly phase: "queued" | "reserved" | "provisioning" | "ready";
  /** Observed Ticket version used in the termination transaction. */
  readonly version: number;
  /** Why the Ticket's original authority can no longer be used. */
  readonly cause: TicketBranchClosureCause;
}

/** Normal Ticket termination caused by a recall or expiry higher in the branch. */
export interface TicketBranchTermination {
  /** Operational transition prepared by the Ticket lifecycle. */
  readonly transition: TicketTerminationTransition;
  /** Additional detail identifying the delegated authority that ended. */
  readonly cause: TicketBranchClosureCause;
  /** Controller time used for the original termination event. */
  readonly now: number;
  /** Identity of the cleanup operation if the Ticket had an allocation. */
  readonly cleanupId: string;
  /** Stable reference to the termination for native cleanup. */
  readonly requestHash: string;
}

/** Durable branch authority and versioned Ticket termination writes. */
export interface TicketBranchReturnStore {
  /**
   * Finds live Tickets with a closed ancestor or an expired delegated term.
   * @param now - Controller time used to select due authorities.
   * @returns Branch terminations ready for lifecycle decisions.
   */
  pendingBranchReturns(now: number): Promise<readonly TicketBranchClosure[]>;
  /**
   * Rechecks the inherited authority and commits the ordinary termination and cleanup intent.
   * @param input - The proposed Ticket transition and its durable cleanup identity.
   */
  terminateBranchTicket(input: TicketBranchTermination): Promise<void>;
}

/** Reads and advances a committed Ticket during return reconciliation. */
export interface TicketReturnLedger<Snapshot, Command> {
  /**
   * Reads the current committed Ticket revision.
   * @param ticketId - Original Ticket identity.
   * @returns The committed snapshot, when the Ticket has a contract.
   */
  read(ticketId: string): Promise<Snapshot | undefined>;

  /**
   * Executes the original prepared contract command.
   * @param command - A command targeting one committed Ticket revision.
   * @returns The ledger result after executing the command.
   */
  execute(command: Command): Promise<unknown>;
}

/** A confirmed resource loss tied to the still-current native audit. */
export interface LostAllocation {
  /** Original Ticket identifier. */
  readonly id: string;
  /** Version of the Ticket covered by the audit. */
  readonly version: number;
  /** Verified loss detail. */
  readonly detail: string;
  /** Allocation control version covered by the audit. */
  readonly expectedControlVersion: number;
  /** Controller epoch that owns the audit. */
  readonly expectedEpoch: number;
  /** Original audit operation. */
  readonly auditOperationId: string;
  /** Current audit operation token. */
  readonly auditToken: string;
  /** Current audit operation version. */
  readonly auditOperationVersion: number;
}

/** Termination command written atomically with the cleanup intent. */
export interface LostAllocationTermination extends LostAllocation {
  /** Ticket phase that must still match at commit. */
  readonly phase: "ready";
  /** Stable internal terminal reason. */
  readonly reason: "resource_lost";
  /** Identifier of the cleanup operation. */
  readonly cleanupId: string;
  /** Hash tying the notice to the original evidence. */
  readonly requestHash: string;
  /** Timestamp in epoch milliseconds. */
  readonly now: number;
}

/** Durable Ticket actions supplied to the allocation-loss and return workflow. */
export interface ReturnReconciliationPort {
  /**
   * Records termination and its cleanup intent from a verified loss.
   * @param input - Original Ticket and native audit ownership.
   */
  terminateAllocated(input: LostAllocationTermination): Promise<void>;

  /**
   * Applies eligible Ticket deadlines.
   * @returns How many Tickets ended during this scan.
   */
  expireDue(): Promise<number>;

  /**
   * Reconciles Foundation recalls using verified return evidence.
   * @returns How many contract terminations were examined.
   */
  reconcileTerminations(): Promise<number>;
}

/** Return workflow available to the executor and its background lanes. */
export interface TicketReturnOperations {
  /**
   * Records a Ticket termination following a verified native observation.
   * @param input - Original Ticket and the observation's execution fence.
   */
  reportResourceLost(input: LostAllocation): Promise<void>;

  /**
   * Processes due Ticket deadlines.
   * @returns How many Tickets ended during this scan.
   */
  expireDue(): Promise<number>;

  /**
   * Applies deadlines and reconciles contract recalls with physical evidence.
   * @returns How many Tickets ended during this pass.
   */
  reconcile(): Promise<number>;
}
