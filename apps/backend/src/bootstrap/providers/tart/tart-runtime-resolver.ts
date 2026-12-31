import { isDeepStrictEqual } from "node:util";
import { provisionCommandDeadline } from "@hitchlet/execution-contract";
import { TartNodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import {
  tartRuntimeCheckoutSchema,
  type CapturePlan,
  type CheckoutOperationFence,
  type TartAllocationIdentity,
  type TartCheckpointRegistration,
  type TartCheckoutCaptureResult,
  type TartGuestBootstrapRequest,
  type TartRuntimeCheckout,
  type TartRuntimeFacts,
} from "@hitchlet/contracts/internal";
import { requireProvisioningTartTemplate } from "@hitchlet/provider-tart";
import {
  tartRuntimeFactsForNode,
  createTartRuntimeClient,
} from "../runtime/runtime-credentials.js";
import {
  tartNetworkPlanFor,
  type TartCheckoutPort,
  type TartExecutionProviderOptions,
  type ResolvedTartCleanupRuntime,
  type ResolvedTartRuntime,
} from "@hitchlet/provider-tart/provider";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { TartRuntimeHttpClient } from "@hitchlet/provider-tart/runtime-client";
import { probeTartSsh } from "@hitchlet/provider-tart/ssh-readiness";
import type {
  RuntimeAgentJsonTransport,
  SecretReader,
  TartRuntimeBindings,
} from "@hitchlet/runtime-client";
import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";
import {
  createTartCheckoutBootstrap,
  type TartCheckoutBootstrapBindings,
} from "./tart-checkout-bootstrap.js";

const TART_FACTS_TIMEOUT_MS = 30_000;

type TartAuthenticatedRuntime = ResolvedTartRuntime & {
  runtime: TartRuntimeHttpClient;
};

/** The Storage and lease owners supply frozen inputs, then receive the native replicas before publication. */
export type TartCheckoutBindings = Readonly<{
  nativeAuthority?: TartCheckoutBootstrapBindings;
  open?(plan: ProvisionPlan): Promise<TartRuntimeCheckout | undefined>;
  capture(plan: CapturePlan): Promise<
    Readonly<{
      plan: ProvisionPlan;
      checkpointRegistration?: TartCheckpointRegistration;
      receive(result: TartCheckoutCaptureResult): Promise<void>;
    }>
  >;
  restore(...args: Parameters<TartCheckoutPort["restoreNative"]>): Promise<
    Readonly<{
      plan: ProvisionPlan;
      bootstrap: TartGuestBootstrapRequest;
    }>
  >;
}>;

export function createTartReadinessPorts(): Pick<
  TartExecutionProviderOptions,
  "ssh"
> {
  return { ssh: { verify: probeTartSsh } };
}

export type TartRuntimeBinding = Readonly<{
  profile: unknown;
  secrets: SecretReader;
  installationId: string;
  runtimeIdentityId: string;
  connectionRevisionId: string;
  nativeRuntimeNamespaceId: string;
  controllerEpoch: number;
}>;

/** Resolve the current authenticated transport from the exact frozen operation and its Tart Node. */
export async function resolveTartExecutionRuntime(
  bindings: TartRuntimeBindings,
  secrets: SecretReader,
  plan: ProvisionPlan,
  controllerEpoch: number,
  now = Date.now(),
  devices?: Pick<DeviceVmRuntime, "forRevision">,
  checkoutSource?: TartCheckoutBindings["open"],
): Promise<TartAuthenticatedRuntime> {
  const row = await bindings.vmProvision(plan.identity);
  if (!row)
    throw new Error(
      "Frozen Tart operation, revision, or exact Node is unavailable",
    );

  if (row.executionMode !== "tart")
    throw new Error("Exact Tart Node is not configured for Tart execution");
  const checkout = await checkoutForPlan(plan, checkoutSource);
  return resolveTartRuntimeFromAgent(
    plan,
    {
      profile: TartNodeRuntimeConfigSchema.parse(row.runtimeProfile),
      secrets,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
      connectionRevisionId: row.connectionRevisionId,
      nativeRuntimeNamespaceId: row.nativeRuntimeNamespaceId,
      controllerEpoch,
    },
    now,
    await devices?.forRevision(row.connectionRevisionId, "tart"),
    checkout,
    checkout &&
      (async () => {
        plan.provisionClaim?.signal.throwIfAborted();
        if (!isDeepStrictEqual(await bindings.vmProvision(plan.identity), row))
          throw new Error("Tart checkout provision authorization changed");
      }),
  );
}

/** Resolve only read/stop/delete methods from an active, exact cleanup operation. */
export async function resolveTartCleanupRuntime(
  bindings: TartRuntimeBindings,
  secrets: SecretReader,
  plan: ProvisionPlan,
  authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
  controllerEpoch: number,
  now = Date.now(),
  transport?: RuntimeAgentJsonTransport,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): Promise<ResolvedTartCleanupRuntime> {
  const { client, boundIdentity } = await resolveTartCleanupClient(
    bindings,
    secrets,
    plan,
    authorization,
    controllerEpoch,
    now,
    transport,
    devices,
  );
  return {
    runtimeIdentityId: boundIdentity.runtimeIdentityId,
    connectionRevisionId: boundIdentity.connectionRevisionId,
    artifactDigest: plan.artifact.digest,
    runtime: {
      inspect: (identity) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.inspect(boundIdentity);
      },
      revokeNetwork: (identity, network, projectDisposition) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.revokeNetwork(boundIdentity, network, projectDisposition);
      },
      destroy: (identity, projectDisposition) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.destroy(boundIdentity, projectDisposition);
      },
    },
  };
}

async function resolveTartCleanupClient(
  bindings: TartRuntimeBindings,
  secrets: SecretReader,
  plan: ProvisionPlan,
  authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
  controllerEpoch: number,
  now: number,
  transport?: RuntimeAgentJsonTransport,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
  captureClock?: () => number,
): Promise<{
  client: TartRuntimeHttpClient;
  boundIdentity: TartAllocationIdentity;
}> {
  if (
    plan.executionPhase !== "cleanup" ||
    authorization.createOperationId !== plan.identity.operationId ||
    !authorization.ownerToken
  )
    throw new Error("Tart cleanup authorization is invalid");
  const row = await bindings.vmCleanup(
    plan.identity,
    authorization,
    controllerEpoch,
    now,
  );
  if (!row)
    throw new Error(
      "Exact Tart cleanup operation or current revision is unavailable",
    );
  const selectedTransport =
    transport ??
    (await devices?.forRevision(row.connectionRevisionId, "tart", true));
  if (row.executionMode !== "tart")
    throw new Error("Exact Tart Node is not configured for Tart cleanup");
  const profile = TartNodeRuntimeConfigSchema.parse(row.runtimeProfile);
  const remainingMs = (await provisionCommandDeadline(plan)) - now;
  if (remainingMs < 1) throw new Error("Tart cleanup deadline has expired");
  const facts = await tartRuntimeFactsForNode(
    {
      profile,
      secrets,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
    },
    Math.min(TART_FACTS_TIMEOUT_MS, remainingMs),
    selectedTransport,
  );
  if (
    facts.nativeRuntimeNamespaceId !== row.nativeRuntimeNamespaceId ||
    facts.hostOS !== "macos" ||
    facts.hostArch !== "arm64"
  )
    throw new Error("Tart cleanup Runtime Agent identity changed");
  const client = createTartRuntimeClient(
    {
      profile,
      secrets,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
      controllerEpoch,
      expectedNativeRuntimeNamespaceId: row.nativeRuntimeNamespaceId,
      deadlineMs:
        captureClock && authorization.liveClaim
          ? () => authorization.liveClaim!.renew()
          : (plan.deadlineMs ?? (() => provisionCommandDeadline(plan))),
      ...(captureClock && {
        now: captureClock,
        revalidateAccess: async () => {
          authorization.liveClaim?.signal.throwIfAborted();
          const current = await bindings.vmCleanup(
            plan.identity,
            authorization,
            controllerEpoch,
            captureClock(),
          );
          if (!isDeepStrictEqual(current, row))
            throw new Error("Tart checkout cleanup authorization changed");
        },
      }),
    },
    selectedTransport,
  );
  const boundIdentity: TartAllocationIdentity = {
    installationId: plan.identity.installationId,
    runtimeIdentityId: plan.identity.runtimeIdentityId,
    connectionRevisionId: plan.identity.connectionRevisionId,
    allocationId: plan.identity.allocationId,
    generation: plan.identity.generation,
    operationId: plan.identity.operationId,
    controlVersion: plan.identity.controlVersion,
    purpose: plan.identity.purpose,
  };
  return { client, boundIdentity };
}

function assertCleanupIdentity(
  actual: TartAllocationIdentity,
  expected: TartAllocationIdentity,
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
      "Tart cleanup action identity differs from its authorization",
    );
}

/** Resolve from live authenticated facts and sealed template evidence, never from config hash alone. */
export async function resolveTartRuntimeFromAgent(
  plan: ProvisionPlan,
  binding: TartRuntimeBinding,
  now = Date.now(),
  transport?: RuntimeAgentJsonTransport,
  checkout?: TartRuntimeCheckout,
  revalidateAccess?: () => Promise<void>,
): Promise<TartAuthenticatedRuntime> {
  const profile = TartNodeRuntimeConfigSchema.parse(binding.profile);
  if (
    binding.installationId !== plan.identity.installationId ||
    binding.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
    binding.connectionRevisionId !== plan.identity.connectionRevisionId
  )
    throw new Error("Tart Runtime Agent does not match the frozen plan");

  const remainingMs = (await provisionCommandDeadline(plan)) - now;
  if (remainingMs < 1)
    throw new Error("Tart Runtime Agent action deadline has expired");
  const facts = await tartRuntimeFactsForNode(
    {
      profile,
      secrets: binding.secrets,
      installationId: binding.installationId,
      runtimeIdentityId: binding.runtimeIdentityId,
    },
    Math.min(TART_FACTS_TIMEOUT_MS, remainingMs),
    transport,
  );
  const template = assertFactsMatchPlan(facts, binding, plan, now);

  return {
    runtimeIdentityId: binding.runtimeIdentityId,
    connectionRevisionId: binding.connectionRevisionId,
    artifactDigest: plan.artifact.digest,
    template,
    localRuntime:
      !transport &&
      new URL(profile.runtimeAgent.baseUrl).hostname === "127.0.0.1",
    runtime: createTartRuntimeClient(
      {
        profile,
        secrets: binding.secrets,
        installationId: binding.installationId,
        runtimeIdentityId: binding.runtimeIdentityId,
        controllerEpoch: binding.controllerEpoch,
        expectedNativeRuntimeNamespaceId: binding.nativeRuntimeNamespaceId,
        deadlineMs: plan.deadlineMs ?? (() => provisionCommandDeadline(plan)),
        ...(checkout && { checkout }),
        ...(revalidateAccess && { revalidateAccess }),
      },
      transport,
    ),
  };
}

export function createTartCheckoutPort(
  options: Readonly<{
    bindings: TartRuntimeBindings;
    storage?: TartCheckoutBindings;
    secrets: SecretReader;
    controllerEpoch: number;
    devices?: Pick<DeviceVmRuntime, "forRevision">;
    now: () => number;
  }>,
): TartCheckoutPort {
  const { bindings, storage, secrets, controllerEpoch, devices, now } = options;
  return {
    ...createTartCheckoutBootstrap({
      ...(storage?.nativeAuthority && { authority: storage.nativeAuthority }),
      secrets,
      controllerEpoch,
      ...(devices && { devices }),
      now,
    }),
    async captureStoppedCheckout(capture) {
      if (!storage)
        throw new Error("Tart checkout Storage binding is unavailable");
      const { plan, checkpointRegistration, receive } =
        await storage.capture(capture);
      assertCheckoutFence(plan, capture.fence, true);
      const authorization = plan.cleanupAuthorization;
      if (!authorization)
        throw new Error(
          "Tart checkout capture requires the claimed return operation",
        );
      const { client, boundIdentity } = await resolveTartCleanupClient(
        bindings,
        secrets,
        plan,
        authorization,
        controllerEpoch,
        now(),
        undefined,
        devices,
        now,
      );
      const result = await client.captureCheckout(
        boundIdentity,
        capture,
        checkpointRegistration,
      );
      authorization.liveClaim?.signal.throwIfAborted();
      if (
        !(await bindings.vmCleanup(
          plan.identity,
          authorization,
          controllerEpoch,
          now(),
        ))
      )
        throw new Error(
          "Tart checkout receipt lost its active return authorization",
        );
      await receive(result);
      return result.proof;
    },
    async restoreNative(...args) {
      if (!storage)
        throw new Error("Tart checkout Storage binding is unavailable");
      const [checkpoint, previous, next, disks, frozenNetwork, resources] =
        args;
      const { plan, bootstrap } = await storage.restore(...args);
      assertCheckoutFence(plan, next);
      if (
        plan.executionPhase === "cleanup" ||
        plan.executionPhase === "observe" ||
        !isDeepStrictEqual(plan.resources, resources) ||
        !isDeepStrictEqual(plan.identity, bootstrap.identity)
      )
        throw new Error("Tart execution restore provision binding changed");
      const network = tartNetworkPlanFor(plan);
      const managed =
        plan.guestProject?.networkId ??
        (network.mode === "isolated_vm"
          ? network.tartProject?.networkId
          : undefined);
      if (
        ((frozenNetwork.isolation === "isolated" ||
          frozenNetwork.enforcePolicy) &&
          network.mode === "trusted_nat") ||
        managed !== frozenNetwork.managedNetwork?.networkId
      )
        throw new Error("Tart execution restore network binding changed");
      const checkout = await checkoutForPlan(plan, storage.open?.bind(storage));
      if (
        !checkout ||
        checkout.systemVersionId !== disks.systemVersionId ||
        checkout.workspaces.length !== disks.workspaces.length ||
        checkout.workspaces.some(
          ({ slotId, versionId }) =>
            !disks.workspaces.some(
              (disk) => disk.slotId === slotId && disk.versionId === versionId,
            ),
        )
      )
        throw new Error("Tart execution restore disk binding changed");
      const resolved = await resolveTartExecutionRuntime(
        bindings,
        secrets,
        plan,
        controllerEpoch,
        now(),
        devices,
        async () => checkout,
      );
      return resolved.runtime.restoreCheckout({
        request: {
          identity: plan.identity,
          template: resolved.template,
          resources: {
            cpus: resources.request.cpuMillis / 1000,
            memoryMiB: resources.request.memoryMiB,
          },
          network,
          bootstrap,
          ...(plan.engineStorage && {
            engineStorage: {
              ...plan.engineStorage,
              requiredMiB: resources.request.scratchMiB,
            },
          }),
        },
        checkout: { ...checkout, execution: { mode: "require", checkpoint } },
        checkpoint,
        previous,
        next,
      });
    },
  };
}

async function checkoutForPlan(
  plan: ProvisionPlan,
  read?: TartCheckoutBindings["open"],
): Promise<TartRuntimeCheckout | undefined> {
  const raw = read
    ? await read(plan)
    : "checkout" in plan.resolved
      ? plan.resolved.checkout
      : undefined;
  if (raw === undefined) {
    if ("checkout" in plan.resolved && plan.resolved.checkout !== undefined)
      throw new Error("Tart checkout sources were not resolved");
    return undefined;
  }
  return tartRuntimeCheckoutSchema.parse(raw);
}

function assertCheckoutFence(
  plan: ProvisionPlan,
  fence: CheckoutOperationFence,
  allowFrozenSave = false,
): void {
  const identity = plan.identity;
  const cleanupReplay =
    allowFrozenSave &&
    plan.executionPhase === "cleanup" &&
    plan.cleanupAuthorization !== undefined &&
    fence.controlVersion < identity.controlVersion;
  if (
    identity.allocationId !== fence.allocationId ||
    identity.generation !== fence.generation ||
    (!cleanupReplay && identity.controlVersion !== fence.controlVersion) ||
    identity.purpose !== "tenant"
  )
    throw new Error(
      "Tart checkout operation does not match its native allocation",
    );
}

export function assertFactsMatchPlan(
  facts: TartRuntimeFacts,
  binding: TartRuntimeBinding,
  plan: ProvisionPlan,
  now = Date.now(),
): ResolvedTartRuntime["template"] {
  return requireProvisioningTartTemplate(
    facts,
    {
      nativeRuntimeNamespaceId: binding.nativeRuntimeNamespaceId,
      artifactRef: plan.artifact.ref,
      digest: plan.artifact.digest,
      architecture: plan.artifact.architecture,
      guestOs: plan.artifact.guestOS,
    },
    now,
  );
}
