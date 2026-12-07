import type { ImageValidationCleanupTransition } from "@hitchlet/contracts/internal";

/** Durable image-validation states relevant to termination. */
export type ImageValidationTerminationState =
  | "queued"
  | "running"
  | "releasing"
  | "cancelled"
  | "failed"
  | "succeeded"
  | "other";

/** Stable causes accepted by the current image-validation workflows. */
export type ImageValidationTerminationReason =
  | "cancelled"
  | "PROFILE_GRANT_REVOKED"
  | "deadline_exceeded"
  | "execution_failed";

/** Provision-operation evidence observed by the persistence adapter. */
export interface ImageValidationProvisionEvidence
{
  /** Provision operation identity, when present. */
  readonly operationId: string | undefined;
  /** Controller epoch observed for the operation. */
  readonly controllerEpoch: number;
  /** Number of execution attempts observed. */
  readonly attemptCount: number;
  /** Hash of the frozen provision request, when present. */
  readonly requestHash: string | undefined;
  /** Last decoded operation result, when present. */
  readonly lastResult: unknown;
}

/** Facts required to decide the legal image-validation termination transition. */
export interface ImageValidationTerminationFacts
{
  /** Current durable validation state. */
  readonly state: ImageValidationTerminationState;
  /** Current validation version used by the adapter's compare-and-swap. */
  readonly version: number;
  /** Identity of the allocation currently owned by this validation. */
  readonly allocationId: string | undefined;
}

/** Requested termination command evaluated by the Images lifecycle. */
export interface ImageValidationTerminationCommand
{
  /** Requested validation identity. */
  readonly validationId: string;
  /** Stable workflow reason. */
  readonly reason: ImageValidationTerminationReason;
  /** Controller observation time in epoch milliseconds. */
  readonly now: number;
}

/** Evidence that a queued validation ended without an allocation. */
export interface ImageValidationNoAllocationEvidence
{
  /** Confirms the allocation absence observed by the adapter. */
  readonly noAllocation: true;
  /** Time at which the absence was verified. */
  readonly verifiedAtMs: number;
}

/** Failure evidence persisted when an allocated validation starts cleanup. */
export interface ImageValidationFailureEvidence
{
  /** Time at which failure termination began. */
  readonly failedAtMs: number;
  /** Stable cause for the failure. */
  readonly reason: ImageValidationTerminationReason;
  /** Provision operation identity, when present. */
  readonly operationId: string | undefined;
  /** Controller epoch observed for the operation. */
  readonly controllerEpoch: number;
  /** Number of execution attempts observed. */
  readonly attemptCount: number;
  /** Hash of the frozen provision request, when present. */
  readonly requestHash: string | undefined;
  /** Last decoded operation result, when present. */
  readonly lastResult: unknown;
}

/** Decision indicating that the requested action has no legal transition. */
export interface ImageValidationNoTerminationDecision
{
  /** Discriminates the no-op decision. */
  readonly kind: "none";
}

/** Decision recording profile revocation during an existing release. */
export interface ImageValidationReleaseRevocationDecision
{
  /** Discriminates the in-progress release decision. */
  readonly kind: "record-revocation-during-release";
  /** Validation identity. */
  readonly validationId: string;
  /** Revocation cause recorded by this transition. */
  readonly reason: "PROFILE_GRANT_REVOKED";
  /** Current validation version required by the persistence compare-and-swap. */
  readonly expectedVersion: number;
  /** Controller observation time in epoch milliseconds. */
  readonly now: number;
}

/** Decision to finish a queued validation after verifying no allocation exists. */
export interface ImageValidationNoAllocationDecision
{
  /** Discriminates the no-allocation terminal transition. */
  readonly kind: "complete-without-allocation";
  /** Validation identity. */
  readonly validationId: string;
  /** Stable termination cause. */
  readonly reason: ImageValidationTerminationReason;
  /** Terminal lifecycle state selected by Images. */
  readonly terminalState: "cancelled" | "failed";
  /** Scheduler projection selected by Images. */
  readonly schedulerState: "complete";
  /** Evidence that no allocation was found. */
  readonly cleanupEvidence: ImageValidationNoAllocationEvidence;
  /** Current validation version required by the persistence compare-and-swap. */
  readonly expectedVersion: number;
  /** Controller observation time in epoch milliseconds. */
  readonly now: number;
}

/** Decision to release an allocation after validation termination. */
export interface ImageValidationAllocationCleanupDecision
{
  /** Discriminates the allocated cleanup transition. */
  readonly kind: "begin-allocation-cleanup";
  /** Validation identity. */
  readonly validationId: string;
  /** Stable termination cause. */
  readonly reason: ImageValidationTerminationReason;
  /** Scheduler projection selected by Images. */
  readonly schedulerState: "releasing";
  /** Current validation version required by the persistence compare-and-swap. */
  readonly expectedVersion: number;
  /** Allocation identity that must be released. */
  readonly allocationId: string;
  /** Operation evidence explaining the failure. */
  readonly failureEvidence: ImageValidationFailureEvidence;
  /** Controller observation time in epoch milliseconds. */
  readonly now: number;
}

/** A legal state transition selected by the Images lifecycle. */
export type ImageValidationTerminationDecision =
  | ImageValidationNoTerminationDecision
  | ImageValidationReleaseRevocationDecision
  | ImageValidationNoAllocationDecision
  | ImageValidationAllocationCleanupDecision;

/** Validation evidence used to settle a verified allocated return. */
export interface ImageValidationCleanupFacts
{
  /** Validation that owned the returned allocation. */
  readonly validationId: string;
  /** Current persisted validation state. */
  readonly state: ImageValidationTerminationState;
  /** Current version of the validation. */
  readonly version: number;
  /** Termination reason recorded while releasing, when present. */
  readonly terminationReason: string | null;
  /** Recorded result of the provider qualification check. */
  readonly testedOutcome: string | null;
}

/** Owns legal termination decisions for image-validation lifecycles. */
export class ImageValidationLifecycle
{
  /** Determines whether the persisted validation deadline has elapsed.
   * @param deadlineMs - Persisted absolute deadline.
   * @param now - Current controller time in epoch milliseconds.
   * @returns Whether the validation is due for termination.
   */
  public isDeadlineDue(deadlineMs: number, now: number): boolean
  {
    return deadlineMs <= now;
  }

  /** Selects the legal termination transition from current lifecycle facts.
   * @param command - Requested termination and observation time.
   * @param facts - Current persisted state and allocation evidence.
   * @returns The lifecycle decision for the adapter to persist atomically.
   */
  public decideTermination(
    command: ImageValidationTerminationCommand,
    facts: ImageValidationTerminationFacts,
  ): ImageValidationTerminationDecision
  {
    if (
      facts.state === "releasing" &&
      command.reason === "PROFILE_GRANT_REVOKED"
    )
    {
      return {
        kind: "record-revocation-during-release",
        validationId: command.validationId,
        reason: command.reason,
        expectedVersion: facts.version,
        now: command.now,
      };
    }
    if (facts.state !== "queued" && facts.state !== "running")
    {
      return { kind: "none" };
    }
    const allocationId: string | undefined = facts.allocationId;
    if (allocationId === undefined)
    {
      if (facts.state === "running")
      {
        throw new Error("Running image validation has no allocation");
      }
      return {
        kind: "complete-without-allocation",
        validationId: command.validationId,
        reason: command.reason,
        terminalState:
          command.reason === "cancelled" ||
          command.reason === "PROFILE_GRANT_REVOKED"
            ? "cancelled"
            : "failed",
        schedulerState: "complete",
        cleanupEvidence: { noAllocation: true, verifiedAtMs: command.now },
        expectedVersion: facts.version,
        now: command.now,
      };
    }
    if (!allocationId)
    {
      throw new TypeError("Allocated image validation requires an allocation identity");
    }
    return {
      kind: "begin-allocation-cleanup",
      validationId: command.validationId,
      reason: command.reason,
      schedulerState: "releasing",
      expectedVersion: facts.version,
      allocationId,
      failureEvidence: {
        failedAtMs: command.now,
        reason: command.reason,
        operationId: undefined,
        controllerEpoch: Number.NaN,
        attemptCount: Number.NaN,
        requestHash: undefined,
        lastResult: null,
      },
      now: command.now,
    };
  }

  /**
   * Selects the final state after the executor verified allocation absence.
   * @param facts - Validation state and prior evidence captured after verified absence.
   * @returns The settlement decision for the allocation return transaction.
   * @throws If the validation is not releasing.
   */
  public settleVerifiedCleanup(
    facts: ImageValidationCleanupFacts,
  ): ImageValidationCleanupTransition
  {
    if (facts.state !== "releasing")
    {
      throw new Error("Only a releasing image validation can settle cleanup");
    }
    const cancelled: boolean =
      facts.terminationReason === "cancelled" ||
      facts.terminationReason === "PROFILE_GRANT_REVOKED";
    const passed: boolean = !cancelled && facts.testedOutcome === "passed";
    return {
      validationId: facts.validationId,
      expectedVersion: facts.version,
      terminalState: cancelled ? "cancelled" : passed ? "succeeded" : "failed",
      testOutcome: passed ? "passed" : "failed",
    };
  }

  /** Adds provision facts to an already selected cleanup transition.
   * @param decision - Cleanup transition selected from validation state facts.
   * @param provision - Provision-operation evidence observed by the adapter.
   * @returns The same decision populated with its durable failure evidence.
   */
  public withProvisionEvidence(
    decision: ImageValidationAllocationCleanupDecision,
    provision: ImageValidationProvisionEvidence,
  ): ImageValidationAllocationCleanupDecision
  {
    return {
      ...decision,
      failureEvidence: {
        ...decision.failureEvidence,
        operationId: provision.operationId,
        controllerEpoch: provision.controllerEpoch,
        attemptCount: provision.attemptCount,
        requestHash: provision.requestHash,
        lastResult: provision.lastResult,
      },
    };
  }
}
