/** Durable execution operations used by the recovery scheduling pass. */
interface RecoveryWorkerPort {
  reconcileBeforeScheduling(
    onValidationFailure?: (error: unknown) => void,
  ): Promise<number>;
  reconcileScheduledWork(
    onValidationFailure?: (error: unknown) => void,
  ): Promise<number>;
  reconcileOperations(): Promise<number>;
}

/** Ticket placement operation used while starting a scheduling pass. */
interface TicketReservationPort {
  reserveNext(): Promise<unknown>;
}

/** Pending lease decisions reconciled once during startup recovery. */
interface LeaseReconciliationPort {
  reconcilePending(): Promise<unknown>;
}

/** Keeps startup replay on the main lane and delays new reservations until it settles. */
export function createTartRecoveryTick(input: {
  worker: RecoveryWorkerPort;
  tickets: TicketReservationPort;
  leases: LeaseReconciliationPort;
  onValidationFailure?: (error: unknown) => void;
}): () => Promise<void> {
  let initialRecoveryComplete = false;
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      if (!initialRecoveryComplete) {
        await input.worker.reconcileBeforeScheduling(input.onValidationFailure);
        await input.leases.reconcilePending();
        initialRecoveryComplete = true;
      }
      await input.worker.reconcileScheduledWork(input.onValidationFailure);
      for (let index = 0; index < 32; index += 1) {
        if (!(await input.tickets.reserveNext())) break;
      }
      await input.worker.reconcileOperations();
    } finally {
      running = false;
    }
  };
}
