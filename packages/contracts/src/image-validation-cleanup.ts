/** Images' final transition to write with the verified allocation return. */
export interface ImageValidationCleanupTransition {
  /** Validation that owned the returned allocation. */
  readonly validationId: string;
  /** Version of the releasing validation used to make the decision. */
  readonly expectedVersion: number;
  /** Final lifecycle state after the physical return. */
  readonly terminalState: "cancelled" | "succeeded" | "failed";
  /** Final qualification outcome for the report. */
  readonly testOutcome: "passed" | "failed";
}
