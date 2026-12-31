import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ResourceAmounts } from "@hitchlet/contracts";
import {
  EngineStorageBackingSchema,
  HyperVNodeRuntimeConfigSchema,
  MachineResourcesSchema,
  type EngineStorageBacking,
  type EngineStorageRevision,
} from "@hitchlet/contracts/admin";
import {
  boundEngineStorageSchema,
  canonicalJson,
  hasFixedSshEndpoint,
  hyperVCheckoutCaptureResultSchema,
  hyperVCheckoutReplicaReleaseSchema,
  hyperVRequestSchema,
  hyperVReturnFenceMatches,
  hyperVStoragePathSchema,
  vmAllocationIdentitySchema,
  type CheckoutOperationFence,
  type HyperVRuntimeFacts,
  type VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import type {
  HyperVCheckoutQualificationPort,
  HyperVCheckoutReclaimPort,
} from "@hitchlet/provider-hyperv/provider";
import type { SecretReader } from "@hitchlet/runtime-client";
import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";
import {
  createHyperVRuntimeClient,
  hyperVRuntimeFactsForNode,
} from "../runtime/runtime-credentials.js";

type QualificationScope = NonNullable<
  Awaited<ReturnType<HyperVCheckoutQualificationPort["resolve"]>>
>;
type CheckoutRuntimeAuthority = Readonly<
  Pick<
    QualificationScope,
    | "installationId"
    | "runtimeIdentityId"
    | "connectionRevisionId"
    | "nativeRuntimeNamespaceId"
    | "controllerEpoch"
    | "deadlineMs"
  > & { runtimeProfile: unknown; hyperVVersion?: string }
>;

/** Rows from the common current authorization for this verified node. */
export type HyperVCheckoutQualificationAuthority = Readonly<{
  installationId: string;
  controllerEpoch: number;
  nodeId: string;
  runtimeIdentityId: string;
  nativeRuntimeNamespaceId: string;
  backendKind: string;
  activeConnectionRevisionId: string;
  runtimeProfile: unknown;
  facts: unknown;
  storage: EngineStorageRevision | undefined;
  deadlineMs: number;
  artifacts: readonly Readonly<{
    id: string;
    artifact_ref: string;
    content_digest: string;
    guest_os: string;
    architecture: string;
    minimum_cpu_millis: unknown;
    minimum_memory_mib: unknown;
    minimum_scratch_mib: unknown;
    access_recipe_json: unknown;
    requirements_json: unknown;
  }>[];
  networks: readonly Readonly<{ id: string; policy_json: unknown }>[];
  capacity: ResourceAmounts;
}>;

/** Provider projection of a validated Storage grant and its terminal handoff. */
export type HyperVCheckoutReclaimAuthority = Readonly<{
  installationId: string;
  controllerEpoch: number;
  runtimeIdentityId: string;
  nativeRuntimeNamespaceId: string;
  backendKind: string;
  activeConnectionRevisionId: string;
  runtimeProfile: unknown;
  deadlineMs: number;
  original: VmAllocationIdentity;
  saveFence: CheckoutOperationFence;
  releaseOperationId: string;
  replicaId: string;
  locationRef: string;
  storage: EngineStorageBacking;
  evidence: unknown;
}>;

export type HyperVCheckoutQualificationAssembly = Readonly<{
  readQualificationAuthority(
    ...input: Parameters<HyperVCheckoutQualificationPort["resolve"]>
  ): Promise<HyperVCheckoutQualificationAuthority | undefined>;
}>;

export type HyperVCheckoutReclaimAssembly = Readonly<
  Omit<HyperVCheckoutReclaimPort, "resolve"> & {
    readReclaimAuthority(
      grant: Parameters<HyperVCheckoutReclaimPort["resolve"]>[0],
    ): Promise<HyperVCheckoutReclaimAuthority | undefined>;
  }
>;

const workspaceMiB = 64;
const mib = 2 ** 20;
const workspaceLogicalBytes = workspaceMiB * mib;
const id = z.uuid();
const bootstrap = z.object({
  mechanism: z.literal("hyperv-guest-bootstrap-v1"),
  contractVersion: z.literal("1"),
  identityReset: z.literal(true),
});
const guestAccount =
  hyperVRequestSchema.shape.linuxBootstrap.unwrap().shape.account;
const guestLimits = hyperVRequestSchema.shape.resources;
const accessRecipe = z.object({
  account: guestAccount,
  accessProtocols: z.array(z.string()),
  ports: z.array(z.number()),
  discovery: z.literal("guest_ipv4"),
  readiness: z.literal("authenticated_ssh"),
});
const artifactRequirements = z.object({ bootstrap });
const emptyPolicyList = z.array(z.unknown()).length(0).nullish();
const trustedNetwork = z
  .object({
    tartMode: z.literal("trusted_nat").optional(),
    dockerMode: z.enum(["bridge", "filtered"]).optional(),
    ipv6: z.literal("disabled").optional(),
    allowedEgress: emptyPolicyList,
    allowedIngressSourceCidrs: emptyPolicyList,
  })
  .strict();
const registeredRuntime = z.object({
  nativeRuntimeNamespaceId: id,
  hyperVVersion: z.string().min(1),
});
const reclaimEvidence = z.object({
  nativeVmId: hyperVCheckoutReplicaReleaseSchema.shape.vmId,
  nativeReceipt: hyperVCheckoutCaptureResultSchema.shape.replicas.element,
});

function registeredJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function sqliteInteger(value: unknown): unknown {
  return typeof value === "bigint" ? Number(value) : value;
}

type ProbeArtifact = Readonly<{
  artifactId: string;
  artifactRef: string;
  artifactDigest: string;
  guestOs: "linux" | "windows";
  sealedBytes: number;
  guestAccount: string;
  resources: QualificationScope["resources"];
  requiredMiB: number;
}>;

function chooseProbeArtifact(
  authority: HyperVCheckoutQualificationAuthority,
  facts: HyperVRuntimeFacts,
): ProbeArtifact | undefined {
  const capacity = MachineResourcesSchema.safeParse(authority.capacity);
  const { storageAvailableMiB, hostCpuCount, hostMemoryBytes } = facts;
  if (
    !capacity.success ||
    storageAvailableMiB === undefined ||
    !hostCpuCount ||
    !hostMemoryBytes
  )
    return undefined;

  const usable = authority.artifacts.flatMap((artifact): ProbeArtifact[] => {
    const guestOs = artifact.guest_os;
    const access = accessRecipe.safeParse(
      registeredJson(artifact.access_recipe_json),
    );
    const requirements = artifactRequirements.safeParse(
      registeredJson(artifact.requirements_json),
    );
    if (
      artifact.architecture !== "amd64" ||
      (guestOs !== "linux" && guestOs !== "windows") ||
      !id.safeParse(artifact.id).success ||
      !access.success ||
      !requirements.success ||
      access.data.account.toLowerCase() === "root" ||
      !hasFixedSshEndpoint(access.data.accessProtocols, access.data.ports) ||
      !hyperVTemplateProofMatches(facts, {
        nativeRuntimeNamespaceId: authority.nativeRuntimeNamespaceId,
        artifactRef: artifact.artifact_ref,
        digest: artifact.content_digest,
        architecture: artifact.architecture,
        guestOs,
      })
    )
      return [];

    const sealed = facts.templates.find(
      ({ name }) => name === artifact.artifact_ref,
    );
    if (!sealed?.checkoutSystem || !sealed.checkoutSystemSizeBytes) return [];
    const minimum = MachineResourcesSchema.safeParse({
      cpuMillis: sqliteInteger(artifact.minimum_cpu_millis),
      memoryMiB: sqliteInteger(artifact.minimum_memory_mib),
      scratchMiB: sqliteInteger(artifact.minimum_scratch_mib),
    });
    if (!minimum.success) return [];
    const resources = guestLimits.safeParse({
      cpus: Math.max(1, Math.ceil(minimum.data.cpuMillis / 1000)),
      memoryMiB: Math.max(512, minimum.data.memoryMiB),
    });
    // At the stop point the writable disks and the copies being retained coexist.
    const requiredMiB = 2 * (minimum.data.scratchMiB + 2 * workspaceMiB);
    if (
      !resources.success ||
      !Number.isSafeInteger(requiredMiB) ||
      resources.data.cpus > hostCpuCount ||
      resources.data.cpus * 1000 > capacity.data.cpuMillis ||
      resources.data.memoryMiB * mib > hostMemoryBytes ||
      resources.data.memoryMiB > capacity.data.memoryMiB ||
      requiredMiB > Math.min(storageAvailableMiB, capacity.data.scratchMiB)
    )
      return [];
    return [
      {
        artifactId: artifact.id,
        artifactRef: artifact.artifact_ref,
        artifactDigest: artifact.content_digest,
        guestOs,
        sealedBytes: sealed.checkoutSystemSizeBytes,
        guestAccount: access.data.account,
        resources: resources.data,
        requiredMiB,
      },
    ];
  });
  usable.sort(
    (a, b) =>
      Number(a.guestOs !== "linux") - Number(b.guestOs !== "linux") ||
      a.sealedBytes - b.sealedBytes ||
      a.resources.memoryMiB - b.resources.memoryMiB ||
      a.resources.cpus - b.resources.cpus ||
      a.requiredMiB - b.requiredMiB ||
      a.artifactId.localeCompare(b.artifactId),
  );
  return usable[0];
}

type RuntimeAccess = Readonly<{
  secrets: SecretReader;
  controllerEpoch: number;
  now: () => number;
  devices?: Pick<DeviceVmRuntime, "forRevision">;
}>;

/** Uses the current registered connection and confirms the original approved native backing. */
async function boundCheckoutRuntime(
  binding: CheckoutRuntimeAuthority,
  storage: EngineStorageBacking,
  access: RuntimeAccess,
  revalidate: () => Promise<void>,
) {
  if (
    binding.controllerEpoch !== access.controllerEpoch ||
    !Number.isSafeInteger(binding.deadlineMs) ||
    binding.deadlineMs <= access.now() ||
    !hyperVStoragePathSchema.safeParse(storage.path).success
  )
    return undefined;
  const profile = HyperVNodeRuntimeConfigSchema.safeParse(
    binding.runtimeProfile,
  );
  if (!profile.success) return undefined;
  const transport = await access.devices?.forRevision(
    binding.connectionRevisionId,
    "hyperv",
  );
  await revalidate();
  const remaining = binding.deadlineMs - access.now();
  if (remaining < 1) return undefined;
  const facts = await hyperVRuntimeFactsForNode(
    {
      profile: profile.data,
      secrets: access.secrets,
      installationId: binding.installationId,
      runtimeIdentityId: binding.runtimeIdentityId,
      storagePath: storage.path,
    },
    Math.min(30_000, remaining),
    transport,
  );
  if (
    !facts.available ||
    facts.hostOS !== "windows" ||
    facts.hostArchitecture !== "AMD64" ||
    facts.nativeRuntimeNamespaceId !== binding.nativeRuntimeNamespaceId ||
    (binding.hyperVVersion !== undefined &&
      facts.hyperVVersion !== binding.hyperVVersion) ||
    facts.storageLocation?.kind !== storage.kind ||
    facts.storageLocation.backingId !== storage.backingId ||
    nativePath(facts.storageLocation.path) !== nativePath(storage.path)
  )
    return undefined;
  await revalidate();
  const runtime = await createHyperVRuntimeClient(
    {
      profile: profile.data,
      secrets: access.secrets,
      installationId: binding.installationId,
      runtimeIdentityId: binding.runtimeIdentityId,
      expectedNativeRuntimeNamespaceId: binding.nativeRuntimeNamespaceId,
      controllerEpoch: access.controllerEpoch,
      deadlineMs: binding.deadlineMs,
      revalidateAccess: revalidate,
    },
    transport,
  );
  return { profile: profile.data, facts, runtime };
}

function nativePath(path: string) {
  return win32.normalize(path).toLowerCase();
}

export function createHyperVCheckoutQualificationPort(
  assembly: HyperVCheckoutQualificationAssembly,
  secrets: SecretReader,
  controllerEpoch: number,
  now: () => number,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): HyperVCheckoutQualificationPort {
  return {
    resolve: async function readQualificationScope(...input) {
      const authorized = await assembly.readQualificationAuthority(...input);
      if (!authorized || authorized.backendKind !== "hyperv") return undefined;
      const storage = boundEngineStorageSchema.safeParse(authorized.storage);
      const registered = registeredRuntime.safeParse(
        registeredJson(authorized.facts),
      );
      const network = authorized.networks
        .filter(
          ({ id: revisionId, policy_json }) =>
            id.safeParse(revisionId).success &&
            trustedNetwork.safeParse(registeredJson(policy_json)).success,
        )
        .sort((left, right) => left.id.localeCompare(right.id))[0];
      if (
        !storage.success ||
        !registered.success ||
        !network ||
        registered.data.nativeRuntimeNamespaceId !==
          authorized.nativeRuntimeNamespaceId
      )
        return undefined;
      const binding = {
        installationId: authorized.installationId,
        runtimeIdentityId: authorized.runtimeIdentityId,
        connectionRevisionId: authorized.activeConnectionRevisionId,
        nativeRuntimeNamespaceId: authorized.nativeRuntimeNamespaceId,
        controllerEpoch: authorized.controllerEpoch,
        deadlineMs: authorized.deadlineMs,
        runtimeProfile: registeredJson(authorized.runtimeProfile),
        hyperVVersion: registered.data.hyperVVersion,
      };
      let selectedArtifact:
        | HyperVCheckoutQualificationAuthority["artifacts"][number]
        | undefined;
      const readCurrentQualification = async () => {
        const current = await assembly.readQualificationAuthority(...input);
        const currentFacts = registeredRuntime.safeParse(
          registeredJson(current?.facts),
        );
        if (
          binding.deadlineMs <= now() ||
          !current ||
          !currentFacts.success ||
          !isDeepStrictEqual(currentFacts.data, registered.data) ||
          current.nodeId !== authorized.nodeId ||
          current.installationId !== binding.installationId ||
          current.runtimeIdentityId !== binding.runtimeIdentityId ||
          current.nativeRuntimeNamespaceId !==
            binding.nativeRuntimeNamespaceId ||
          current.activeConnectionRevisionId !== binding.connectionRevisionId ||
          current.controllerEpoch !== controllerEpoch ||
          current.backendKind !== "hyperv" ||
          current.deadlineMs !== binding.deadlineMs ||
          !isDeepStrictEqual(
            registeredJson(current.runtimeProfile),
            binding.runtimeProfile,
          ) ||
          !isDeepStrictEqual(current.storage, authorized.storage) ||
          !current.networks.some((row) => isDeepStrictEqual(row, network)) ||
          (selectedArtifact &&
            !current.artifacts.some((row) =>
              isDeepStrictEqual(row, selectedArtifact),
            ))
        )
          throw Error("Hyper-V qualification claim changed");
        return current;
      };
      const revalidate = async () => {
        await readCurrentQualification();
      };
      const native = await boundCheckoutRuntime(
        binding,
        storage.data,
        { secrets, controllerEpoch, now, ...(devices && { devices }) },
        revalidate,
      );
      if (
        !native ||
        native.facts.switchNames?.filter(
          (name) => name === native.profile.switchName,
        ).length !== 1
      )
        return undefined;
      const current = await readCurrentQualification();
      const artifact = chooseProbeArtifact(current, native.facts);
      if (!artifact) return undefined;
      selectedArtifact = current.artifacts.find(
        (row) => row.id === artifact.artifactId,
      );
      return {
        runtime: native.runtime,
        facts: native.facts,
        installationId: binding.installationId,
        runtimeIdentityId: binding.runtimeIdentityId,
        connectionRevisionId: binding.connectionRevisionId,
        nativeRuntimeNamespaceId: binding.nativeRuntimeNamespaceId,
        controllerEpoch,
        deadlineMs: binding.deadlineMs,
        hyperVVersion: binding.hyperVVersion,
        artifactId: artifact.artifactId,
        artifactRef: artifact.artifactRef,
        artifactDigest: artifact.artifactDigest,
        guestOs: artifact.guestOs,
        guestAccount: artifact.guestAccount,
        resources: artifact.resources,
        workspaceLogicalBytes,
        storage: { ...storage.data, requiredMiB: artifact.requiredMiB },
        network: {
          revisionId: network.id,
          switchName: native.profile.switchName,
          isolation: "trusted",
          enforcePolicy: false,
          managedProject: false,
        },
        challengeHash: createHash("sha256")
          .update(canonicalJson(input))
          .digest("hex"),
        revalidate,
        ...(native.profile.sshRelay && { sshRelay: native.profile.sshRelay }),
      };
    },
  };
}

/** Maps the exact authenticated native absence to the original Storage grant.
 * JSON member insertion order is not part of the save fence authority.
 */
export const confirmHyperVCheckoutReplicaAbsent: HyperVCheckoutReclaimPort["absent"] =
  (grant, proof) =>
    proof.releaseOperationId === grant.grantId &&
    proof.replicaId === grant.replicaId &&
    proof.presence === "absent" &&
    isDeepStrictEqual(proof.saveFence, grant.origin.saveFence)
      ? { kind: "absent", grant, evidenceId: proof.evidenceId }
      : { kind: "unknown" };

export function createHyperVCheckoutReclaimPort(
  assembly: HyperVCheckoutReclaimAssembly,
  secrets: SecretReader,
  controllerEpoch: number,
  now: () => number,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): HyperVCheckoutReclaimPort {
  return {
    absent: assembly.absent,
    unknown: assembly.unknown,
    resolve: async function readReclaimScope(grant) {
      const authorized = await assembly.readReclaimAuthority(grant);
      if (!authorized || authorized.backendKind !== "hyperv") return undefined;
      const original = vmAllocationIdentitySchema.safeParse(
        authorized.original,
      );
      const storage = EngineStorageBackingSchema.safeParse(authorized.storage);
      const evidence = reclaimEvidence.safeParse(
        registeredJson(authorized.evidence),
      );
      if (!original.success || !storage.success || !evidence.success)
        return undefined;
      const { nativeVmId, nativeReceipt } = evidence.data;
      const head = nativeReceipt.layers.at(-1);
      const release = hyperVCheckoutReplicaReleaseSchema.safeParse({
        releaseOperationId: authorized.releaseOperationId,
        saveFence: authorized.saveFence,
        vmId: nativeVmId,
        replicaId: nativeReceipt.replicaId,
        digest: nativeReceipt.digest,
        sizeBytes: nativeReceipt.sizeBytes,
      });
      if (
        !release.success ||
        authorized.installationId !== original.data.installationId ||
        authorized.runtimeIdentityId !== original.data.runtimeIdentityId ||
        !hyperVReturnFenceMatches(release.data.saveFence, original.data) ||
        nativeReceipt.replicaId !== authorized.replicaId ||
        nativeReceipt.chargedBytes !== nativeReceipt.sizeBytes ||
        !hyperVStoragePathSchema.safeParse(nativeReceipt.locationRef).success ||
        !hyperVStoragePathSchema.safeParse(authorized.locationRef).success
      )
        return undefined;
      const locationRef = win32.join(
        storage.data.path,
        ".hitchlet-checkout-handoffs",
        release.data.saveFence.operationId,
        `replica-${release.data.replicaId}.vhdx`,
      );
      if (
        nativePath(locationRef) !== nativePath(nativeReceipt.locationRef) ||
        nativePath(locationRef) !== nativePath(authorized.locationRef) ||
        !head ||
        nativePath(locationRef) !== nativePath(head.path) ||
        head.digest !== nativeReceipt.digest ||
        head.dataWriteGuid !== nativeReceipt.dataWriteGuid
      )
        return undefined;
      const binding = {
        installationId: authorized.installationId,
        runtimeIdentityId: authorized.runtimeIdentityId,
        connectionRevisionId: authorized.activeConnectionRevisionId,
        nativeRuntimeNamespaceId: authorized.nativeRuntimeNamespaceId,
        controllerEpoch: authorized.controllerEpoch,
        deadlineMs: authorized.deadlineMs,
        runtimeProfile: registeredJson(authorized.runtimeProfile),
      };
      const revalidate = async () => {
        const current = await assembly.readReclaimAuthority(grant);
        if (
          binding.deadlineMs <= now() ||
          !current ||
          !isDeepStrictEqual(current, authorized)
        )
          throw Error("Hyper-V Storage reclaim grant changed");
      };
      const native = await boundCheckoutRuntime(
        binding,
        storage.data,
        { secrets, controllerEpoch, now, ...(devices && { devices }) },
        revalidate,
      );
      if (!native) return undefined;
      return {
        original: original.data,
        release: release.data,
        runtime: native.runtime,
        revalidate,
      };
    },
  };
}
