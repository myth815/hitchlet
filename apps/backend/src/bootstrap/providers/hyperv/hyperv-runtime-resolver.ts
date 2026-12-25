import { provisionCommandDeadline } from "@hitchlet/execution-contract";
import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import {
  HyperVNodeRuntimeConfigSchema,
  HYPERV_UBUNTU_PLATFORM_BOOTSTRAP,
} from "@hitchlet/contracts/admin";
import type { HyperVRuntimeFacts } from "@hitchlet/contracts/internal";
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

/** Resolve the current authenticated transport from the exact frozen operation and its HyperV Node. */
export async function resolveHyperVExecutionRuntime(
  bindings: HyperVRuntimeBindings,
  secrets: SecretReader,
  plan: ProvisionPlan,
  controllerEpoch: number,
  now = Date.now(),
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): Promise<ResolvedHyperVRuntime> {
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
  return resolveHyperVRuntimeFromAgent(
    plan,
    {
      profile,
      secrets,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
      connectionRevisionId: row.connectionRevisionId,
      nativeRuntimeNamespaceId: row.nativeRuntimeNamespaceId,
      controllerEpoch,
    },
    now,
    await devices?.forRevision(row.connectionRevisionId, "hyperv"),
  );
}

/** Resolve only read/stop/delete methods from an active, exact cleanup operation. */
export async function resolveHyperVCleanupRuntime(
  bindings: HyperVRuntimeBindings,
  secrets: SecretReader,
  plan: ProvisionPlan,
  authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
  controllerEpoch: number,
  now = Date.now(),
  transport?: RuntimeAgentJsonTransport,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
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
  return {
    runtimeIdentityId: row.runtimeIdentityId,
    connectionRevisionId: row.connectionRevisionId,
    artifactDigest: plan.artifact.digest,
    runtime: {
      inspect: (identity) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.inspect(boundIdentity);
      },
      stop: (identity) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.stop(boundIdentity);
      },
      destroy: (identity) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.destroy(boundIdentity);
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
export async function resolveHyperVRuntimeFromAgent(
  plan: ProvisionPlan,
  binding: HyperVRuntimeBinding,
  now = Date.now(),
  transport?: RuntimeAgentJsonTransport,
): Promise<ResolvedHyperVRuntime> {
  const profile = HyperVNodeRuntimeConfigSchema.parse(binding.profile);
  if (
    binding.installationId !== plan.identity.installationId ||
    binding.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
    binding.connectionRevisionId !== plan.identity.connectionRevisionId
  )
    throw new Error("HyperV Runtime Agent does not match the frozen plan");

  const remainingMs = (await provisionCommandDeadline(plan)) - now;
  if (remainingMs < 1)
    throw new Error("HyperV Runtime Agent action deadline has expired");
  const facts = await hyperVRuntimeFactsForNode(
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

  return {
    runtimeIdentityId: binding.runtimeIdentityId,
    connectionRevisionId: binding.connectionRevisionId,
    artifactDigest: plan.artifact.digest,
    template: facts.templates.find((proof) => proof.name === plan.artifact.ref)!
      .template,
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
    runtime: await createHyperVRuntimeClient(
      {
        profile,
        secrets: binding.secrets,
        installationId: binding.installationId,
        runtimeIdentityId: binding.runtimeIdentityId,
        controllerEpoch: binding.controllerEpoch,
        deadlineMs: plan.deadlineMs ?? (() => provisionCommandDeadline(plan)),
      },
      transport,
    ),
  };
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
