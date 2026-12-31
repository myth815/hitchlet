import { isDeepStrictEqual } from "node:util";
import { fits, fitsObservedHostBudget } from "@hitchlet/capacity";
import type { ResourceAmounts } from "@hitchlet/contracts";
import {
  DraftArtifactSchema,
  EngineStorageRevisionSchema,
  TartNodeRuntimeConfigSchema,
} from "@hitchlet/contracts/admin";
import {
  hasFixedSshEndpoint,
  tartCheckoutProbeWorkspaceMiB,
  tartResourceSpecSchema,
  tartRuntimeFactsSchema,
  type TartRuntimeFacts,
} from "@hitchlet/contracts/internal";
import { requireProvisioningTartTemplate } from "@hitchlet/provider-tart";
import {
  tartNetworkPlanFromBinding,
  type TartCheckoutPort,
} from "@hitchlet/provider-tart/provider";
import {
  decodeProvisionNetwork,
  freezeNetworkGrant,
} from "@hitchlet/resources/network";
import type { SecretReader } from "@hitchlet/runtime-client";
import type { CheckoutNativeAuthority } from "../../../workflows/manage-storage/checkout-native-authority.js";
import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";
import {
  createTartRuntimeClient,
  runtimeAgentTransport,
  tartRuntimeFactsForNode,
} from "../runtime/runtime-credentials.js";

const TART_CHECKOUT_FACTS_TIMEOUT_MS = 30_000;

type TartBootstrapPort = Pick<
  TartCheckoutPort,
  "resolveVerificationRuntime" | "resolveReclaimRuntime"
>;

export type TartCheckoutBootstrapBindings = Pick<
  CheckoutNativeAuthority,
  "qualification" | "reclaimScope"
>;
type QualificationScope = NonNullable<
  Awaited<ReturnType<TartCheckoutBootstrapBindings["qualification"]>>
>;
type CheckoutRoute = Pick<
  QualificationScope,
  | "installationId"
  | "controllerEpoch"
  | "runtimeIdentityId"
  | "nativeRuntimeNamespaceId"
  | "backendKind"
  | "activeConnectionRevisionId"
  | "runtimeProfile"
  | "deadlineMs"
>;

export function createTartCheckoutBootstrap(
  options: Readonly<{
    authority?: TartCheckoutBootstrapBindings;
    secrets: SecretReader;
    controllerEpoch: number;
    devices?: Pick<DeviceVmRuntime, "forRevision">;
    now: () => number;
  }>,
): TartBootstrapPort {
  const { authority, controllerEpoch, devices, now, secrets } = options;
  if (!authority) return {};

  async function connect(
    scope: CheckoutRoute,
    cleanup: boolean,
    revalidateAccess: () => Promise<void>,
    storagePath?: string,
  ) {
    const remainingMs = scope.deadlineMs - now();
    if (
      scope.backendKind !== "tart" ||
      scope.controllerEpoch !== controllerEpoch ||
      !Number.isSafeInteger(scope.deadlineMs) ||
      remainingMs < 1
    )
      return;
    const profile = TartNodeRuntimeConfigSchema.parse(scope.runtimeProfile);
    const transport =
      (await devices?.forRevision(
        scope.activeConnectionRevisionId,
        "tart",
        cleanup,
        revalidateAccess,
      )) ??
      runtimeAgentTransport(profile, secrets, undefined, revalidateAccess);
    const facts = await tartRuntimeFactsForNode(
      {
        profile,
        secrets,
        installationId: scope.installationId,
        runtimeIdentityId: scope.runtimeIdentityId,
        ...(storagePath === undefined ? {} : { storagePath }),
      },
      Math.min(remainingMs, TART_CHECKOUT_FACTS_TIMEOUT_MS),
      transport,
    );
    if (
      facts.nativeRuntimeNamespaceId !== scope.nativeRuntimeNamespaceId ||
      facts.hostOS !== "macos" ||
      facts.hostArch !== "arm64"
    )
      return;
    await revalidateAccess();
    return {
      facts,
      runtime: createTartRuntimeClient(
        {
          profile,
          secrets,
          installationId: scope.installationId,
          runtimeIdentityId: scope.runtimeIdentityId,
          expectedNativeRuntimeNamespaceId: scope.nativeRuntimeNamespaceId,
          controllerEpoch,
          deadlineMs: scope.deadlineMs,
          revalidateAccess,
          now,
        },
        transport,
      ),
    };
  }

  return {
    async resolveVerificationRuntime(target, challenge) {
      if (
        target.backendKind !== "tart" ||
        target.controllerEpoch !== controllerEpoch ||
        target.engineStorageJson === null
      )
        return;
      const scope = await authority.qualification(target, challenge);
      const storage = scope?.storage;
      if (
        !scope ||
        !storage?.backingId ||
        storage.kind !== "local" ||
        !isDeepStrictEqual(
          storage,
          EngineStorageRevisionSchema.parse(
            JSON.parse(target.engineStorageJson),
          ),
        ) ||
        scope.nodeId !== target.nodeId ||
        scope.installationId !== target.installationId ||
        scope.runtimeIdentityId !== target.runtimeIdentityId ||
        scope.activeConnectionRevisionId !== target.connectionRevisionId ||
        scope.nativeRuntimeNamespaceId !== target.nativeRuntimeId
      )
        return;
      const registeredHost = tartRuntimeFactsSchema.parse(scope.facts);
      const nat = selectNat(scope, challenge.verificationId);
      if (
        !nat ||
        registeredHost.nativeRuntimeNamespaceId !==
          scope.nativeRuntimeNamespaceId
      )
        return;
      let selection: ReturnType<typeof selectArtifact>;
      let required: ResourceAmounts | undefined;
      const revalidateAccess = async () => {
        const current = await authority.qualification(target, challenge);
        if (
          !sameCurrentRoute(scope, current, now()) ||
          !current ||
          current.nodeId !== scope.nodeId ||
          !isDeepStrictEqual(current.storage, storage) ||
          !current.networks.some((entry) =>
            isDeepStrictEqual(entry, nat.row),
          ) ||
          (selection &&
            !current.artifacts.some((row) =>
              isDeepStrictEqual(row, selection?.row),
            )) ||
          (required && !fits(current.capacity, required))
        )
          throw new Error("Tart checkout probe authority changed");
      };
      const connection = await connect(
        scope,
        false,
        revalidateAccess,
        storage.path,
      );
      const backing = connection?.facts.storageLocation;
      if (
        !connection ||
        connection.facts.tartVersion !== registeredHost.tartVersion ||
        backing?.path !== storage.path ||
        backing.kind !== storage.kind ||
        backing.backingId !== storage.backingId
      )
        return;
      selection = selectArtifact(scope, connection.facts, now());
      if (!selection) return;

      const { row, template, resources, minimum, access } = selection;
      const twoSlots = {
        ...minimum,
        scratchMiB: Math.max(
          minimum.scratchMiB,
          2 * tartCheckoutProbeWorkspaceMiB,
        ),
      };
      const fitsTwo = fits(scope.capacity, twoSlots);
      required = fitsTwo ? twoSlots : minimum;
      const network = tartNetworkPlanFromBinding(nat.binding, access);
      return {
        runtime: connection.runtime,
        probes: ([0, ...(fitsTwo ? ([2] as const) : [])] as const).map(
          (workspaceSlotCount) => ({
            artifactDigest: row.content_digest,
            workspaceSlotCount,
            request: {
              template,
              resources,
              engineStorage: {
                ...storage,
                requiredMiB:
                  workspaceSlotCount === 0
                    ? minimum.scratchMiB
                    : twoSlots.scratchMiB,
              },
              network,
            },
          }),
        ),
      };
    },

    async resolveReclaimRuntime(grant) {
      const { origin } = grant;
      if (
        origin.backendKind !== "tart" ||
        grant.target.kind !== "version" ||
        !grant.locationRef.startsWith(
          "tart-local:" + origin.nativeRuntimeNamespaceId + ":",
        )
      )
        return;
      const scope = await authority.reclaimScope(grant);
      if (
        !scope ||
        scope.installationId !== origin.identity.installationId ||
        scope.runtimeIdentityId !== origin.identity.runtimeIdentityId ||
        scope.nativeRuntimeNamespaceId !== origin.nativeRuntimeNamespaceId
      )
        return;
      return (
        await connect(scope, true, async () => {
          const current = await authority.reclaimScope(grant);
          if (!sameCurrentRoute(scope, current, now()))
            throw new Error("Tart Storage reclaim authority changed");
        })
      )?.runtime;
    },
  };
}

function sameCurrentRoute(
  original: CheckoutRoute,
  current: CheckoutRoute | undefined,
  now: number,
): boolean {
  if (!current || current.deadlineMs <= now) return false;
  return isDeepStrictEqual(routeIdentity(original), routeIdentity(current));
}

function routeIdentity(scope: CheckoutRoute) {
  return {
    installationId: scope.installationId,
    controllerEpoch: scope.controllerEpoch,
    runtimeIdentityId: scope.runtimeIdentityId,
    nativeRuntimeNamespaceId: scope.nativeRuntimeNamespaceId,
    backendKind: scope.backendKind,
    activeConnectionRevisionId: scope.activeConnectionRevisionId,
    runtimeProfile: scope.runtimeProfile,
  };
}

function selectNat(scope: QualificationScope, verificationId: string) {
  const profile = TartNodeRuntimeConfigSchema.parse(scope.runtimeProfile);
  for (const row of [...scope.networks].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    try {
      const grant = freezeNetworkGrant({
        kind: "vm",
        networkRevisionId: row.id,
        policy: JSON.parse(row.policy_json),
        denyRevisionId: profile.managementDenyRevisionId,
        denyRules: profile.managementDenyRules,
        nextGrantId: () => verificationId,
      });
      if (grant.mode === "trusted_nat")
        return { row, binding: decodeProvisionNetwork(grant) };
    } catch {
      // The selected challenge can use another registered network revision.
    }
  }
}

function selectArtifact(
  scope: QualificationScope,
  facts: TartRuntimeFacts,
  now: number,
) {
  for (const row of [...scope.artifacts].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    try {
      const descriptor = DraftArtifactSchema.parse({
        backendKind: "tart",
        kind: "vm",
        artifactRef: row.artifact_ref,
        digest: row.content_digest,
        guestOs: row.guest_os,
        architecture: row.architecture,
        minimumResources: {
          cpuMillis: Number(row.minimum_cpu_millis),
          memoryMiB: Number(row.minimum_memory_mib),
          scratchMiB: Number(row.minimum_scratch_mib),
        },
        access: JSON.parse(row.access_recipe_json),
        requirements: JSON.parse(row.requirements_json),
      });
      const { access, requirements } = descriptor;
      if (
        !hasFixedSshEndpoint(access.accessProtocols, access.ports) ||
        access.account !== "admin" ||
        access.discovery !== "guest_ipv4" ||
        access.readiness !== "authenticated_ssh" ||
        requirements.bootstrap.mechanism !== "tart-guest-bootstrap-v1" ||
        requirements.bootstrap.contractVersion !== "1"
      )
        continue;
      const cpuMillis =
        Math.ceil(descriptor.minimumResources.cpuMillis / 1000) * 1000;
      const memoryMiB = Math.max(descriptor.minimumResources.memoryMiB, 512);
      const minimum = { ...descriptor.minimumResources, cpuMillis, memoryMiB };
      if (
        !fits(scope.capacity, minimum) ||
        !fitsObservedHostBudget(minimum, {
          cpuCount: facts.hostCpuCount,
          memoryBytes: facts.hostMemoryBytes,
        })
      )
        continue;
      const resources = tartResourceSpecSchema.parse({
        cpus: cpuMillis / 1000,
        memoryMiB,
      });
      const template = requireProvisioningTartTemplate(
        facts,
        {
          nativeRuntimeNamespaceId: scope.nativeRuntimeNamespaceId,
          artifactRef: descriptor.artifactRef,
          digest: descriptor.digest,
          architecture: descriptor.architecture,
          guestOs: descriptor.guestOs,
        },
        now,
      );
      return { row, access, minimum, resources, template };
    } catch {
      // An unusable artifact cannot stand in for a sealed and eligible template.
    }
  }
}
