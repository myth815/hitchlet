import { createHash, randomUUID } from "node:crypto";
import {
  CapturePlanSchema,
  ExecutionRestoreFenceProofSchema,
  ProviderRegistrationSchema,
  StoppedCheckoutProofSchema,
  matchesCapturePlan,
  type CapturePlan,
  type ExecutionRestoreFenceProof,
  type ProviderRegistration,
  type StoppedCheckoutProof,
  type VerifiedProviderCapability,
} from "@hitchlet/contracts/internal";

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
  readonly restoredDisks: readonly { readonly replicaId: string; readonly evidenceId: string }[];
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

export interface CheckoutProviderEvidenceCustody {
  readonly sourceDigest: string;
  readonly evidenceIds: readonly string[];
}

export interface CheckoutProviderVerificationStore {
  target(nodeId: string): Promise<CheckoutProviderVerificationTarget | undefined>;
  record(
    target: CheckoutProviderVerificationTarget,
    challenge: CheckoutProviderVerificationChallenge,
    registration: ProviderRegistration,
    custody: CheckoutProviderEvidenceCustody,
  ): Promise<boolean>;
}

const uuid = (value: unknown): boolean =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

/** The native verifier owns authentication; Inventory binds its receipt to the current epoch and exact scope. */
export class InventoryCheckoutProviderVerification {
  constructor(
    private readonly store: CheckoutProviderVerificationStore,
    private readonly now: () => number = Date.now,
    private readonly nextId: () => string = randomUUID,
  ) {}

  async verify(nodeId: string, verifyNative: VerifyNativeCheckoutProvider): Promise<ProviderRegistration | undefined> {
    const target = await this.store.target(nodeId);
    if (!target) return undefined;
    const challenge: CheckoutProviderVerificationChallenge = {
      verificationId: this.nextId(),
      registrationId: target.registration?.registrationId ?? this.nextId(),
      installationId: target.installationId,
      controllerEpoch: target.controllerEpoch,
      nodeId: target.nodeId,
      machineId: target.machineId,
      runtimeIdentityId: target.runtimeIdentityId,
      nativeRuntimeId: target.nativeRuntimeId,
      connectionRevisionId: target.connectionRevisionId,
      backendKind: target.backendKind,
    };
    const receipt = await verifyNative(target, Object.freeze(challenge));
    if (!receipt) return undefined; // No authenticated observation; do not advertise support.
    if (!uuid(receipt.completionEvidenceId) ||
        Object.keys(challenge).some(key => receipt.source?.[key as keyof typeof challenge] !== challenge[key as keyof typeof challenge]))
      throw Error("checkout_provider_verification_scope_changed");
    const capabilities = receipt.combinations.map(item => this.capability(target, challenge, item));
    const registration = ProviderRegistrationSchema.parse({
      registrationId: challenge.registrationId,
      engineId: target.nodeId,
      runtimeIdentityId: target.runtimeIdentityId,
      connectionRevisionId: target.connectionRevisionId,
      identityAuthorityId: target.installationId,
      capabilities,
    });
    // A custody digest of the authenticated receipt, not a substitute for transport authentication.
    const sourceDigest = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
    const evidenceIds = [...new Set([receipt.completionEvidenceId, ...receipt.combinations.flatMap(item=>[
      item.evidenceId,item.networkEvidenceId,item.cleanupEvidenceId,
      ...(item.acceleratorEvidenceId ? [item.acceleratorEvidenceId] : []),
      ...item.stopped.disks.map(disk=>disk.evidenceId), ...item.restoredDisks.map(disk=>disk.evidenceId),
      ...(item.executionRestore ? [item.executionRestore.fence.evidenceId,item.executionRestore.stateReadbackEvidenceId] : []),
    ])])];
    if (!evidenceIds.every(uuid)) throw Error("checkout_provider_verification_evidence_invalid");
    return await this.store.record(target, challenge, registration, {sourceDigest,evidenceIds}) ? registration : undefined;
  }

  private capability(
    target: CheckoutProviderVerificationTarget,
    challenge: CheckoutProviderVerificationChallenge,
    item: NativeCheckoutCombinationEvidence,
  ): VerifiedProviderCapability {
    const plan = CapturePlanSchema.parse(item.capturePlan);
    const stopped = StoppedCheckoutProofSchema.parse(item.stopped);
    if (item.kind !== (target.backendKind === "docker" ? "container" : "vm") ||
        !uuid(item.networkEvidenceId) || !uuid(item.cleanupEvidenceId) ||
        (item.accelerators.length > 0 && !uuid(item.acceleratorEvidenceId)) ||
        plan.checkoutId === undefined || !plan.targets.some(disk => disk.slot.kind === "system") ||
        !matchesCapturePlan(plan, stopped))
      throw Error("checkout_provider_disk_verification_incomplete");
    const restored = new Set(item.restoredDisks.map(disk => disk.replicaId));
    if (restored.size !== plan.targets.length || item.restoredDisks.length !== restored.size ||
        item.restoredDisks.some(disk => !uuid(disk.evidenceId)) ||
        plan.targets.some(disk => !restored.has(disk.replicaId)))
      throw Error("checkout_provider_disk_verification_incomplete");
    let executionCheckpoint: VerifiedProviderCapability["executionCheckpoint"] = "none";
    if (item.executionRestore) {
      const restoredExecution = ExecutionRestoreFenceProofSchema.parse(item.executionRestore.fence);
      const native = stopped.nativeCheckpoint;
      if (!native || !uuid(item.executionRestore.stateReadbackEvidenceId) ||
          native.registrationId !== challenge.registrationId ||
          native.capabilityId !== item.capabilityId ||
          native.identityAuthorityId !== target.installationId ||
          (native.scope.kind === "same_host" && native.scope.hostId !== target.machineId) ||
          JSON.stringify(native) !== JSON.stringify(restoredExecution.checkpoint) ||
          JSON.stringify(stopped.fence) !== JSON.stringify(restoredExecution.previous))
        throw Error("checkout_provider_execution_verification_incomplete");
      executionCheckpoint = native.scope.kind;
    }
    return {
      capabilityId: item.capabilityId,
      evidenceId: item.evidenceId,
      verifiedAtMs: this.now(),
      kind: item.kind,
      architecture: item.architecture,
      guestOs: item.guestOs,
      accelerators: item.accelerators,
      network: item.network,
      storage: { workspaceSlotCount: plan.targets.filter(disk => disk.slot.kind === "workspace").length, saveAtStopPoint: true },
      executionCheckpoint,
    };
  }
}
