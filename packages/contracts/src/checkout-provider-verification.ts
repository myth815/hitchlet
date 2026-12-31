import type {
  CapturePlan,
  ExecutionRestoreFenceProof,
  ProviderRegistration,
  StoppedCheckoutProof,
  VerifiedProviderCapability,
} from "./checkout-runtime.js";

/** Current verified inventory identity, not a request supplied by a consumer. */
export interface CheckoutProviderVerificationTarget {
  readonly installationId: string;
  readonly controllerEpoch: number;
  readonly nodeId: string;
  readonly machineId: string;
  readonly nodeVersion: number;
  readonly runtimeIdentityId: string;
  readonly nativeRuntimeId: string;
  readonly connectionId: string;
  readonly connectionRevisionId: string;
  readonly backendKind: "docker" | "hyperv" | "tart";
  readonly configJson: string;
  readonly engineStorageJson: string | null;
  readonly registration?: ProviderRegistration;
}

/** Bound challenge echoed only by the authenticated native verification adapter. */
export interface CheckoutProviderVerificationChallenge {
  readonly verificationId: string;
  readonly registrationId: string;
  readonly installationId: string;
  readonly controllerEpoch: number;
  readonly nodeId: string;
  readonly machineId: string;
  readonly runtimeIdentityId: string;
  readonly nativeRuntimeId: string;
  readonly connectionRevisionId: string;
  readonly backendKind: CheckoutProviderVerificationTarget["backendKind"];
}

/** One actually exercised combination, with disk and execution restore proof kept separate. */
export interface NativeCheckoutCombinationEvidence {
  readonly capabilityId: string;
  readonly evidenceId: string;
  readonly kind: VerifiedProviderCapability["kind"];
  readonly architecture: VerifiedProviderCapability["architecture"];
  readonly guestOs: VerifiedProviderCapability["guestOs"];
  readonly accelerators: VerifiedProviderCapability["accelerators"];
  readonly acceleratorEvidenceId?: string;
  readonly network: VerifiedProviderCapability["network"];
  readonly networkEvidenceId: string;
  readonly capturePlan: CapturePlan;
  readonly stopped: StoppedCheckoutProof;
  readonly restoredDisks: readonly {
    readonly replicaId: string;
    readonly evidenceId: string;
  }[];
  readonly cleanupEvidenceId: string;
  readonly executionRestore?: {
    readonly fence: ExecutionRestoreFenceProof;
    readonly stateReadbackEvidenceId: string;
  };
}

/** An authenticated disposable native acceptance result; unsupported makes no claim. */
export interface NativeCheckoutVerification {
  readonly source: CheckoutProviderVerificationChallenge;
  readonly completionEvidenceId: string;
  readonly combinations: readonly NativeCheckoutCombinationEvidence[];
}

/** Only the verified adapter is wired to this callback, not a public qualification DTO. */
export type VerifyNativeCheckoutProvider = (
  target: CheckoutProviderVerificationTarget,
  challenge: CheckoutProviderVerificationChallenge,
) => Promise<NativeCheckoutVerification | undefined>;
