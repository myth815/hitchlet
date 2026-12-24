import { provisionCommandDeadline } from "@hitchlet/execution-contract";
import { SQLiteRuntimeBindings } from "@hitchlet/sqlite/execution";
import { TartNodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import type { TartRuntimeFacts } from "@hitchlet/contracts/internal";
import type { TartAllocationIdentity } from "@hitchlet/contracts/internal";
import { requireProvisioningTartTemplate } from "@hitchlet/provider-tart";
import {
  tartRuntimeFactsForNode,
  createTartRuntimeClient,
} from "../runtime/runtime-credentials.js";
import type {
  ResolvedTartCleanupRuntime,
  ResolvedTartRuntime,
} from "@hitchlet/provider-tart/provider";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { TartExecutionProviderOptions } from "@hitchlet/provider-tart/provider";
import { probeTartSsh } from "@hitchlet/provider-tart/ssh-readiness";
import type { LocalSecretStore } from "../../local-secret-store.js";
import type { Storage } from "@hitchlet/sqlite";
import type { RuntimeAgentJsonTransport } from "@hitchlet/runtime-client";
import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";

const TART_FACTS_TIMEOUT_MS = 30_000;

export function createTartReadinessPorts(): Pick<
  TartExecutionProviderOptions,
  "ssh"
> {
  return { ssh: { verify: probeTartSsh } };
}

export type TartRuntimeBinding = Readonly<{
  profile: unknown;
  secrets: { get(ref: string): Promise<string> };
  installationId: string;
  runtimeIdentityId: string;
  connectionRevisionId: string;
  nativeRuntimeNamespaceId: string;
  controllerEpoch: number;
}>;

/** Resolve the current authenticated transport from the exact frozen operation and its Tart Node. */
export async function resolveTartExecutionRuntime(
  storage: Storage,
  secrets: LocalSecretStore,
  plan: ProvisionPlan,
  controllerEpoch: number,
  now = Date.now(),
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): Promise<ResolvedTartRuntime> {
  const row = await new SQLiteRuntimeBindings(storage).vmProvision(
    "tart",
    plan.identity,
  );
  if (!row)
    throw new Error(
      "Frozen Tart operation, revision, or exact Node is unavailable",
    );

  const nodeConfig = row.config;
  if (nodeConfig.executionMode !== "tart")
    throw new Error("Exact Tart Node is not configured for Tart execution");
  return resolveTartRuntimeFromAgent(
    plan,
    {
      profile: TartNodeRuntimeConfigSchema.parse(nodeConfig.runtimeProfile),
      secrets,
      installationId: row.installationId,
      runtimeIdentityId: row.runtimeIdentityId,
      connectionRevisionId: row.connectionRevisionId,
      nativeRuntimeNamespaceId: row.nativeRuntimeNamespaceId,
      controllerEpoch,
    },
    now,
    await devices?.forRevision(row.connectionRevisionId, "tart"),
  );
}

/** Resolve only read/stop/delete methods from an active, exact cleanup operation. */
export async function resolveTartCleanupRuntime(
  storage: Storage,
  secrets: LocalSecretStore,
  plan: ProvisionPlan,
  authorization: NonNullable<ProvisionPlan["cleanupAuthorization"]>,
  controllerEpoch: number,
  now = Date.now(),
  transport?: RuntimeAgentJsonTransport,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): Promise<ResolvedTartCleanupRuntime> {
  if (
    plan.executionPhase !== "cleanup" ||
    authorization.createOperationId !== plan.identity.operationId ||
    !authorization.ownerToken
  )
    throw new Error("Tart cleanup authorization is invalid");
  const row = await new SQLiteRuntimeBindings(storage).vmCleanup(
    "tart",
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
  const nodeConfig = row.config;
  if (nodeConfig.executionMode !== "tart")
    throw new Error("Exact Tart Node is not configured for Tart cleanup");
  const profile = TartNodeRuntimeConfigSchema.parse(nodeConfig.runtimeProfile);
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
      deadlineMs: plan.deadlineMs ?? (() => provisionCommandDeadline(plan)),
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
  return {
    runtimeIdentityId: row.runtimeIdentityId,
    connectionRevisionId: row.connectionRevisionId,
    artifactDigest: plan.artifact.digest,
    runtime: {
      inspect: (identity) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.inspect(boundIdentity);
      },
      revokeNetwork: (identity, network) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.revokeNetwork(boundIdentity, network);
      },
      destroy: (identity) => {
        assertCleanupIdentity(identity, boundIdentity);
        return client.destroy(boundIdentity);
      },
    },
  };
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
): Promise<ResolvedTartRuntime> {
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
    runtime: createTartRuntimeClient(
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
