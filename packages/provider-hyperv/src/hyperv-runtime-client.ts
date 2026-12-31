import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  hyperVActionIdentity,
  hyperVCheckoutCaptureResultSchema,
  hyperVRuntimeCheckoutCaptureResponseSchema,
  hyperVRuntimeCheckoutReplicaReleaseResponseSchema,
  hyperVCheckoutReplicaReleaseSchema,
  hyperVCheckoutReplicaReleaseResultSchema,
  hyperVRuntimeWorkspaceSeedResponseSchema,
  hyperVWorkspaceSeedResultSchema,
  hyperVInteractiveReceiptSchema,
  hyperVRuntimeCredentialResponseSchema,
  type HyperVInteractiveRequest,
  hyperVInspectionSchema,
  hyperVConsoleResultSchema,
  type HyperVConsoleRequest,
  vmAllocationIdentitySchema,
  hyperVRuntimeActionSchema,
  hyperVRuntimeActionRequestSchema,
  hyperVRuntimeActionResponseSchema,
  hyperVRuntimeConsoleResponseSchema,
  hyperVRuntimeFactsRequestSchema,
  hyperVRuntimeFactsResponseSchema,
  type VmAllocationIdentity as HyperVAllocationIdentity,
  type HyperVInspection,
  type HyperVRequest,
  type HyperVGuestBootstrapRequest,
  type HyperVRuntimeAction,
  type HyperVRuntimeFacts,
  type HyperVCheckoutCaptureAction,
  type HyperVCheckoutCaptureResult,
  type HyperVCheckoutReplicaRelease,
  type HyperVCheckoutReplicaReleaseProof,
  type HyperVCheckoutProvision,
  type HyperVStorageAcceptance,
  type CheckoutOperationFence,
  type HyperVWorkspaceSeedRequest,
  type HyperVWorkspaceSeed,
} from "@hitchlet/contracts/internal";
export type RuntimeAgentJsonPath =
  | "/v1/network-actions"
  | "/v1/workload-facts"
  | "/v1/storage-facts"
  | "/v1/tool-pack-actions"
  | "/v1/tart/actions"
  | "/v1/tart/facts"
  | "/v1/hyperv/actions"
  | "/v1/hyperv/facts";
export type RuntimeAgentJsonTransport = Readonly<{
  exchangeJson(
    path: RuntimeAgentJsonPath,
    payload: unknown,
    timeoutMs?: number,
  ): Promise<unknown>;
}>;

export type HyperVRuntimeHttpClientOptions = Readonly<{
  transport: RuntimeAgentJsonTransport;
  installationId: string;
  runtimeIdentityId: string;
  expectedNativeRuntimeNamespaceId?: string;
  controllerEpoch: number;
  deadlineMs: number | (() => Promise<number>);
  now?: () => number;
}>;

const FACTS_HTTP_TIMEOUT_MS = 30_000;

/** Authenticated HyperV Runtime Agent adapter; transport owns HTTPS, mTLS, secrets and bounds. */
export class HyperVRuntimeHttpClient {
  private readonly now: () => number;

  constructor(private readonly options: HyperVRuntimeHttpClientOptions) {
    if (!options.installationId || !options.runtimeIdentityId)
      throw new Error("HyperV Runtime Agent identity is required");
    if (
      !Number.isSafeInteger(options.controllerEpoch) ||
      options.controllerEpoch < 1
    )
      throw new Error("HyperV Runtime Agent controller epoch is invalid");
    if (
      typeof options.deadlineMs === "number" &&
      (!Number.isSafeInteger(options.deadlineMs) || options.deadlineMs < 1)
    )
      throw new Error("HyperV Runtime Agent operation deadline is invalid");
    this.now = options.now ?? Date.now;
  }

  withEarlierDeadline(deadlineMs: number): HyperVRuntimeHttpClient {
    return new HyperVRuntimeHttpClient({
      ...this.options,
      deadlineMs: async () =>
        Math.min(
          deadlineMs,
          typeof this.options.deadlineMs === "number"
            ? this.options.deadlineMs
            : await this.options.deadlineMs(),
        ),
    });
  }

  power(
    identity: HyperVAllocationIdentity,
    target: string,
    action: Extract<HyperVRuntimeAction, { kind: "power" }>["action"],
  ): Promise<HyperVInspection> {
    return this.action({ kind: "power", identity, target, action });
  }

  inspect(
    identity: HyperVAllocationIdentity,
    expectedVmId?: string,
    provisionAttemptId?: string,
  ): Promise<HyperVInspection> {
    return this.action({
      kind: "inspect",
      identity,
      ...(expectedVmId ? { expectedVmId } : {}),
      ...(provisionAttemptId ? { provisionAttemptId } : {}),
    });
  }

  reconcile(
    request: HyperVRequest,
    provisionAttemptId?: string,
  ): Promise<HyperVInspection> {
    return this.action({
      kind: "reconcile",
      request,
      ...(provisionAttemptId ? { provisionAttemptId } : {}),
    });
  }

  reconcileCheckout(
    request: HyperVRequest,
    provision: HyperVCheckoutProvision,
    provisionAttemptId?: string,
  ): Promise<HyperVInspection> {
    return this.action({
      kind: "checkout.reconcile",
      request,
      provision,
      ...(provisionAttemptId ? { provisionAttemptId } : {}),
    });
  }

  async prepareCheckoutWorkspaceSeed(
    identity: HyperVAllocationIdentity,
    request: HyperVWorkspaceSeedRequest,
  ): Promise<HyperVWorkspaceSeed> {
    const { seed } = hyperVWorkspaceSeedResultSchema.parse(
      await this.actionResult({
        kind: "checkout.seed",
        identity,
        seed: request,
      }),
    );
    if (
      seed.guestOs !== request.guestOs ||
      seed.logicalBytes !== request.logicalBytes
    )
      throw Error("Hyper-V blank Workspace seed does not match the request");
    return seed;
  }

  bootstrapApply(
    request: HyperVGuestBootstrapRequest,
    provisionAttemptId?: string,
  ): Promise<HyperVInspection> {
    return this.action({
      kind: "bootstrap.apply",
      request,
      ...(provisionAttemptId ? { provisionAttemptId } : {}),
    });
  }

  stop(
    identity: HyperVAllocationIdentity,
    projectDisposition?: "save" | "discard",
  ): Promise<HyperVInspection> {
    return this.action({
      kind: "stop",
      identity,
      ...(projectDisposition ? { projectDisposition } : {}),
    });
  }

  destroy(
    identity: HyperVAllocationIdentity,
    orphanedVmId?: string,
    projectDisposition?: "save" | "discard",
  ): Promise<HyperVInspection> {
    return this.action({
      kind: "destroy",
      identity,
      ...(orphanedVmId ? { orphanedVmId } : {}),
      ...(projectDisposition ? { projectDisposition } : {}),
    });
  }

  async captureStoppedCheckout(
    identity: HyperVAllocationIdentity,
    vmId: string,
    plan: HyperVCheckoutCaptureAction["plan"],
    staging: HyperVCheckoutCaptureAction["staging"],
    execution?: HyperVCheckoutCaptureAction["execution"],
  ): Promise<HyperVCheckoutCaptureResult> {
    const result = hyperVCheckoutCaptureResultSchema.parse(
      await this.actionResult({
        kind: "checkout.capture",
        identity,
        vmId,
        plan,
        staging,
        ...(execution ? { execution } : {}),
      }),
    );
    const { proof } = result;
    const actualTargets = proof.disks
      .map(({ slot, parentVersionId, replicaId }) =>
        canonicalJson({ slot, parentVersionId, replicaId }),
      )
      .sort();
    if (
      result.vmId !== vmId ||
      canonicalJson(proof.fence) !== canonicalJson(plan.fence) ||
      canonicalJson(actualTargets) !==
        canonicalJson(plan.targets.map(canonicalJson).sort()) ||
      proof.disks.some((disk) => disk.stopPointId !== proof.stopPointId)
    )
      throw Error(
        "Hyper-V Runtime capture proof does not match the capture plan",
      );
    if (proof.nativeCheckpoint) {
      const {
        checkoutId,
        nativeIdentityId,
        stopPointId,
        compatibilityId: _,
        ...checkpoint
      } = proof.nativeCheckpoint;
      if (
        !plan.retainExecution ||
        checkoutId !== plan.checkoutId ||
        nativeIdentityId !== vmId ||
        stopPointId !== proof.stopPointId ||
        !execution ||
        canonicalJson(checkpoint) !== canonicalJson(execution.checkpoint)
      )
        throw Error(
          "Hyper-V Runtime checkpoint does not match the capture plan",
        );
    }
    return result;
  }

  acceptCheckoutStorage(
    identity: HyperVAllocationIdentity,
    vmId: string,
    fence: CheckoutOperationFence,
    receipt: HyperVStorageAcceptance,
  ): Promise<HyperVInspection> {
    return this.action({
      kind: "checkout.accept",
      identity,
      vmId,
      fence,
      receipt,
    });
  }

  async releaseCheckoutReplica(
    identity: HyperVAllocationIdentity,
    rawGrant: HyperVCheckoutReplicaRelease,
  ): Promise<HyperVCheckoutReplicaReleaseProof> {
    const grant = hyperVCheckoutReplicaReleaseSchema.parse(rawGrant);
    const { proof } = hyperVCheckoutReplicaReleaseResultSchema.parse(
      await this.actionResult({
        kind: "checkout.release",
        identity,
        grant,
      }),
    );
    const {
      evidenceId: _,
      verifiedAtMs: __,
      presence: ___,
      ...released
    } = proof;
    if (canonicalJson(released) !== canonicalJson(grant))
      throw Error("Hyper-V replica absence proof changed");
    return proof;
  }

  async consoleCredentials(request: HyperVInteractiveRequest) {
    return hyperVInteractiveReceiptSchema.parse(
      await this.actionResult({ kind: "console.credentials", request }),
    );
  }

  async console(request: HyperVConsoleRequest) {
    return hyperVConsoleResultSchema.parse(
      await this.actionResult({ kind: "console", request }),
    );
  }

  async facts(): Promise<HyperVRuntimeFacts> {
    return readHyperVRuntimeFacts(
      this.options.transport,
      this.options.installationId,
      this.options.runtimeIdentityId,
      FACTS_HTTP_TIMEOUT_MS,
    );
  }

  private async action(
    rawAction: HyperVRuntimeAction,
  ): Promise<HyperVInspection> {
    return hyperVInspectionSchema.parse(await this.actionResult(rawAction));
  }

  private async actionResult(rawAction: HyperVRuntimeAction) {
    const action = hyperVRuntimeActionSchema.parse(rawAction);
    const deadlineMs =
      typeof this.options.deadlineMs === "number"
        ? this.options.deadlineMs
        : await this.options.deadlineMs();
    const now = this.now();
    const operationRemainingMs = deadlineMs - now;
    if (operationRemainingMs < 1)
      throw new Error("HyperV Runtime Agent action deadline has expired");
    const identity = hyperVActionIdentity(action);
    const request = hyperVRuntimeActionRequestSchema.parse({
      requestNonce: randomUUID(),
      deadline: new Date(deadlineMs).toISOString(),
      controllerEpoch: this.options.controllerEpoch,
      installationId: this.options.installationId,
      runtimeIdentityId: this.options.runtimeIdentityId,
      ...(this.options.expectedNativeRuntimeNamespaceId
        ? {
            expectedNativeRuntimeNamespaceId:
              this.options.expectedNativeRuntimeNamespaceId,
          }
        : {}),
      action,
    });
    assertIdentityBinding(
      identity,
      request.installationId,
      request.runtimeIdentityId,
    );
    const response = (
      action.kind === "checkout.capture"
        ? hyperVRuntimeCheckoutCaptureResponseSchema
        : action.kind === "checkout.release"
          ? hyperVRuntimeCheckoutReplicaReleaseResponseSchema
          : action.kind === "checkout.seed"
            ? hyperVRuntimeWorkspaceSeedResponseSchema
            : action.kind === "console.credentials"
              ? hyperVRuntimeCredentialResponseSchema
              : action.kind === "console"
                ? hyperVRuntimeConsoleResponseSchema
                : hyperVRuntimeActionResponseSchema
    ).parse(
      await this.options.transport.exchangeJson(
        "/v1/hyperv/actions",
        request,
        operationRemainingMs,
      ),
    );
    if (
      response.requestNonce !== request.requestNonce ||
      response.installationId !== request.installationId ||
      response.runtimeIdentityId !== request.runtimeIdentityId
    )
      throw new Error("HyperV Runtime Agent action identity mismatch");
    const result = response.result;
    if (!sameIdentity(result.identity, identity))
      throw new Error("HyperV Runtime Agent result does not match the action");
    return result;
  }
}

/** Read a nonce-bound discovery sample; it is not a qualification receipt. */
export async function readHyperVRuntimeFacts(
  transport: RuntimeAgentJsonTransport,
  installationId: string,
  runtimeIdentityId: string,
  timeoutMs = FACTS_HTTP_TIMEOUT_MS,
  storagePath?: string,
): Promise<HyperVRuntimeFacts> {
  const request = hyperVRuntimeFactsRequestSchema.parse({
    requestNonce: randomUUID(),
    installationId,
    runtimeIdentityId,
    storagePath,
  });
  const response = hyperVRuntimeFactsResponseSchema.parse(
    await transport.exchangeJson("/v1/hyperv/facts", request, timeoutMs),
  );
  if (
    response.requestNonce !== request.requestNonce ||
    response.installationId !== request.installationId ||
    response.runtimeIdentityId !== request.runtimeIdentityId
  )
    throw new Error("HyperV Runtime Agent facts identity mismatch");
  return response.facts;
}

function assertIdentityBinding(
  rawIdentity: HyperVAllocationIdentity,
  installationId: string,
  runtimeIdentityId: string,
): void {
  const identity = vmAllocationIdentitySchema.parse(rawIdentity);
  if (
    identity.installationId !== installationId ||
    identity.runtimeIdentityId !== runtimeIdentityId
  )
    throw new Error("HyperV Runtime Agent action identity mismatch");
}

function sameIdentity(
  left: HyperVAllocationIdentity,
  right: HyperVAllocationIdentity,
): boolean {
  return (
    left.installationId === right.installationId &&
    left.runtimeIdentityId === right.runtimeIdentityId &&
    left.connectionRevisionId === right.connectionRevisionId &&
    left.allocationId === right.allocationId &&
    left.generation === right.generation &&
    left.operationId === right.operationId &&
    left.controlVersion === right.controlVersion &&
    left.purpose === right.purpose
  );
}
