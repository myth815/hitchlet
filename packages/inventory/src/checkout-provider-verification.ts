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

import type { CheckoutProviderVerificationTarget, CheckoutProviderVerificationChallenge, NativeCheckoutCombinationEvidence, NativeCheckoutVerification, VerifyNativeCheckoutProvider } from "@hitchlet/contracts/internal";
export type { CheckoutProviderVerificationTarget, CheckoutProviderVerificationChallenge, NativeCheckoutCombinationEvidence, NativeCheckoutVerification, VerifyNativeCheckoutProvider } from "@hitchlet/contracts/internal";

/** Custody metadata derived from authenticated native verification evidence. */
export interface CheckoutProviderEvidenceCustody
{
  /** Digest of the exact authenticated completion receipt. */
  readonly sourceDigest: string;
  /** Original evidence identifiers retained for the observed verification. */
  readonly evidenceIds: readonly string[];
}

/** Inventory persistence boundary for current native provider verification. */
export interface CheckoutProviderVerificationStore
{
  /**
   * Reads the current provider authority before native verification.
   * @param nodeId - Exact Inventory node being inspected.
   * @returns Current authority, or absence when the node is unavailable.
   */
  target(nodeId: string): Promise<CheckoutProviderVerificationTarget | undefined>;
  /**
   * Commits a verified registration only against the original challenge and authority.
   * @param target - Current verified registration target.
   * @param challenge - Original native verification challenge.
   * @param registration - Validated current provider registration.
   * @param custody - Exact authenticated completion evidence custody.
   * @returns Whether the original current challenge was committed.
   */
  record(
    target: CheckoutProviderVerificationTarget,
    challenge: CheckoutProviderVerificationChallenge,
    registration: ProviderRegistration,
    custody: CheckoutProviderEvidenceCustody,
  ): Promise<boolean>;
}

const uuid: (value: unknown) => boolean = (value: unknown): boolean =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

/** The native verifier owns authentication; Inventory binds its receipt to the current epoch and exact scope. */
export class InventoryCheckoutProviderVerification
{
  /**
   * Injects the Inventory verification authority, clock and identity generator.
   * @param store - Inventory persistence boundary for the current verification.
   * @param now - Current time provider for verified receipt timestamps.
   * @param nextId - Identity generator for the native verification challenge.
   */
  public constructor(
    private readonly store: CheckoutProviderVerificationStore,
    private readonly now: () => number = Date.now,
    private readonly nextId: () => string = randomUUID,
  )
  {}

  /**
   * Runs authenticated native verification and publishes a current verified capability registration.
   * @param nodeId - Exact Inventory node being inspected.
   * @param verifyNative - Authenticated native verification callback.
   * @returns Verified registration, or absence without native proof.
   */
  public async verify(nodeId: string, verifyNative: VerifyNativeCheckoutProvider): Promise<ProviderRegistration | undefined>
  {
    const target: CheckoutProviderVerificationTarget | undefined = await this.store.target(nodeId);
    if (!target)
    {
      return undefined;
    }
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
    const receipt: NativeCheckoutVerification | undefined = await verifyNative(target, Object.freeze(challenge));
    if (!receipt)
    {
      return undefined;
    } // No authenticated observation; do not advertise support.
    if (!uuid(receipt.completionEvidenceId) ||
        Object.keys(challenge).some((key: string) => receipt.source?.[key as keyof typeof challenge] !== challenge[key as keyof typeof challenge]))
      {
        throw Error("checkout_provider_verification_scope_changed");
      }
    const capabilities: VerifiedProviderCapability[] = receipt.combinations.map((item: NativeCheckoutCombinationEvidence) => this.capability(target, challenge, item));
    const registration: ProviderRegistration = ProviderRegistrationSchema.parse({
      registrationId: challenge.registrationId,
      engineId: target.nodeId,
      runtimeIdentityId: target.runtimeIdentityId,
      connectionRevisionId: target.connectionRevisionId,
      identityAuthorityId: target.installationId,
      capabilities,
    });
    // A custody digest of the authenticated receipt, not a substitute for transport authentication.
    const sourceDigest: string = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
    const evidenceIds: string[] = [...new Set<string>([receipt.completionEvidenceId, ...receipt.combinations.flatMap((item: NativeCheckoutCombinationEvidence)=>[
      item.evidenceId,item.networkEvidenceId,item.cleanupEvidenceId,
      ...(item.acceleratorEvidenceId ? [item.acceleratorEvidenceId] : []),
      ...item.stopped.disks.map((disk: StoppedCheckoutProof["disks"][number])=>disk.evidenceId), ...item.restoredDisks.map((disk: NativeCheckoutCombinationEvidence["restoredDisks"][number])=>disk.evidenceId),
      ...(item.executionRestore ? [item.executionRestore.fence.evidenceId,item.executionRestore.stateReadbackEvidenceId] : []),
    ])])];
    if (!evidenceIds.every(uuid))
    {
      throw Error("checkout_provider_verification_evidence_invalid");
    }
    return await this.store.record(target, challenge, registration, {sourceDigest,evidenceIds}) ? registration : undefined;
  }

  /**
   * Validates one exact native network, disk and optional execution-state combination.
   * @param target - Current verified registration target.
   * @param challenge - Original native verification challenge.
   * @param item - Exact observed native capability combination.
   * @returns Validated capability combination.
   */
  private capability(
    target: CheckoutProviderVerificationTarget,
    challenge: CheckoutProviderVerificationChallenge,
    item: NativeCheckoutCombinationEvidence,
  ): VerifiedProviderCapability
  {
    const plan: CapturePlan = CapturePlanSchema.parse(item.capturePlan);
    const stopped: StoppedCheckoutProof = StoppedCheckoutProofSchema.parse(item.stopped);
    if (item.kind !== (target.backendKind === "docker" ? "container" : "vm") ||
        !uuid(item.networkEvidenceId) || !uuid(item.cleanupEvidenceId) ||
        (item.accelerators.length > 0 && !uuid(item.acceleratorEvidenceId)) ||
        plan.checkoutId === undefined || !plan.targets.some((disk: CapturePlan["targets"][number]) => disk.slot.kind === "system") ||
        !matchesCapturePlan(plan, stopped))
      {
        throw Error("checkout_provider_disk_verification_incomplete");
      }
    const restored: Set<string> = new Set<string>(item.restoredDisks.map((disk: NativeCheckoutCombinationEvidence["restoredDisks"][number]) => disk.replicaId));
    if (restored.size !== plan.targets.length || item.restoredDisks.length !== restored.size ||
        item.restoredDisks.some((disk: NativeCheckoutCombinationEvidence["restoredDisks"][number]) => !uuid(disk.evidenceId)) ||
        plan.targets.some((disk: CapturePlan["targets"][number]) => !restored.has(disk.replicaId)))
      {
        throw Error("checkout_provider_disk_verification_incomplete");
      }
    let executionCheckpoint: VerifiedProviderCapability["executionCheckpoint"] = "none";
    if (item.executionRestore)
    {
      const restoredExecution: ExecutionRestoreFenceProof = ExecutionRestoreFenceProofSchema.parse(item.executionRestore.fence);
      const native: StoppedCheckoutProof["nativeCheckpoint"] = stopped.nativeCheckpoint;
      if (!native || !uuid(item.executionRestore.stateReadbackEvidenceId) ||
          native.registrationId !== challenge.registrationId ||
          native.capabilityId !== item.capabilityId ||
          native.identityAuthorityId !== target.installationId ||
          (native.scope.kind === "same_host" && native.scope.hostId !== target.machineId) ||
          JSON.stringify(native) !== JSON.stringify(restoredExecution.checkpoint) ||
          JSON.stringify(stopped.fence) !== JSON.stringify(restoredExecution.previous))
        {
          throw Error("checkout_provider_execution_verification_incomplete");
        }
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
      storage: { workspaceSlotCount: plan.targets.filter((disk: CapturePlan["targets"][number]) => disk.slot.kind === "workspace").length, saveAtStopPoint: true },
      executionCheckpoint,
    };
  }
}
