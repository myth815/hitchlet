import type { ResolvedCheckout } from "./index.js";
import type { DockerFailure } from "@hitchlet/contracts/internal";

/** Durable execution claim and its frozen allocation context. */
export interface ClaimedOperation {
  /** Claimed operation identity. */
  readonly id: string;
  /** Allocation targeted by the original operation. */
  readonly allocationId: string;
  /** Node selected when the allocation was planned. */
  readonly nodeId: string;
  /** Durable operation kind used to dispatch provision or cleanup. */
  readonly kind: string;
  /** Allocation subject for delivery and recovery. */
  readonly purpose: string | null;
  /** Ticket bound to a tenant allocation. */
  readonly ticketId: string | null;
  /** Image validation bound to a qualification allocation. */
  readonly validationId: string | null;
  /** Version held by the operation claimant. */
  readonly version: number;
  /** Allocation generation captured by the operation. */
  readonly generation: number;
  /** Allocation control version captured by the operation. */
  readonly controlVersion: number;
  /** Current control version observed on the allocation. */
  readonly allocationControlVersion: number;
  /** Current desired allocation state. */
  readonly desiredState: string | null;
  /** Original operation deadline in epoch milliseconds. */
  readonly deadlineMs: number | null;
  /** Number of attempts recorded when the claim was acquired. */
  readonly attemptCount: number;
  /** Existing provision contract bound to the allocation. */
  readonly resolvedContractId: string | null;
  /** Frozen runtime connection revision. */
  readonly connectionRevisionId: string | null;
  /** Frozen image artifact identity. */
  readonly imageArtifactId: string | null;
  /** Current attempt token recorded by the adapter. */
  readonly ownerToken: string | null;
  /** Immutable accepted operation input. */
  readonly intent: Readonly<Record<string, unknown>>;
  /** Durable execution receipt and journal facts. */
  readonly result: Readonly<Record<string, unknown>>;
}

/** Claim with the additional facts required to observe a delivered allocation. */
export interface ClaimedIntegrityAudit {
  /** Provision operation serving as the audit cursor. */
  readonly operation: ClaimedOperation;
  /** Observed Ticket version used when settling loss evidence. */
  readonly ticketVersion: number;
  /** Original provider snapshot for replay by the runtime. */
  readonly receiptSnapshot: string | null;
}

/** Stored inputs selected by the allocation when provision was planned. */
export interface FrozenProvisionInputs {
  /** Decoded original request before contract validation. */
  readonly request: unknown;
  /** Frozen acceptance evidence and selected resources. */
  readonly acceptance: Readonly<Record<string, unknown>>;
  readonly checkout?: ResolvedCheckout;
  readonly workspaceDisposition?: import("@hitchlet/contracts/internal").WorkspaceDisposition;
  /** Configuration captured for the selected runtime. */
  readonly runtimeConfig: Readonly<Record<string, unknown>>;
  /** Original placement node. */
  readonly nodeId: string;
  /** Version of the placement node at planning time. */
  readonly nodeVersion: number;
  /** Version of the Ticket or qualification whose acceptance supplied the inputs. */
  readonly subjectVersion: number | null;
  /** Runtime identity captured for the allocation. */
  readonly runtimeIdentityId: string;
  /** Original artifact location. */
  readonly artifactRef: string;
  /** Content digest of the selected artifact. */
  readonly artifactDigest: string;
  /** Guest operating system advertised by the artifact. */
  readonly guestOs: string | null;
  /** Guest architecture advertised by the artifact. */
  readonly architecture: string | null;
  /** Artifact preparation requirements. */
  readonly requirements: Readonly<Record<string, unknown>>;
  /** Frozen artifact access recipe. */
  readonly access: Readonly<Record<string, unknown>>;
  /** Bound contract identity, when available. */
  readonly resolvedContractId: string | null;
}

/** Facts from the original create attempt used during cleanup. */
export interface ProvisionAttemptFacts {
  /** Identity of the original create attempt. */
  readonly id: string;
  /** Durable state of the provision operation. */
  readonly state:
    | "planned"
    | "unknown"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled";
  /** Number of provision claims recorded so far. */
  readonly attemptCount: number;
  /** Time the held create claim stops authorizing work. */
  readonly leaseExpiresAtMs: number;
}

/** Journal evidence asserted by the database adapter before ownership verification. */
export interface JournaledResource {
  /** Provider-issued resource identity. */
  readonly id: string;
  /** Kind of resource to validate against cleanup evidence. */
  readonly kind: string;
  /** Identity and ownership evidence observed during provisioning. */
  readonly ownership: Readonly<Record<string, unknown>>;
  /** Provider metadata reported for the resource. */
  readonly details: Readonly<Record<string, unknown>>;
}

/** Identity and storage facts of the contract already bound to an allocation. */
export interface BoundProvisionContract {
  /** Hash of the resolved components and original allocation context. */
  readonly contractHash: string;
  /** Hash of the originally accepted placement inputs. */
  readonly selectionHash: string;
  /** Node identity bound with the contract. */
  readonly nodeId: string;
  /** Persisted mount observations before storage domain validation. */
  readonly storageBindings: unknown;
}

/** Minimal active-claim evidence needed to persist infrastructure completion. */
export type ProvisionCompletionClaim = Pick<
  ClaimedOperation,
  "id" | "allocationId" | "version" | "generation" | "controlVersion"
>;

/** Active claim and frozen image contract needed to persist proof of validation. */
export type ValidationCompletionClaim = Pick<
  ClaimedOperation,
  "id" | "allocationId" | "version" | "controlVersion" | "intent"
>;

/** Ownership and observation recorded for a provider resource. */
export interface ResourceJournalEntry {
  /** Provider-issued resource identity. */
  readonly id: string;
  /** Allocation whose journal receives the observation. */
  readonly allocationId: string;
  /** Node responsible for the observed resource. */
  readonly nodeId: string;
  /** Allocation generation that owns or references the resource. */
  readonly generation: number;
  /** Provider-neutral kind of resource. */
  readonly kind: string;
  /** Ownership classification reported for the resource. */
  readonly ownership: string;
  /** Frozen allocation identity and reference evidence. */
  readonly identity: Readonly<Record<string, unknown>>;
  /** Held cleanup operation when the provider observed the original resource during return. */
  readonly cleanupClaim?: Readonly<{
    operationId: string;
    token: string;
    version: number;
  }>;
  /** Provider metadata and current contract evidence. */
  readonly details: Readonly<Record<string, unknown>>;
  /** Time the resource observation was obtained. */
  readonly observedAtMs: number;
}

/** Facts and the current claim authorizing the first contract bind. */
export interface ProvisionContractBinding {
  /** Identity chosen for the resolved provision contract. */
  readonly contractId: string;
  /** Hash of the accepted selection. */
  readonly selectionHash: string;
  /** Controller time for this write attempt. */
  readonly now: number;
  /** Network profile revision included in the acceptance. */
  readonly networkRevisionId: string;
  /** Platform network deny revision included in the acceptance. */
  readonly denyRevisionId: string;
  /** Hash of the resolved provision plan. */
  readonly contractHash: string;
  /** Frozen storage mounts and proven native bindings. */
  readonly storageBindings: readonly unknown[];
  /** Frozen network facts used to restore the provision plan. */
  readonly networkBinding: Readonly<Record<string, unknown>>;
  /** Original allocation receiving the binding. */
  readonly allocationId: string;
  /** Allocation generation the binding belongs to. */
  readonly generation: number;
  /** Expected allocation control version at write time. */
  readonly controlVersion: number;
  /** Provision operation authorizing the binding. */
  readonly operationId: string;
  /** Expected version of the currently claimed provision attempt. */
  readonly operationVersion: number;
  /** Current placement node version captured when reading frozen facts. */
  readonly nodeVersion: number;
  /** Current acceptance owner version, if the allocation has such an owner. */
  readonly subjectVersion: number | null;
  /** Token held by the current claim. */
  readonly ownerToken: string;
}

/** Domain record that owns the lifecycle of a failed allocation operation. */
export interface ExecutionRetrySubject {
  /** Owning lifecycle resource. */
  readonly kind: "ticket" | "image_validation" | "environment";
  /** Stable identity of the owning resource. */
  readonly id: string;
  /** Version of the owning resource observed with the operation. */
  readonly version: number;
}

/** Facts read together for a failed operation before an explicit retry. */
export interface FailedOperationFacts {
  /** Original operation identity. */
  readonly id: string;
  /** Compare-and-swap version of the failed operation. */
  readonly version: number;
  /** Number of earlier attempts preserved in the retry receipt. */
  readonly attemptCount: number;
  /** Owning lifecycle resource for the retry event. */
  readonly subject: ExecutionRetrySubject;
}

/** Authorized state and event write for retrying an original operation. */
export interface OperationRetryIntent extends FailedOperationFacts {
  /** Operator reason after normalization. */
  readonly reason: string;
  /** Time when the operation becomes due again. */
  readonly now: number;
  /** Management author and request identity when present. */
  readonly audit?: { readonly actorId: string; readonly requestId: string };
}

/** Semantic persistence dependency of explicit operation retry. */
export interface OperationRetryStore {
  /**
   * Reads the failed operation and its owner in the same snapshot.
   * @param operationId - Original durable operation identity.
   * @returns The facts if the operation is still eligible for evaluation.
   */
  readFailedOperation(
    operationId: string,
  ): Promise<FailedOperationFacts | undefined>;
  /**
   * Rechecks the version and records the state change, event and audit together.
   * @param intent - Retry decision for the original operation.
   */
  commitRetry(intent: OperationRetryIntent): Promise<void>;
}

/** Next durable state chosen after provision or cleanup cannot complete. */
export interface OperationDeferral {
  /** State applied to the current claimed operation. */
  readonly state: "failed" | "unknown";
  /** Next time a worker can recheck the operation. */
  readonly nextCheckAtMs: number;
  /** Bounded diagnostic written on the operation. */
  readonly diagnostic: string;
  /** Whether native readiness observation is still pending. */
  readonly readinessPending: boolean;
}

/** Bounded native evidence and its retry or return decision for a tenant allocation. */
export interface DockerProvisionRecovery {
  /** Number of confirmed exits that have called for restart. */
  readonly restartAttempts: number;
  /** Native evidence bound to the operation that inspected the allocation. */
  readonly detail: DockerFailure;
  /** Next automatic restart attempt, if it fits before the original deadline. */
  readonly retryAtMs: number | null;
  /** Original allocation cleanup intent when restart is impossible. */
  readonly cleanupId?: string;
}
