import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isTartCheckoutAction,
  matchesCapturePlan,
  matchesVmAllocationObservation,
  sameVmAllocationOwner,
  tartAllocationIdentitySchema,
  tartInspectionSchema,
  tartRuntimeActionSchema,
  tartRuntimeActionRequestSchema,
  tartRuntimeActionIdentity,
  tartRuntimeActionResponseSchema,
  tartRuntimeFactsRequestSchema,
  tartRuntimeFactsResponseSchema,
  type TartAllocationIdentity,
  type CapturePlan,
  type CheckoutOperationFence,
  type ExecutionRestoreFenceProof,
  type TartCheckpointRegistration,
  type TartCheckoutCaptureResult,
  type TartCheckoutReleaseResult,
  type TartCheckoutVerificationResult,
  type TartGuestBootstrapRequest,
  type TartProjectRequest,
  type TartInspection,
  type TartNetworkPlan,
  type TartReconcileRequest,
  type TartRuntimeAction,
  type TartRuntimeActionResponse,
  type TartRuntimeCheckout,
  type TartRuntimeFacts,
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

export type TartRuntimeHttpClientOptions = Readonly<{
  transport: RuntimeAgentJsonTransport;
  installationId: string;
  runtimeIdentityId: string;
  expectedNativeRuntimeNamespaceId?: string;
  controllerEpoch: number;
  deadlineMs: number | (() => Promise<number>);
  checkout?: TartRuntimeCheckout;
  revalidateAccess?: () => Promise<void>;
  now?: () => number;
}>;

const FACTS_HTTP_TIMEOUT_MS = 30_000;

export type TartCheckoutProbe = Omit<
  Extract<TartRuntimeAction, { kind: "checkout.verify" }>,
  "kind"
>;

/** Authenticated Tart Runtime Agent adapter; transport owns HTTPS, mTLS, secrets and bounds. */
export class TartRuntimeHttpClient {
  private readonly now: () => number;

  constructor(private readonly options: TartRuntimeHttpClientOptions) {
    if (!options.installationId || !options.runtimeIdentityId)
      throw new Error("Tart Runtime Agent identity is required");
    if (
      !Number.isSafeInteger(options.controllerEpoch) ||
      options.controllerEpoch < 1
    )
      throw new Error("Tart Runtime Agent controller epoch is invalid");
    if (
      typeof options.deadlineMs === "number" &&
      (!Number.isSafeInteger(options.deadlineMs) || options.deadlineMs < 1)
    )
      throw new Error("Tart Runtime Agent operation deadline is invalid");
    this.now = options.now ?? Date.now;
  }

  matchesCheckoutBinding(
    binding: Readonly<{
      installationId: string;
      runtimeIdentityId: string;
      nativeRuntimeNamespaceId: string;
      controllerEpoch?: number;
    }>,
  ): boolean {
    return (
      this.options.installationId === binding.installationId &&
      this.options.runtimeIdentityId === binding.runtimeIdentityId &&
      this.options.expectedNativeRuntimeNamespaceId ===
        binding.nativeRuntimeNamespaceId &&
      (binding.controllerEpoch === undefined ||
        this.options.controllerEpoch === binding.controllerEpoch)
    );
  }

  power(
    identity: TartAllocationIdentity,
    target: string,
    action: Extract<TartRuntimeAction, { kind: "power" }>["action"],
  ): Promise<TartInspection> {
    return this.inspection({ kind: "power", identity, target, action });
  }

  inspect(identity: TartAllocationIdentity): Promise<TartInspection> {
    return this.inspection({ kind: "inspect", identity });
  }

  reconcile(
    request: TartReconcileRequest,
    checkout = this.options.checkout,
  ): Promise<TartInspection> {
    return this.inspection({
      kind: "reconcile",
      request,
      ...(checkout && { checkout }),
    });
  }

  async captureCheckout(
    identity: TartAllocationIdentity,
    plan: CapturePlan,
    checkpointRegistration?: TartCheckpointRegistration,
  ): Promise<TartCheckoutCaptureResult> {
    const result = await this.action({
      kind: "checkout.capture",
      identity,
      plan,
      ...(checkpointRegistration && { checkpointRegistration }),
    });
    if (
      !("kind" in result) ||
      result.kind !== "checkout.captured" ||
      !sameVmAllocationOwner(result.capturedIdentity, identity) ||
      result.capturedIdentity.controlVersion !== plan.fence.controlVersion ||
      (result.capturedIdentity.controlVersion === identity.controlVersion &&
        !sameIdentity(result.capturedIdentity, identity)) ||
      !isDeepStrictEqual(result.proof.fence, plan.fence)
    )
      throw new Error(
        "Tart Checkout runtime capture did not match the save operation",
      );
    const targets = new Map(
      plan.targets.map((target) => [target.replicaId, target]),
    );
    const replicas = new Set(result.replicas.map(({ replicaId }) => replicaId));
    const locationPrefix =
      "tart-local:" + this.options.expectedNativeRuntimeNamespaceId + ":";
    if (
      replicas.size !== result.replicas.length ||
      replicas.size !== plan.targets.length ||
      result.replicas.some(
        ({ replicaId, locationRef }) =>
          !targets.has(replicaId) || !locationRef.startsWith(locationPrefix),
      ) ||
      result.proof.disks.length !== targets.size ||
      result.proof.nativeCheckpoint?.checkpointId !==
        result.checkpointStorage?.replicaId ||
      (result.checkpointStorage &&
        !result.checkpointStorage.locationRef.startsWith(locationPrefix))
    )
      throw new Error("Tart Checkout runtime returned unrelated replicas");
    for (const { replicaId, slot, parentVersionId, stopPointId } of result.proof
      .disks) {
      const target = targets.get(replicaId);
      if (
        !target ||
        target.parentVersionId !== parentVersionId ||
        !isDeepStrictEqual(target.slot, slot) ||
        stopPointId !== result.proof.stopPointId
      )
        throw new Error(
          "Tart Checkout runtime returned an unrelated disk proof",
        );
      targets.delete(replicaId);
    }
    const native = result.proof.nativeCheckpoint;
    if (
      Boolean(result.executionUnavailable) !== (plan.retainExecution && !native)
    )
      throw new Error(
        "Tart Checkout runtime omitted the execution retention outcome",
      );
    if (
      native &&
      (!plan.retainExecution ||
        !checkpointRegistration ||
        native.checkoutId !== plan.checkoutId ||
        native.stopPointId !== result.proof.stopPointId ||
        native.registrationId !== checkpointRegistration.registrationId ||
        native.capabilityId !== checkpointRegistration.capabilityId ||
        native.identityAuthorityId !==
          checkpointRegistration.identityAuthorityId ||
        native.scope.kind !== "same_host" ||
        native.scope.hostId !== this.options.expectedNativeRuntimeNamespaceId)
    )
      throw new Error(
        "Tart Checkout runtime returned an unrelated native checkpoint",
      );
    return result;
  }

  async releaseCheckout(
    identity: TartAllocationIdentity,
    operationId: string,
    saveFence: CheckoutOperationFence,
    replica: Extract<
      TartRuntimeAction,
      { kind: "checkout.release" }
    >["replica"],
  ): Promise<TartCheckoutReleaseResult> {
    const result = await this.action({
      kind: "checkout.release",
      identity,
      operationId,
      saveFence,
      replica,
    });
    if (
      !("kind" in result) ||
      result.kind !== "checkout.released" ||
      result.operationId !== operationId ||
      !isDeepStrictEqual(result.saveFence, saveFence) ||
      result.replica.replicaId !== replica.replicaId ||
      result.replica.locationRef !== replica.locationRef
    )
      throw new Error(
        "Tart Checkout runtime returned an unrelated release receipt",
      );
    return result;
  }

  async verifyCheckout(
    input: TartCheckoutProbe,
  ): Promise<TartCheckoutVerificationResult["result"]> {
    const result = await this.action({ ...input, kind: "checkout.verify" });
    if (
      !("kind" in result) ||
      result.kind !== "checkout.verified" ||
      result.challengeId !== input.challengeId
    )
      throw new Error("Tart Runtime Agent verification challenge mismatch");
    const observed = result.result;
    const request = input.request;
    if (observed.status === "unknown") return observed;
    const restored = new Set(
      observed.restoredDisks.map(({ replicaId }) => replicaId),
    );
    if (
      observed.workspaceSlotCount !== input.workspaceSlotCount ||
      observed.networkMode !== request.network.mode ||
      observed.storage.path !== request.engineStorage?.path ||
      observed.storage.kind !== request.engineStorage.kind ||
      observed.storage.backingId !== request.engineStorage.backingId ||
      observed.verifiedAtMs > this.now() ||
      observed.capturePlan.retainExecution ||
      observed.stopped.nativeCheckpoint ||
      observed.capturePlan.targets.length !== input.workspaceSlotCount + 1 ||
      !observed.capturePlan.targets.some(
        ({ slot }) => slot.kind === "system",
      ) ||
      !matchesCapturePlan(observed.capturePlan, observed.stopped) ||
      restored.size !== observed.restoredDisks.length ||
      restored.size !== observed.stopped.disks.length ||
      observed.stopped.disks.some(({ replicaId }) => !restored.has(replicaId))
    )
      throw new Error("Tart Runtime Agent verification observation mismatch");
    return observed;
  }

  async restoreCheckout(
    input: Omit<
      Extract<TartRuntimeAction, { kind: "checkout.restore" }>,
      "kind"
    >,
  ): Promise<ExecutionRestoreFenceProof> {
    const result = await this.action({ kind: "checkout.restore", ...input });
    if ("presence" in result && result.presence === "unknown")
      throw new Error(result.reason);
    if (
      !("kind" in result) ||
      result.kind !== "checkout.restored" ||
      !isDeepStrictEqual(result.proof.checkpoint, input.checkpoint) ||
      !isDeepStrictEqual(result.proof.previous, input.previous) ||
      !isDeepStrictEqual(result.proof.next, input.next)
    )
      throw new Error(
        "Tart Checkout runtime restore did not match the new lease",
      );
    return result.proof;
  }

  bootstrapApply(
    identity: TartAllocationIdentity,
    request: TartGuestBootstrapRequest,
  ): Promise<TartInspection> {
    return this.inspection({
      kind: "bootstrap.apply",
      identity,
      request,
    });
  }

  projectNetwork(
    identity: TartAllocationIdentity,
    request: TartProjectRequest,
  ) {
    return this.inspection({ kind: "network.project", identity, request });
  }

  revokeNetwork(
    identity: TartAllocationIdentity,
    network: TartNetworkPlan,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection> {
    return this.inspection({
      kind: "network.revoke",
      identity,
      network,
      ...(projectDisposition ? { projectDisposition } : {}),
    });
  }

  destroy(
    identity: TartAllocationIdentity,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection> {
    return this.inspection({
      kind: "destroy",
      identity,
      ...(projectDisposition ? { projectDisposition } : {}),
    });
  }

  async facts(): Promise<TartRuntimeFacts> {
    return readTartRuntimeFacts(
      this.options.transport,
      this.options.installationId,
      this.options.runtimeIdentityId,
      FACTS_HTTP_TIMEOUT_MS,
    );
  }

  private async inspection(action: TartRuntimeAction): Promise<TartInspection> {
    return tartInspectionSchema.parse(await this.action(action));
  }

  private async action(
    rawAction: TartRuntimeAction,
  ): Promise<TartRuntimeActionResponse["result"]> {
    const action = tartRuntimeActionSchema.parse(rawAction);
    const deadlineMs =
      typeof this.options.deadlineMs === "number"
        ? this.options.deadlineMs
        : await this.options.deadlineMs();
    const now = this.now();
    const operationRemainingMs = deadlineMs - now;
    if (operationRemainingMs < 1)
      throw new Error("Tart Runtime Agent action deadline has expired");
    const identity = tartRuntimeActionIdentity(action);
    if (
      action.kind === "bootstrap.apply" &&
      !sameIdentity(action.identity, action.request.identity)
    )
      throw new Error("Tart bootstrap identity does not match the action");
    const request = tartRuntimeActionRequestSchema.parse({
      requestNonce: randomUUID(),
      deadline: new Date(deadlineMs).toISOString(),
      controllerEpoch: this.options.controllerEpoch,
      ...(isTartCheckoutAction(action) &&
        this.options.expectedNativeRuntimeNamespaceId && {
          expectedNativeRuntimeNamespaceId:
            this.options.expectedNativeRuntimeNamespaceId,
        }),
      installationId: this.options.installationId,
      runtimeIdentityId: this.options.runtimeIdentityId,
      action,
    });
    assertIdentityBinding(
      identity,
      request.installationId,
      request.runtimeIdentityId,
    );
    await this.options.revalidateAccess?.();
    const response = tartRuntimeActionResponseSchema.parse(
      await this.options.transport.exchangeJson(
        "/v1/tart/actions",
        request,
        operationRemainingMs,
      ),
    );
    if (
      response.requestNonce !== request.requestNonce ||
      response.installationId !== request.installationId ||
      response.runtimeIdentityId !== request.runtimeIdentityId
    )
      throw new Error("Tart Runtime Agent action identity mismatch");
    const result = response.result;
    const matches =
      action.kind === "inspect"
        ? matchesVmAllocationObservation(result.identity, identity)
        : sameIdentity(result.identity, identity);
    if (!matches)
      throw new Error("Tart Runtime Agent result does not match the action");
    return result;
  }
}

/** Read a nonce-bound discovery sample; it is not a qualification receipt. */
export async function readTartRuntimeFacts(
  transport: RuntimeAgentJsonTransport,
  installationId: string,
  runtimeIdentityId: string,
  timeoutMs = FACTS_HTTP_TIMEOUT_MS,
  storagePath?: string,
): Promise<TartRuntimeFacts> {
  const request = tartRuntimeFactsRequestSchema.parse({
    requestNonce: randomUUID(),
    installationId,
    runtimeIdentityId,
    storagePath,
  });
  const response = tartRuntimeFactsResponseSchema.parse(
    await transport.exchangeJson("/v1/tart/facts", request, timeoutMs),
  );
  if (
    response.requestNonce !== request.requestNonce ||
    response.installationId !== request.installationId ||
    response.runtimeIdentityId !== request.runtimeIdentityId
  )
    throw new Error("Tart Runtime Agent facts identity mismatch");
  return response.facts;
}

function assertIdentityBinding(
  rawIdentity: TartAllocationIdentity,
  installationId: string,
  runtimeIdentityId: string,
): void {
  const identity = tartAllocationIdentitySchema.parse(rawIdentity);
  if (
    identity.installationId !== installationId ||
    identity.runtimeIdentityId !== runtimeIdentityId
  )
    throw new Error("Tart Runtime Agent action identity mismatch");
}

function sameIdentity(
  left: TartAllocationIdentity,
  right: TartAllocationIdentity,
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
