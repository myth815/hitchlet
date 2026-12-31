import { createHash } from "node:crypto";
import { canonicalJson } from "@hitchlet/contracts/internal";
import { HyperVNodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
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
type ReclaimScope = NonNullable<
  Awaited<ReturnType<HyperVCheckoutReclaimPort["resolve"]>>
>;
type QualificationAuthority = Readonly<
  Omit<
    QualificationScope,
    "runtime" | "facts" | "challengeHash" | "revalidate" | "sshRelay"
  > & { runtimeProfile: unknown }
>;
type ReclaimAuthority = Readonly<
  Pick<ReclaimScope, "original" | "release"> & {
    runtimeProfile: unknown;
    activeConnectionRevisionId: string;
    nativeRuntimeNamespaceId: string;
    controllerEpoch: number;
    deadlineMs: number;
  }
>;

export type HyperVCheckoutQualificationAssembly = Readonly<
  Omit<HyperVCheckoutQualificationPort, "resolve"> & {
    readQualificationScope(
      ...input: Parameters<HyperVCheckoutQualificationPort["resolve"]>
    ): Promise<QualificationAuthority | undefined>;
  }
>;
export type HyperVCheckoutReclaimAssembly = Readonly<
  Omit<HyperVCheckoutReclaimPort, "resolve"> & {
    readReclaimScope(
      grant: Parameters<HyperVCheckoutReclaimPort["resolve"]>[0],
    ): Promise<ReclaimAuthority | undefined>;
  }
>;

export function createHyperVCheckoutQualificationPort(
  assembly: HyperVCheckoutQualificationAssembly,
  secrets: SecretReader,
  controllerEpoch: number,
  now: () => number,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): HyperVCheckoutQualificationPort {
  return {
    verified: assembly.verified,
    unknown: assembly.unknown,
    async resolve(...input) {
      const original = await assembly.readQualificationScope(...input);
      if (
        !original ||
        original.controllerEpoch !== controllerEpoch ||
        original.deadlineMs <= now()
      )
        return undefined;
      const profile = HyperVNodeRuntimeConfigSchema.parse(
        original.runtimeProfile,
      );
      if (profile.switchName !== original.network.switchName) return undefined;
      const transport = await devices?.forRevision(
        original.connectionRevisionId,
        "hyperv",
      );
      const revalidate = async () => {
        const current = await assembly.readQualificationScope(...input);
        if (
          original.deadlineMs <= now() ||
          !current || canonicalJson(current) !== canonicalJson(original)
        )
          throw Error("Hyper-V qualification claim changed");
      };
      await revalidate();
      const runtime = await createHyperVRuntimeClient(
        {
          profile,
          secrets,
          installationId: original.installationId,
          runtimeIdentityId: original.runtimeIdentityId,
          expectedNativeRuntimeNamespaceId: original.nativeRuntimeNamespaceId,
          controllerEpoch,
          deadlineMs: original.deadlineMs,
          revalidateAccess: revalidate,
        },
        transport,
      );
      const facts = await hyperVRuntimeFactsForNode(
        {
          profile,
          secrets,
          installationId: original.installationId,
          runtimeIdentityId: original.runtimeIdentityId,
          storagePath: original.storage.path,
        },
        Math.min(30_000, original.deadlineMs - now()),
        transport,
      );
      const { runtimeProfile: _, ...scope } = original;
      return {
        ...scope,
        runtime,
        facts,
        revalidate,
        challengeHash: createHash("sha256")
          .update(canonicalJson(input))
          .digest("hex"),
        ...(profile.sshRelay && { sshRelay: profile.sshRelay }),
      };
    },
  };
}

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
    async resolve(grant) {
      const original = await assembly.readReclaimScope(grant);
      if (
        !original ||
        original.controllerEpoch !== controllerEpoch ||
        original.deadlineMs <= now()
      )
        return undefined;
      const profile = HyperVNodeRuntimeConfigSchema.parse(
        original.runtimeProfile,
      );
      const revalidate = async () => {
        const current = await assembly.readReclaimScope(grant);
        if (
          original.deadlineMs <= now() ||
          !current || canonicalJson(current) !== canonicalJson(original)
        )
          throw Error("Hyper-V Storage reclaim grant changed");
      };
      const transport = await devices?.forRevision(
        original.activeConnectionRevisionId,
        "hyperv",
      );
      const runtime = await createHyperVRuntimeClient(
        {
          installationId: original.original.installationId,
          runtimeIdentityId: original.original.runtimeIdentityId,
          expectedNativeRuntimeNamespaceId: original.nativeRuntimeNamespaceId,
          controllerEpoch,
          deadlineMs: original.deadlineMs,
          profile,
          secrets,
          revalidateAccess: revalidate,
        },
        transport,
      );
      return {
        original: original.original,
        release: original.release,
        runtime,
        revalidate,
      };
    },
  };
}
