import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { DockerAllocationBinding } from "@hitchlet/runtime-client";
import type { DockerEngineTransport } from "@hitchlet/provider-docker";
import type { Storage } from "@hitchlet/sqlite";
import type {
  StagedReplicaCleanupEntry,
  StagedReplicaCleanup,
} from "@hitchlet/sqlite/checkout-staging";
import type { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import type { CheckoutRegistryTargets } from "../src/bootstrap/providers/runtime/checkout-registry-targets.js";
import { createDockerRegistryStagePort } from "../src/bootstrap/providers/runtime/docker-registry-staging.js";
import { checkoutRelayReference } from "../src/bootstrap/providers/runtime/docker-registry-relays.js";
import { createHash } from "node:crypto";
const id = randomUUID;
const digest = "sha256:" + "a".repeat(64),
  manifest = "sha256:" + "b".repeat(64);
const identity = {
  installationId: id(),
  runtimeIdentityId: id(),
  connectionRevisionId: id(),
  allocationId: id(),
  operationId: id(),
  generation: 1,
  controlVersion: 2,
  purpose: "tenant" as const,
};
const ownerId = id(),
  nodeId = id(),
  engineId = id(),
  replicaId = id(),
  versionId = id(),
  sourceReplicaId = id(),
  backing = "/var/lib/hitchlet-stage-test",
  cleanupOperationId = id();
const backingPathDigest =
  "sha256:" + createHash("sha256").update(backing).digest("hex");
const root = { source: "delta" as const, digest, sizeBytes: 1 },
  proof = {
    operationId: id(),
    replicaId: sourceReplicaId,
    root,
    objects: [root],
    verifiedAtMs: 1,
  };
const row = {
  nativeEngineId: engineId,
  revisionId: identity.connectionRevisionId,
} as DockerAllocationBinding;
const signal = new AbortController().signal;
const plan = {
  identity,
  executionPhase: "cleanup",
  engineStorage: { kind: "local", path: backing, backingId: id() },
  cleanupAuthorization: {
    cleanupOperationId,
    createOperationId: identity.operationId,
    ownerToken: "token",
    operationVersion: 1,
    liveClaim: { signal, renew: async () => 100 },
  },
} as unknown as ProvisionPlan;
function fixture(
  kind: "system" | "workspace",
  foreign = false,
  initialAbsent = false,
  actual = digest,
  known?: string,
  relay?:
    | "owned"
    | "foreign"
    | "changed"
    | "conflict"
    | "notAbsent"
    | "alreadyAbsent",
) {
  const relayScope = { enrollmentId: id(), architecture: "arm64" };
  const ref = checkoutRelayReference(
    relayScope.enrollmentId,
    engineId,
    manifest,
    relayScope.architecture,
    replicaId,
  ).ref;
  const path = "images/" + encodeURIComponent(ref);
  let pulled = relay !== "alreadyAbsent";
  const calls: string[] = [],
    results: StagedReplicaCleanup[] = [];
  const request = {
    ownerId,
    versionId,
    replicaId,
    sourceReplicaId,
    operationId: identity.operationId,
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    nativeEngineId: engineId,
    backingPathDigest,
    root,
    parentVersionIds: [id()],
    kind: "workspace",
    slotId: id(),
    format: "docker-overlay-pax",
    members: [
      {
        name: "upper.tar",
        ...root,
        kind: "blob",
        mediaType: "application/octet-stream",
      },
    ],
  };
  const locationRef =
    kind === "system"
      ? "docker-image:" + digest
      : "docker-overlay:" +
        backing +
        "/.hitchlet-checkout-" +
        identity.runtimeIdentityId +
        "/replicas/" +
        replicaId +
        "/upper";
  const prepared = {
    identity,
    ownerId,
    nodeId,
    engineId,
    revisionId: identity.connectionRevisionId,
    backingPathDigest,
    replica: {
      versionId,
      replicaId,
      sourceReplicaId,
      sourceTargetRef: id(),
      sourceProof: proof,
      kind,
      parentVersionIds: request.parentVersionIds,
      locationRef,
      ...(kind === "workspace"
        ? { slotId: request.slotId, nativeRequest: request }
        : {}),
    },
  };
  if (kind === "system") {
    Object.assign(prepared.replica, {
      ...(relay && { relayScope }),
      expectedImageIds: [digest, manifest],
      sourceProof: {
        ...proof,
        objects: [root, { source: "delta", digest: manifest, sizeBytes: 1 }],
      },
    });
  }
  const entry: StagedReplicaCleanupEntry = {
    prepared,
    cleaned: false,
    ...(known && {
      receipt: {
        ...prepared.replica,
        locationRef: "docker-image:" + known,
        nativeIdentity: known,
        evidenceId: id(),
        chargedBytes: 0,
      },
    }),
  };
  let absent = initialAbsent;
  const db = {
    all: async () => [{ enrollment_id: "enroll" }],
  } as unknown as Storage;
  const channels = {
    commandState: () => "ready",
    call: async (
      _enrollment: unknown,
      action: (id: string) => { type: string },
      _signal: unknown,
      options: {
        request: { request: unknown };
        cleanup: boolean;
        decode: (x: unknown) => unknown;
      },
    ) => {
      calls.push(action("request").type);
      expect(options.cleanup).toBe(true);
      expect(options.request.request).toEqual(request);
      return options.decode({ status: "absent", request });
    },
  } as unknown as DeviceChannels;
  const targets = {
    repository: () => {
      throw Error("Registry must stay offline for cleanup");
    },
  } as unknown as CheckoutRegistryTargets;
  const stage = createDockerRegistryStagePort(
    db,
    channels,
    targets,
    async () => {},
    async () => [],
    async () => {},
    async () => [entry],
    async (r) => {
      results.push(r);
    },
  );
  const transport = {
    send: async (req: { method: string; path: string }) => {
      calls.push(req.method + " " + req.path);
      if (relay && req.path.startsWith(path)) {
        if (req.method === "DELETE") {
          if (relay === "conflict") return new Response(null, { status: 409 });
          if (relay !== "notAbsent") pulled = false;
          return new Response(null, { status: 200 });
        }
        if (!pulled) return new Response(null, { status: 404 });
        return Response.json({
          Id: relay === "changed" ? digest : actual,
          Os: "linux",
          Architecture: "arm64",
          RepoDigests: [
            relay === "foreign" ? "elsewhere@" + manifest : ref,
            "base@" + manifest,
          ],
        });
      }
      if (req.method === "DELETE") {
        absent = true;
        return new Response(null, { status: 200 });
      }
      if (absent) return new Response(null, { status: 404 });
      return Response.json({
        Id: foreign ? "sha256:" + "c".repeat(64) : actual,
        RepoTags: ["hitchlet-checkout-" + replicaId + ":captured"],
      });
    },
  } as DockerEngineTransport;
  return {
    calls,
    results,
    path,
    run: () => stage.cleanup({ plan, row, nodeId, transport }),
    locationRef,
  };
}
it("retires only exact native stage tag and reconciles a lost ledger ACK without force or Registry", async () => {
  const f = fixture("system");
  await f.run();
  expect(f.calls).toHaveLength(3);
  expect(f.calls[1]).toBe(
    "DELETE images/" +
      encodeURIComponent("hitchlet-checkout-" + replicaId + ":captured") +
      "?force=false&noprune=true",
  );
  expect(f.results[0]).toMatchObject({
    identity,
    cleanupOperationId,
    ownerToken: "token",
    replicaId,
    locationRef: f.locationRef,
    kind: "absent",
  });
  await f.run();
  expect(f.calls).toHaveLength(4);
  expect(f.results[1]).toEqual(f.results[0]);
});
it("does not delete or settle a foreign image using the same tag", async () => {
  const f = fixture("system", true);
  await expect(f.run()).rejects.toThrow();
  expect(f.calls).toHaveLength(1);
  expect(f.results).toEqual([]);
});
it("uses original workspace command without a stage ACK or online Registry", async () => {
  const f = fixture("workspace");
  await f.run();
  expect(f.calls).toEqual(["archive.stage.cleanup"]);
  expect(f.results[0]).toMatchObject({
    cleanupOperationId,
    replicaId,
    locationRef: f.locationRef,
    kind: "absent",
  });
});

it("retire exact manifest-ID stage with lost ACK and reject a changed known receipt", async () => {
  const f = fixture("system", false, false, manifest);
  await f.run();
  expect(f.calls[1]).toContain("DELETE images/");
  expect(f.results).toHaveLength(1);
  const changed = fixture("system", false, false, manifest, digest);
  await expect(changed.run()).rejects.toThrow();
  expect(changed.calls).toHaveLength(1);
  expect(changed.results).toEqual([]);
});

it("retires only the pull-by-digest relay after the stage tag is absent, including lost ACK", async () => {
  const f = fixture("system", false, true, manifest, undefined, "owned");
  await f.run();
  expect(f.calls.filter((x) => x.startsWith("DELETE"))).toEqual([
    "DELETE " + f.path + "?force=false&noprune=true",
  ]);
  expect(f.calls.at(-1)).toBe("GET " + f.path + "/json");
  expect(f.results).toHaveLength(1);
  await f.run();
  expect(f.calls.filter((x) => x.startsWith("DELETE"))).toHaveLength(1);
  expect(f.results[1]).toEqual(f.results[0]);
});
it.each(["foreign", "changed", "conflict", "notAbsent"] as const)(
  "refuses to settle a %s relay",
  async (mode) => {
    const f = fixture("system", false, true, manifest, manifest, mode);
    await expect(f.run()).rejects.toThrow("pending");
    if (mode === "foreign" || mode === "changed")
      expect(f.calls.some((x) => x.startsWith("DELETE"))).toBe(false);
    expect(f.results).toEqual([]);
  },
);
it("does not require the relay when the native tag and pull were never created", async () => {
  const f = fixture(
    "system",
    false,
    true,
    manifest,
    undefined,
    "alreadyAbsent",
  );
  await f.run();
  expect(f.calls.some((x) => x.startsWith("DELETE"))).toBe(false);
  expect(f.results).toHaveLength(1);
});
