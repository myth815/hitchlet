import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { provisionCommandDeadline } from "@hitchlet/execution-contract";
import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import {
  HyperVNodeRuntimeConfigSchema,
  HYPERV_UBUNTU_PLATFORM_BOOTSTRAP,
} from "@hitchlet/contracts/admin";
import {
  canonicalJson,
  hyperVCheckoutProvisionSchema,
  hyperVStorageAcceptanceSchema,
  type CapturePlan,
  type CheckoutOperationFence,
  type HyperVCheckoutProvision,
  type HyperVStorageAcceptance,
  type HyperVCheckoutCaptureResult,
  type HyperVRuntimeFacts,
  type HyperVVhdxLayer,
  type HyperVWorkspaceSeed,
} from "@hitchlet/contracts/internal";
import type { VmAllocationIdentity as HyperVAllocationIdentity } from "@hitchlet/contracts/internal";
import {
  hyperVRuntimeFactsForNode,
  createHyperVRuntimeClient,
} from "../runtime/runtime-credentials.js";
import type {
  ResolvedHyperVCleanupRuntime,
  ResolvedHyperVRuntime,
} from "@hitchlet/provider-hyperv/provider";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { HyperVExecutionProviderOptions } from "@hitchlet/provider-hyperv/provider";
import { probeHyperVSsh } from "@hitchlet/provider-hyperv/ssh-readiness";
import type {
  HyperVRuntimeBindings,
  RuntimeAgentJsonTransport,
  SecretReader,
} from "@hitchlet/runtime-client";
import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";

const HYPERV_FACTS_TIMEOUT_MS = 30_000;

export type HyperVCheckoutCaptureBinding = Readonly<{
  /** Original plan for the same save, including the frozen fence and target set. */
  readCapturePlan(
    fence: CheckoutOperationFence,
  ): Promise<CapturePlan | undefined>;
  recordCapturedReplicas(
    result: HyperVCheckoutCaptureResult,
    nativeRuntimeNamespaceId: string,
  ): Promise<void>;
  /** Return only the provider metadata persisted with the committed Storage receipt. */
  readCommittedCheckoutAcceptance(
    fence: CheckoutOperationFence,
  ): Promise<HyperVStorageAcceptance | undefined>;
}>;

/** Storage resolves exact layers on the Runtime selected by the frozen plan. */
export type HyperVCheckoutProvisionResolver = (
  plan: ProvisionPlan,
  nativeRuntimeNamespaceId: string,
  sources: Readonly<{
    sealedSystem?: HyperVVhdxLayer;
    prepareBlankWorkspaceSeed(
      logicalBytes: number,
    ): Promise<HyperVWorkspaceSeed>;
  }>,
) => Promise<HyperVCheckoutProvision | undefined>;

export function createHyperVReadinessPorts(): Pick<
  HyperVExecutionProviderOptions,
  "ssh"
> {
  return { ssh: { verify: probeHyperVSsh } };
}

export type HyperVRuntimeBinding = Readonly<{
  profile: unknown;
  secrets: SecretReader;
  installationId: string;
  runtimeIdentityId: string;
  connectionRevisionId: string;
  nativeRuntimeNamespaceId: string;
  controllerEpoch: number;
}>;

type AttemptFacts = Readonly<{
  namespace: string;
  profile: string;
  viaDevice: boolean;
  facts: HyperVRuntimeFacts;
}>;

/** Resolve authenticated Hyper-V actions and read the seal before create. */
export function createHyperVExecutionResolver(
  bindings: HyperVRuntimeBindings,
  secrets: SecretReader,
  controllerEpoch: number,
  now: () => number,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
  resolveCheckoutProvision?: HyperVCheckoutProvisionResolver,
): Pick<
  HyperVExecutionProviderOptions,
  "resolveRuntime" | "resolveProvisionInventory"
> {
  const proofs = new WeakMap<ProvisionPlan, AttemptFacts>();
  const resolveBinding = (plan: ProvisionPlan) =>
    resolveHyperVExecutionBinding(
      bindings,
      secrets,
      plan,
      controllerEpoch,
      devices,
    );
  return {
    async resolveRuntime(plan, stage) {
      const at = now();
      const { binding, transport } = await resolveBinding(plan);
      const scoped =
        plan.executionPhase !== "observe" &&
        plan.identity.purpose === "tenant" &&
        plan.artifact.guestOS === "windows" &&
        !plan.resources.toolDisk;
      return resolveHyperVRuntimeFromAgent(
        plan,
        binding,
        at,
        transport,
        scoped ? { proofs, stage } : undefined,
        resolveCheckoutProvision,
      );
    },
    async resolveProvisionInventory(plan) {
      const { binding, transport } = await resolveBinding(plan);
      const profile = HyperVNodeRuntimeConfigSchema.parse(binding.profile);
      assertFrozenBinding(binding, plan);
      // The read-only action enforces the frozen namespace and allocation.
      // Create and recovery readiness still obtain the live export proof.
      return {
        runtimeIdentityId: binding.runtimeIdentityId,
        connectionRevisionId: binding.connectionRevisionId,
        artifactDigest: plan.artifact.digest,
        runtime: await actionClient(
          plan,
          binding,
          profile,
          transport,
          binding.nativeRuntimeNamespaceId,
        ),
      };
    },
  };
}

/** Read the current authenticated transport for the frozen operation and exact node. */
async function resolveHyperVExecutionBinding(
  bindings: HyperVRuntimeBindings,
  secrets: SecretReader,
  plan: ProvisionPlan,
  controllerEpoch: number,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
) {
  const row = await bindings.vmProvision(plan.identity);
  if (!row)
    throw new Error(
      "Frozen HyperV operation, revision, or exact Node is unavailable",
    );

  if (row.executionMode !== "hyperv")
    throw new Error("Exact HyperV Node is not configured for HyperV execution");
  const profile = HyperVNodeRuntimeConfigSchema.parse(row.runtimeProfile);
  const activatedGuestKey =
    profile.infrastructureGuest && plan.executionPhase === "observe"
      ? await bindings.hyperVGuestDockerCredential(
          plan.identity.allocationId,
          plan.identity.generation,
        )
      : undefined;
  if (profile.infrastructureGuest && activatedGuestKey) {
    profile.infrastructureGuest.privateKeySecretRef = activatedGuestKey;
  }
  const binding = {
    profile,
    secrets,
    installationId: row.installationId,
    runtimeIdentityId: row.runtimeIdentityId,
    connectionRevisionId: row.connectionRevisionId,
    nativeRuntimeNamespaceId: row.nativeRuntimeNamespaceId,
    controllerEpoch,
  };
  const transport = await devices?.forRevision(
    row.connectionRevisionId,
    "hyperv",
  );
  return { binding, transport };
}

/** Resolve authorized native cleanup and capture for the exact returning allocation. */
export async function resolveHyperVCleanupRuntime(
  bindings: HyperVRuntimeBindings,
  secrets: SecretReader,
  plan: ProvisionPlan,
  authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
  controllerEpoch: number,
  now = Date.now(),
  transport?: RuntimeAgentJsonTransport,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
  checkout?: HyperVCheckoutCaptureBinding & { now?: () => number },
): Promise<ResolvedHyperVCleanupRuntime> {
  if (
    plan.executionPhase !== "cleanup" ||
    authorization.createOperationId !== plan.identity.operationId ||
    !authorization.ownerToken
  )
    throw new Error("HyperV cleanup authorization is invalid");
  const row = await bindings.vmCleanup(
    plan.identity,
    authorization,
    controllerEpoch,
    now,
  );
  if (!row)
    throw new Error(
      "Exact HyperV cleanup operation or current revision is unavailable",
    );
  const selectedTransport =
    transport ??
    (await devices?.forRevision(row.connectionRevisionId, "hyperv", true));
  if (row.executionMode !== "hyperv")
    throw new Error("Exact HyperV Node is not configured for HyperV cleanup");
  const profile = HyperVNodeRuntimeConfigSchema.parse(row.runtimeProfile);
  const remainingMs = (await provisionCommandDeadline(plan)) - now;
  if (remainingMs < 1) throw new Error("HyperV cleanup deadline has expired");
  const facts = await hyperVRuntimeFactsForNode(
    {
      profile,
      secrets,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
    },
    Math.min(HYPERV_FACTS_TIMEOUT_MS, remainingMs),
    selectedTransport,
  );
  if (
    facts.nativeRuntimeNamespaceId !== row.nativeRuntimeNamespaceId ||
    facts.hostOS !== "windows" ||
    facts.hostArchitecture !== "AMD64"
  )
    throw new Error("HyperV cleanup Runtime Agent identity changed");
  const client = await createHyperVRuntimeClient(
    {
      profile,
      secrets,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
      controllerEpoch,
      deadlineMs: plan.deadlineMs ?? (() => provisionCommandDeadline(plan)),
    },
    selectedTransport,
  );
  const boundIdentity: HyperVAllocationIdentity = {
    installationId: plan.identity.installationId,
    runtimeIdentityId: plan.identity.runtimeIdentityId,
    connectionRevisionId: plan.identity.connectionRevisionId,
    allocationId: plan.identity.allocationId,
    generation: plan.identity.generation,
    operationId: plan.identity.operationId,
    controlVersion: plan.identity.controlVersion,
    purpose: plan.identity.purpose,
  };
  const revalidateCheckoutAccess = async () => {
    const current = await bindings.vmCleanup(
      boundIdentity,
      authorization,
      controllerEpoch,
      (checkout?.now ?? Date.now)(),
    );
    if (!current || canonicalJson(current) !== canonicalJson(row))
      throw Error("Hyper-V checkout cleanup authorization changed");
  };
  async function readFrozenCapture(fence: CheckoutOperationFence) {
    const original = await checkout?.readCapturePlan(fence);
    if (!original || canonicalJson(original.fence) !== canonicalJson(fence))
      throw Error("Hyper-V checkout has no matching durable capture plan");
    return original;
  }
  const scopedCheckoutClient = async (identity: HyperVAllocationIdentity) => {
    assertCleanupIdentity(identity, boundIdentity);
    let checkoutTransport = transport;
    if (!checkoutTransport && selectedTransport) {
      // A retired device transport only supports inventory and destruction.
      checkoutTransport = await devices?.forRevision(
        row.connectionRevisionId,
        "hyperv",
      );
      if (!checkoutTransport)
        throw Error("Hyper-V checkout device transport is unavailable");
    }
    return createHyperVRuntimeClient(
      {
        profile,
        secrets,
        installationId: row.installationId,
        runtimeIdentityId: row.runtimeIdentityId,
        expectedNativeRuntimeNamespaceId: row.nativeRuntimeNamespaceId,
        controllerEpoch,
        deadlineMs: plan.deadlineMs ?? (() => provisionCommandDeadline(plan)),
        revalidateAccess: revalidateCheckoutAccess,
      },
      checkoutTransport,
    );
  };
  return {
    runtimeIdentityId: row.runtimeIdentityId,
    connectionRevisionId: row.connectionRevisionId,
    artifactDigest: plan.artifact.digest,
    ...(checkout && {
      async captureStoppedCheckout(identity, vmId, capture) {
        const original = await readFrozenCapture(capture.fence);
        const canonicalCapture = (plan: CapturePlan) =>
          canonicalJson({
            ...plan,
            targets: plan.targets.map(canonicalJson).sort(),
          });
        if (canonicalCapture(original) !== canonicalCapture(capture))
          throw Error("Hyper-V durable checkout capture targets changed");
        const storage = plan.engineStorage;
        if (!storage?.backingId)
          throw Error("Hyper-V capture requires a frozen storage backing");
        const staging = {
          kind: storage.kind,
          path: storage.path,
          backingId: storage.backingId,
        };
        const runtime = await scopedCheckoutClient(identity);
        // Only disk custody is accounted by this composition.
        const result = await runtime.captureStoppedCheckout(
          boundIdentity,
          vmId,
          capture,
          staging,
        );
        await revalidateCheckoutAccess();
        await checkout.recordCapturedReplicas(
          result,
          row.nativeRuntimeNamespaceId,
        );
        return result.proof;
      },
      async acceptCheckoutStorage(identity, vmId, fence) {
        await readFrozenCapture(fence);
        const runtime = await scopedCheckoutClient(identity);
        const committed = await checkout.readCommittedCheckoutAcceptance(fence);
        if (!committed)
          throw Error("Hyper-V checkout has no committed Storage receipt");
        const receipt = hyperVStorageAcceptanceSchema.parse(committed);
        if (receipt.operationId !== fence.operationId)
          throw Error("Hyper-V committed Storage operation changed");
        const result = await runtime.acceptCheckoutStorage(
          boundIdentity,
          vmId,
          fence,
          receipt,
        );
        await revalidateCheckoutAccess();
        return result;
      },
    }),
    runtime: {
      inspect: (identity) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.inspect(boundIdentity);
      },
      stop: (identity, projectDisposition) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.stop(boundIdentity, projectDisposition);
      },
      destroy: (identity, orphanedVmId, projectDisposition) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.destroy(boundIdentity, orphanedVmId, projectDisposition);
      },
    },
  };
}

function assertCleanupIdentity(
  actual: HyperVAllocationIdentity,
  expected: HyperVAllocationIdentity,
): void {
  if (
    actual.installationId !== expected.installationId ||
    actual.runtimeIdentityId !== expected.runtimeIdentityId ||
    actual.connectionRevisionId !== expected.connectionRevisionId ||
    actual.allocationId !== expected.allocationId ||
    actual.generation !== expected.generation ||
    actual.operationId !== expected.operationId ||
    actual.controlVersion !== expected.controlVersion ||
    actual.purpose !== expected.purpose
  )
    throw new Error(
      "HyperV cleanup action identity differs from its authorization",
    );
}

/** Resolve from live authenticated facts and sealed template evidence, never from config hash alone. */
async function resolveHyperVRuntimeFromAgent(
  plan: ProvisionPlan,
  binding: HyperVRuntimeBinding,
  now = Date.now(),
  transport?: RuntimeAgentJsonTransport,
  attempt?: Readonly<{
    proofs: WeakMap<ProvisionPlan, AttemptFacts>;
    stage: "create" | "ready" | undefined;
  }>,
  resolveCheckoutProvision?: HyperVCheckoutProvisionResolver,
): Promise<ResolvedHyperVRuntime> {
  const profile = HyperVNodeRuntimeConfigSchema.parse(binding.profile);
  assertFrozenBinding(binding, plan);

  const remainingMs = (await provisionCommandDeadline(plan)) - now;
  if (remainingMs < 1)
    throw new Error("HyperV Runtime Agent action deadline has expired");
  const previous =
    attempt?.stage === "ready" ? attempt.proofs.get(plan) : undefined;
  if (attempt?.stage === "ready") attempt.proofs.delete(plan);
  const namespace = binding.nativeRuntimeNamespaceId;
  const profileSnapshot = attempt ? JSON.stringify(profile) : "";
  const viaDevice = transport !== undefined;
  const sameSource =
    previous?.namespace === namespace &&
    previous.profile === profileSnapshot &&
    previous.viaDevice === viaDevice;
  const facts = sameSource
    ? previous.facts
    : await hyperVRuntimeFactsForNode(
        {
          profile,
          secrets: binding.secrets,
          installationId: binding.installationId,
          runtimeIdentityId: binding.runtimeIdentityId,
        },
        Math.min(HYPERV_FACTS_TIMEOUT_MS, remainingMs),
        transport,
      );
  assertFactsMatchPlan(facts, binding, plan, now);
  if (attempt?.stage === "create")
    attempt.proofs.set(plan, {
      namespace,
      profile: profileSnapshot,
      viaDevice,
      facts,
    });
  if (
    plan.resources.toolDisk &&
    !facts.toolDiskCache?.digests.includes(plan.resources.toolDisk.digest)
  )
    throw Error("Hyper-V tool disk is missing from the selected host cache");
  if (
    plan.resources.toolDisk?.mode === "read_only" &&
    !facts.toolDiskCache?.readOnlyShare
  )
    throw Error("Hyper-V tool disk read-only share is unavailable");
  const guest = profile.infrastructureGuest;
  const platformGuest =
    plan.bootstrap.mechanism === HYPERV_UBUNTU_PLATFORM_BOOTSTRAP;
  if (platformGuest && (!guest || guest.artifactRef !== plan.artifact.ref))
    throw Error(
      "Hyper-V infrastructure guest credentials do not match the sealed template",
    );

  const proof = facts.templates.find(
    (item) => item.name === plan.artifact.ref,
  )!;
  const checkout = await resolveCheckoutProvision?.(plan, namespace, {
    ...(proof.checkoutSystem && { sealedSystem: proof.checkoutSystem }),
    async prepareBlankWorkspaceSeed(logicalBytes) {
      const storage = plan.engineStorage;
      if (
        !proof.checkoutSystem ||
        plan.executionPhase === "observe" ||
        plan.executionPhase === "cleanup" ||
        !storage?.backingId
      )
        throw Error(
          "Hyper-V blank Workspace seed requires a sealed system and frozen provision backing",
        );
      const client = await actionClient(
        plan,
        binding,
        profile,
        transport,
        namespace,
      );
      return client.prepareCheckoutWorkspaceSeed(plan.identity, {
        storage: {
          kind: storage.kind,
          path: storage.path,
          backingId: storage.backingId,
        },
        guestOs: proof.template.guestOs,
        logicalBytes,
      });
    },
  });
  if (
    !checkout &&
    "checkout" in plan.resolved &&
    plan.resolved.checkout !== undefined
  )
    throw Error("Hyper-V frozen checkout has no resolved disk set");
  const provision = checkout && hyperVCheckoutProvisionSchema.parse(checkout);
  if (provision) {
    const sealed = proof.checkoutSystem;
    const { system } = provision.volumes;
    const base = system.layers[0];
    if (
      !sealed ||
      !base ||
      base.digest !== sealed.digest ||
      base.dataWriteGuid !== sealed.dataWriteGuid ||
      (system.source === "template" &&
        (system.layers.length !== 1 ||
          win32.normalize(base.path).toLowerCase() !==
            win32.normalize(sealed.path).toLowerCase()))
    )
      throw Error(
        "Hyper-V checkout system ancestry does not match the sealed export",
      );
  }
  const runtime = await actionClient(
    plan,
    binding,
    profile,
    transport,
    attempt || provision ? namespace : undefined,
  );

  return {
    runtimeIdentityId: binding.runtimeIdentityId,
    connectionRevisionId: binding.connectionRevisionId,
    artifactDigest: plan.artifact.digest,
    template: proof.template,
    switchName: profile.switchName,
    ...(profile.sshRelay ? { sshRelay: profile.sshRelay } : {}),
    ...(platformGuest && guest
      ? {
          infrastructureGuest: {
            username: guest.username,
            hostPublicKey: guest.hostPublicKey,
            privateKey: await binding.secrets.get(guest.privateKeySecretRef),
          },
        }
      : {}),
    runtime,
    ...(provision && {
      checkout: {
        bindingHash:
          "sha256:" +
          createHash("sha256")
            .update(canonicalJson(provision.volumes))
            .digest("hex"),
        workspaces: provision.volumes.workspaces.map(
          ({ slotId, diskId, partitionId }) => ({
            slotId,
            diskId,
            partitionId,
          }),
        ),
        reconcile: (request, provisionAttemptId) =>
          runtime.reconcileCheckout(request, provision, provisionAttemptId),
      },
    }),
  };
}

function assertFrozenBinding(
  binding: HyperVRuntimeBinding,
  plan: ProvisionPlan,
) {
  if (
    binding.installationId !== plan.identity.installationId ||
    binding.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
    binding.connectionRevisionId !== plan.identity.connectionRevisionId
  )
    throw new Error("HyperV Runtime Agent does not match the frozen plan");
}

function actionClient(
  plan: ProvisionPlan,
  binding: HyperVRuntimeBinding,
  profile: ReturnType<typeof HyperVNodeRuntimeConfigSchema.parse>,
  transport: RuntimeAgentJsonTransport | undefined,
  expectedNativeRuntimeNamespaceId: string | undefined,
) {
  return createHyperVRuntimeClient(
    {
      profile,
      secrets: binding.secrets,
      installationId: binding.installationId,
      runtimeIdentityId: binding.runtimeIdentityId,
      ...(expectedNativeRuntimeNamespaceId
        ? { expectedNativeRuntimeNamespaceId }
        : {}),
      controllerEpoch: binding.controllerEpoch,
      deadlineMs: plan.deadlineMs ?? (() => provisionCommandDeadline(plan)),
    },
    transport,
  );
}

export function assertFactsMatchPlan(
  facts: HyperVRuntimeFacts,
  binding: HyperVRuntimeBinding,
  plan: ProvisionPlan,
  now = Date.now(),
) {
  if (
    !hyperVTemplateProofMatches(facts, {
      nativeRuntimeNamespaceId: binding.nativeRuntimeNamespaceId,
      artifactRef: plan.artifact.ref,
      digest: plan.artifact.digest,
      architecture: plan.artifact.architecture ?? "",
      guestOs: plan.artifact.guestOS ?? "",
    })
  )
    throw Error("Hyper-V frozen export proof unavailable or mismatched");
  const proof = facts.templates.find((p) => p.name === plan.artifact.ref)!;
  if (Date.parse(proof.sealedAt) > now)
    throw Error("Hyper-V template seal is from the future");
}
