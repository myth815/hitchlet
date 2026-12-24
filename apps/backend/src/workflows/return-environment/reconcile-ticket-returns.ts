import type { TicketCommand } from "@differentiableai/foundation/tickets";
import type {
  TicketBranchReturnStore,
  TicketReturnEvidenceSource,
  TicketReturnLedger,
  TicketReturnOperations,
} from "@hitchlet/contracts/ticket-return";
import {
  FoundationTicketReturnReconciler,
  TicketDeadlineService,
  TicketReturns,
  type TicketDeadlineConflict,
  type TicketDeadlineStore,
  type TicketLifecycleEvents,
} from "@hitchlet/tickets";
import type {
  HitchletLeaseContract,
  LeaseContractEvidence,
  LeaseContractScope,
} from "@hitchlet/tickets/contract";

/** Command for a committed Hitchlet Ticket, validated by Foundation. */
type TicketReturnCommand = TicketCommand<
  LeaseContractScope,
  LeaseContractEvidence
>;

/** Inputs and adapter ports needed to assemble the Ticket return workflow. */
export interface TicketReturnsDependencies {
  /** Controller clock returning Unix milliseconds. */
  readonly now: () => number;
  /** Cleanup operation identifier source. */
  readonly id: () => string;
  /** Optional wake-up for durable termination. */
  readonly events: TicketLifecycleEvents | undefined;
  /** Durable deadline operations for due Tickets and terminal cleanup intents. */
  readonly deadlineStore: TicketDeadlineStore;
  /** Classifies expected lost compare-and-set races from the deadline store. */
  readonly isDeadlineConflict: TicketDeadlineConflict;
  /** Original Foundation ledger used to recall and settle contracts. */
  readonly ledger: TicketReturnLedger<
    HitchletLeaseContract,
    TicketReturnCommand
  >;
  /** Durable terminations and verified cleanup evidence. */
  readonly evidence: TicketReturnEvidenceSource;
  /** Delegated branch closures and operational termination writes. */
  readonly branches: TicketBranchReturnStore;
}

/**
 * Composes the Ticket return workflow with its injected deadline, ledger, evidence and branch ports.
 * @param dependencies - Controller clock, identifiers, notifications and durable adapters.
 * @returns The assembled return workflow.
 */
export function createTicketReturns(
  dependencies: TicketReturnsDependencies,
): TicketReturnOperations {
  const deadlines: TicketDeadlineService = new TicketDeadlineService(
    dependencies.deadlineStore,
    dependencies.now,
    dependencies.id,
    dependencies.events,
    dependencies.isDeadlineConflict,
  );
  const reconciliation: FoundationTicketReturnReconciler =
    new FoundationTicketReturnReconciler(
      dependencies.ledger,
      dependencies.evidence,
      dependencies.branches,
      dependencies.now,
      dependencies.id,
    );
  return new TicketReturns(
    {
      terminateAllocated: async (input) => {
        await deadlines.terminateAllocated(input);
      },
      expireDue: deadlines.expireDue.bind(deadlines),
      reconcileTerminations:
        reconciliation.reconcileTerminations.bind(reconciliation),
    },
    dependencies.now,
    dependencies.id,
  );
}
