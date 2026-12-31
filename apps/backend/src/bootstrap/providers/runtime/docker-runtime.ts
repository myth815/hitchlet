import { dockerCheckoutMaintenance } from "./docker-checkout-maintenance.js";
import type { z } from "zod";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { SecretStore } from "@hitchlet/identity/secrets";
import {
  DockerEngineProvider,
  type DockerAccessMaterialStore,
  type DockerPolicyRuntime,
  type MissingDockerParent,
} from "@hitchlet/provider-docker/provider";
import type {
  DockerAllocationBinding,
  DockerAllocationBindings,
  SecretReader,
  RuntimeNetworkStream,
} from "@hitchlet/runtime-client";
import {
  bindDockerCheckoutRuntime,
  type DockerCheckoutComposition,
} from "./docker-checkout-runtime.js";
import type { DockerSshConnections } from "./docker-connections.js";
import { runtimeAgentTransport, runtimeClient } from "./runtime-credentials.js";
import { performProvisionToolPackAction } from "./runtime-tool-packs.js";

type DockerBinding = DockerAllocationBinding;
type DockerProfile = z.infer<typeof NodeRuntimeConfigSchema>;
type StorageLimits = { lowWaterMiB: number; reserveMiB: number };
type DockerRuntimeSecrets = Pick<SecretStore, "get" | "remove">;

export function createDockerExecution(
  bindings: DockerAllocationBindings,
  accessMaterials: DockerAccessMaterialStore,
  secrets: DockerRuntimeSecrets,
  controllerEpoch: number,
  ssh: DockerSshConnections,
  limits: StorageLimits,
  checkout?: DockerCheckoutComposition,
) {
  const provider: DockerEngineProvider = new DockerEngineProvider(
    (plan) =>
      resolveDockerRuntime(
        bindings,
        secrets,
        plan,
        controllerEpoch,
        ssh,
        limits,
        checkout,
        provider,
      ),
    accessMaterials,
    undefined,
    undefined,
    (plan) =>
      resolveMissingDockerGuest(bindings, secrets, plan, controllerEpoch, ssh),
    undefined,
    checkout && {
      async captureStoppedCheckout(capture) {
        const plan = await checkout.resolveCapturePlan(capture.fence);
        const runtime = await resolveDockerRuntime(
          bindings,
          secrets,
          plan,
          controllerEpoch,
          ssh,
          limits,
          checkout,
          provider,
        );
        if (!runtime.checkoutRuntime)
          throw Error("Docker capture native binding is unavailable");
        const proof =
          await runtime.checkoutRuntime.captureStoppedCheckout(capture);
        await runtime.recordCapture!(proof);
        return proof;
      },
      async prepareCold() {
        throw Error("Docker checkout requires the exact allocation runtime");
      },
      async inspectWorkspace() {
        throw Error("Docker checkout requires the exact allocation runtime");
      },
    },
  );
  return checkout
    ? Object.assign(provider, dockerCheckoutMaintenance(checkout, secrets, ssh))
    : provider;
}

export async function resolveDockerRuntime(
  bindings: DockerAllocationBindings,
  secrets: DockerRuntimeSecrets,
  plan: ProvisionPlan,
  controllerEpoch: number,
  ssh: DockerSshConnections,
  storageLimits: StorageLimits,
  checkout?: DockerCheckoutComposition,
  provider?: Pick<DockerEngineProvider, "revokeStop">,
) {
  // Resource identity and network/storage meaning stay frozen. Transport keys
  // follow the current verified SSH revision, including a recovered binding
  // for an authorized cleanup on the same native Engine.
  const cleanup =
    plan.executionPhase === "cleanup" ? plan.cleanupAuthorization : undefined;
  const row = await bindings.dockerAllocation(plan.identity, cleanup);
  if (!row)
    throw new Error(
      "The operation's frozen Docker connection revision or exact Node is unavailable",
    );
  const runtimeProfile = readDockerProfile(plan, row);
  if (plan.executionPhase !== "cleanup")
    for (const mount of plan.resolved.mounts)
      if (mount.secretVersionRef) await secrets.get(mount.secretVersionRef);
  const recoveredGuest = row.recoveredGuest
    ? await ssh.forRecoveredGuest(
        row.revisionId,
        controllerEpoch,
        plan.deadlineMs ?? Date.now() + 30_000,
      )
    : undefined;
  const agent = new URL(runtimeProfile.runtimeAgent.baseUrl);
  const native = recoveredGuest
    ? { transport: recoveredGuest.transport }
    : await ssh.forRuntimeRevision(
        row.revisionId,
        Boolean(cleanup),
        undefined,
        runtimeProfile.runtimeAgent,
      );
  const agentHost = agent.hostname;
  // Move the dial destination only for the agent configured on the guest.
  const dialHost =
    recoveredGuest &&
    (agentHost === recoveredGuest.previousGuestHost ||
      agentHost === new URL(row.endpointRef).hostname) &&
    agentHost !== recoveredGuest.guestHost
      ? recoveredGuest.guestHost
      : undefined;
  const policy = dockerPolicyRuntime(
    plan,
    row,
    runtimeProfile,
    secrets,
    controllerEpoch,
    dialHost,
    "networkStream" in native && typeof native.networkStream === "function"
      ? (native.networkStream as RuntimeNetworkStream)
      : undefined,
  );
  await bindings.recordTransportRevision(
    cleanup?.cleanupOperationId ?? plan.identity.operationId,
    row.revisionId,
  );
  const checkoutBinding =
    plan.resolved.checkout && checkout && provider
      ? await bindDockerCheckoutRuntime(
          checkout,
          plan,
          row,
          {
            transport: native.transport,
            runtimeNetwork: policy.runtimeNetwork,
          },
          provider,
        )
      : undefined;
  return {
    ...native,
    ...policy,
    ...checkoutBinding,
    providerEvidence: row.providerEvidence,
    ingressSourceCidrs: plan.resolved.network.allowedIngressSourceCidrs,
    accessHost: runtimeProfile.accessHost,
    storageLowWaterMiB: storageLimits.lowWaterMiB,
    storageReserveMiB: storageLimits.reserveMiB,
    engineWorkspace: policy.runtimeNetwork.engineWorkspace.bind(
      policy.runtimeNetwork,
    ),
    storageFacts: (
      request: import("@hitchlet/contracts/internal").RuntimeStorageRequest,
      signal?: AbortSignal,
    ) =>
      ssh
        .deviceStorage(row.revisionId, controllerEpoch, request)
        .then(
          (facts) =>
            facts ?? policy.runtimeNetwork.storageFacts(request, signal),
        ),
  };
}

function readDockerProfile(
  plan: ProvisionPlan,
  row: DockerBinding,
): DockerProfile {
  return NodeRuntimeConfigSchema.parse({
    ...NodeRuntimeConfigSchema.parse(plan.runtimeConfig?.runtimeProfile),
    runtimeAgent: NodeRuntimeConfigSchema.parse(row.runtimeProfile)
      .runtimeAgent,
  });
}

function dockerPolicyRuntime(
  plan: ProvisionPlan,
  row: DockerBinding,
  profile: DockerProfile,
  secrets: SecretReader,
  controllerEpoch: number,
  dialHost?: string,
  networkStream?: RuntimeNetworkStream,
) {
  if (!row.protection)
    throw new Error("Current platform management protection is unavailable");
  const effectiveProtection = NodeRuntimeConfigSchema.parse({
    ...profile,
    managementDenyRevisionId: row.protection.revisionId,
    managementDenyRules: row.protection.rules,
  });
  return {
    engineId: row.nativeEngineId,
    agentId: profile.runtimeAgent.id,
    networkCidrBase: profile.networkCidrBase,
    controllerEpoch,
    effectiveDenyRevisionId: effectiveProtection.managementDenyRevisionId,
    userlandProxy: profile.userlandProxy,
    managementDenyRules: [
      ...profile.managementDenyRules,
      ...effectiveProtection.managementDenyRules,
    ],
    runtimeNetwork: runtimeClient(profile, secrets, dialHost, networkStream),
    toolPackAction: (
      action: import("@hitchlet/contracts/internal").RuntimeToolPackAction,
    ) =>
      performProvisionToolPackAction(
        runtimeAgentTransport(profile, secrets, undefined, undefined, dialHost),
        action,
        plan,
      ),
  } satisfies DockerPolicyRuntime;
}

async function resolveMissingDockerGuest(
  bindings: DockerAllocationBindings,
  secrets: DockerRuntimeSecrets,
  plan: ProvisionPlan,
  epoch: number,
  ssh: DockerSshConnections,
): Promise<MissingDockerParent | undefined> {
  if (plan.executionPhase !== "cleanup" || !plan.cleanupAuthorization) return;
  const row = await bindings.dockerAllocation(
    plan.identity,
    plan.cleanupAuthorization,
  );
  if (!row?.recoveredGuest) return;
  const guest = await ssh.missingGuest(
    row.revisionId,
    epoch,
    plan.deadlineMs ?? Date.now() + 30_000,
    true,
  );
  if (!guest) return;

  return {
    parentVm: { identity: guest.identity, nativeVmId: guest.vmId },
    externalRuntime: () =>
      dockerPolicyRuntime(
        plan,
        row,
        readDockerProfile(plan, row),
        secrets,
        epoch,
      ),
    async confirmStorageAndAuthorization() {
      const records = await bindings.retiredGuestDependencies(plan.identity);
      if (!records)
        throw new Error(
          "The original guest's lease or renewal is still active",
        );
      const mounts = plan.resolved.mounts;
      const matchesGrant = (
        grant: (typeof records.storageGrants)[number],
        mount: (typeof mounts)[number],
      ) =>
        mount.grantId === grant.id &&
        mount.revisionId === grant.revisionId &&
        mount.authorizedSubpath === grant.authorizedSubpath &&
        mount.target === grant.target &&
        mount.mode === grant.mode;
      if (
        records.storageGrants.some(
          (grant) => !mounts.some((mount) => matchesGrant(grant, mount)),
        ) ||
        (plan.identity.purpose === "tenant" &&
          mounts.some(
            (mount) =>
              !records.storageGrants.some((grant) =>
                matchesGrant(grant, mount),
              ),
          ))
      )
        throw new Error(
          "Independent storage grant does not match the frozen allocation",
        );
      for (const ref of records.references) {
        if (
          ref.kind !== "volume" ||
          !ref.persistent ||
          !mounts.some(
            (mount) =>
              ref.id === "storage:" + mount.grantId &&
              ref.source === mount.resolvedSourceRef &&
              ref.target === mount.target &&
              ref.mode === mount.mode,
          )
        )
          throw new Error(
            "Independent storage reference has no verified cleanup scope",
          );
      }

      if (records.accessSecretRef) {
        const ref = records.accessSecretRef;
        await secrets.remove(ref);
        const stillExists = await secrets.get(ref).then(
          () => true,
          (error: unknown) => {
            if (
              error instanceof Error &&
              "code" in error &&
              error.code === "ENOENT"
            )
              return false;
            throw error;
          },
        );
        if (stillExists)
          throw new Error("The original guest access key is still present");
      }
      const confirmed = await ssh.missingGuest(
        row.revisionId,
        epoch,
        plan.deadlineMs ?? Date.now() + 30_000,
      );
      if (confirmed?.vmId !== guest.vmId)
        throw new Error(
          "The native parent VM's absence changed during guest cleanup",
        );
      return mounts.map((mount) => mount.grantId);
    },
  };
}
