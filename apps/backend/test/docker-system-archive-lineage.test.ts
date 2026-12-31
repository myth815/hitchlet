import { createHash } from "node:crypto";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import { expect, it } from "vitest";
import type { NativeArchiveSelection } from "../src/bootstrap/providers/runtime/device-native-archive-source.js";
import { verifyDockerSystemArchiveLineage } from "../src/bootstrap/providers/runtime/docker-system-archive-lineage.js";

const imageType = "application/vnd.oci.image.manifest.v1+json";
const layoutType = "application/vnd.hitchlet.native-replica.v1+json";

function fixture(finalIncludesBase: boolean) {
  const content = new Map<string, Uint8Array>();
  function put(
    source: RegistryObjectRef["source"],
    value: unknown,
  ): RegistryObjectRef {
    const bytes = Buffer.from(JSON.stringify(value));
    const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
    content.set(digest, bytes);
    return { source, digest, sizeBytes: bytes.length };
  }
  const desc = (
    object: RegistryObjectRef,
    mediaType = "application/octet-stream",
  ) => ({ digest: object.digest, size: object.sizeBytes, mediaType });
  const baseLayer = put("artifact", "compressed base");
  const storedBase = put("delta", "re-encoded base");
  const change = put("delta", "saved writable layer");
  const baseDiff = put("artifact", "base diff id").digest;
  const changedDiff = put("delta", "saved diff id").digest;
  const config = (diff_ids: string[]) => ({
    os: "linux",
    architecture: "amd64",
    rootfs: { type: "layers", diff_ids },
  });
  const baseConfig = put("artifact", config([baseDiff]));
  const savedConfig = put(
    "delta",
    config([finalIncludesBase ? baseDiff : storedBase.digest, changedDiff]),
  );
  const platform = put("artifact", {
    schemaVersion: 2,
    config: desc(baseConfig),
    layers: [desc(baseLayer)],
  });
  const originalRoot = put("artifact", {
    schemaVersion: 2,
    manifests: [desc(platform, imageType)],
  });
  const native = put("delta", {
    schemaVersion: 2,
    config: desc(savedConfig),
    layers: [desc(storedBase), desc(change)],
  });
  const members = [native, savedConfig, storedBase, change];
  const layout = put("delta", {
    schemaVersion: 1,
    format: "oci",
    ociManifest: native.digest,
    parentVersionIds: ["prior-version"],
    members: members.map((object) => ({ object })),
  });
  const replacement = put("delta", {
    schemaVersion: 2,
    artifactType: layoutType,
    config: desc(layout, layoutType),
    layers: [],
  });
  const objects = [layout, ...members, replacement];
  const selection: NativeArchiveSelection = {
    operationId: "archive",
    sourceRef: "captured-source",
    replica: {
      ownerId: "owner",
      versionId: "new-version",
      replicaId: "capture",
      stopPointId: "stopped",
      evidenceId: "evidence",
      source: "delta",
    },
    dockerImage: {
      engineId: "engine",
      imageId: savedConfig.digest,
      imageBytes: 1,
      parentVersionIds: ["prior-version"],
      releaseAuthority: {
        backendKind: "docker",
        nodeId: "node",
        nativeRuntimeNamespaceId: "namespace",
        identity: {
          installationId: "installation",
          runtimeIdentityId: "runtime",
          connectionRevisionId: "revision",
          allocationId: "allocation",
          operationId: "provision",
          generation: 1,
          controlVersion: 6,
          purpose: "tenant",
        },
        saveFence: {
          operationId: "save",
          ticketId: "ticket",
          leaseId: "lease",
          allocationId: "allocation",
          generation: 1,
          controlVersion: 4,
        },
      },
    },
  };
  const input = {
    accepted: {
      imageVersionId: "admitted-image",
      artifactDigest: originalRoot.digest,
      platformManifestDigest: platform.digest,
    },
    savedVersion: {
      view: {
        versionId: selection.replica.versionId,
        imageVersionId: "admitted-image",
      },
      digests: [originalRoot.digest],
    },
    original: {
      operationId: "original",
      replicaId: "original-replica",
      root: originalRoot,
      objects: [platform, baseConfig, baseLayer],
      verifiedAtMs: 1,
    },
    selection,
    plan: {
      operationId: selection.operationId,
      sourceRef: selection.sourceRef,
      manifest: replacement,
      objects,
      manifests: [replacement, native].map(
        (object) => ({ object, mediaType: imageType }) as const,
      ),
    },
    targetReplicaId: "replacement-replica",
    archive: {
      operationId: selection.operationId,
      replicaId: "replacement-replica",
      root: replacement,
      objects,
      verifiedAtMs: 1,
    },
  };
  async function read(_kind: "manifest" | "blob", object: RegistryObjectRef) {
    const bytes = content.get(object.digest);
    if (!bytes) throw new Error("unexpected document");
    return bytes;
  }
  return {
    input,
    read: { original: read, archive: read },
    baseDiff,
    native,
    platform,
  };
}

it("preserves an admitted index and verifies the saved OCI replacement separately", async () => {
  const { input, read, baseDiff, native, platform } = fixture(true);
  expect(
    input.plan.objects.some(
      (object) => object.digest === input.original.root.digest,
    ),
  ).toBe(false);
  await expect(
    verifyDockerSystemArchiveLineage(input, read),
  ).resolves.toMatchObject({
    original: { root: input.original.root, platformManifest: platform },
    replacement: { root: input.archive.root, nativeManifest: native },
    baseDiffIds: [baseDiff],
  });
  await expect(
    verifyDockerSystemArchiveLineage(
      {
        ...input,
        savedVersion: { ...input.savedVersion, digests: ["blank:workspace"] },
      },
      read,
    ),
  ).rejects.toMatchObject({ reason: "artifact_invalid" });
});

it("rejects two verified closures when the saved image has a different base chain", async () => {
  const { input, read } = fixture(false);
  await expect(
    verifyDockerSystemArchiveLineage(input, read),
  ).rejects.toMatchObject({ reason: "artifact_invalid" });
});

it("accepts exact containerd platform manifest IDs but not unrelated digests", async () => {
  const { input, read, native, platform } = fixture(true);
  const selection = {
    ...input.selection,
    dockerImage: { ...input.selection.dockerImage!, imageId: native.digest },
  };
  await expect(
    verifyDockerSystemArchiveLineage({ ...input, selection }, read),
  ).resolves.toBeDefined();
  await expect(
    verifyDockerSystemArchiveLineage(
      {
        ...input,
        selection: {
          ...selection,
          dockerImage: { ...selection.dockerImage, imageId: platform.digest },
        },
      },
      read,
    ),
  ).rejects.toThrow();
});
