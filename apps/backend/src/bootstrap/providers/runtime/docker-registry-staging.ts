import { createHash } from "node:crypto";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { OciDigestSchema } from "@hitchlet/contracts";
import {
  RegistryObjectRefSchema,
  RegistryClosureProofSchema,
  type RegistryObjectRef,
  type RegistryClosureProof,
} from "@hitchlet/contracts/internal";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { DockerEngineTransport } from "@hitchlet/provider-docker";
import type { DockerAllocationBinding } from "@hitchlet/runtime-client";
import type { Storage } from "@hitchlet/sqlite";
import type { StorageContentSource } from "@hitchlet/sqlite/checkout-storage";
import type {
  StagedReplicaCleanup,
  StagedReplicaCleanupEntry,
} from "@hitchlet/sqlite/checkout-staging";
import {
  collectBytes,
  verifyBlobStream,
  registryPinTag,
} from "@hitchlet/oci-client";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import type { CheckoutRegistryTargets } from "./checkout-registry-targets.js";
import { RegistryContent } from "./registry-checkout-content.js";
import {
  checkoutRelayReference,
  withBoundDockerRegistry,
} from "./docker-registry-relays.js";

const digest = (value: string) =>
  "sha256:" + createHash("sha256").update(value).digest("hex");
function stableId(value: string) {
  const b = createHash("sha256").update(value).digest().subarray(0, 16);
  b[6] = (b[6]! & 15) | 64;
  b[8] = (b[8]! & 63) | 128;
  const h = b.toString("hex");
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    h.slice(12, 16),
    h.slice(16, 20),
    h.slice(20),
  ].join("-");
}
export function dockerStageReplicaId(
  plan: ProvisionPlan,
  ownerId: string,
  versionId: string,
  nodeId: string,
  sourceReplicaId: string,
) {
  const i = plan.identity;
  if (!plan.engineStorage) throw pending();
  return stableId(
    JSON.stringify([
      "docker-stage",
      ownerId,
      versionId,
      i.allocationId,
      i.generation,
      i.operationId,
      i.runtimeIdentityId,
      nodeId,
      digest(plan.engineStorage.path),
      sourceReplicaId,
    ]),
  );
}
const pending = () => Error("Docker Registry checkout staging pending");
const exact = (
  a: RegistryObjectRef | undefined,
  b: RegistryObjectRef | undefined,
) =>
  !!a &&
  !!b &&
  a.source === b.source &&
  a.digest === b.digest &&
  a.sizeBytes === b.sizeBytes;
const media = "application/vnd.hitchlet.native-replica.v1+json";
const count = z.number().int().safe().nonnegative();
const layoutSchema = z
  .object({
    schemaVersion: z.literal(1),
    format: z.enum(["oci", "docker-overlay-pax", "filesystem"]),
    parents: z.array(RegistryObjectRefSchema).default([]),
    parentVersionIds: z.array(z.string()).default([]),
    members: z
      .array(
        z
          .object({
            name: z.string(),
            offset: count,
            fileSizeBytes: count,
            object: RegistryObjectRefSchema,
          })
          .strict(),
      )
      .min(1),
    ociManifest: OciDigestSchema.optional(),
  })
  .strict();
type Verified = Awaited<ReturnType<RegistryContent["verify"]>>;
type Entry = Verified["objects"][number];
const entryRef = (e: Entry): RegistryObjectRef => ({
  source: e.source,
  digest: e.descriptor.digest,
  sizeBytes: e.descriptor.size,
});
function member(
  verified: Verified,
  ref: RegistryObjectRef,
  kind: "manifest" | "blob",
) {
  const e = verified.objects.find(
    (e) => e.kind === kind && exact(entryRef(e), ref),
  );
  if (!e) throw pending();
  return e;
}
async function document(e: Entry) {
  if (e.descriptor.size > 4 * 1024 * 1024) throw pending();
  if (e.kind === "manifest") {
    const m = await e.repository.manifest(registryPinTag(e.descriptor.digest));
    if (
      m.descriptor.digest !== e.descriptor.digest ||
      m.descriptor.size !== e.descriptor.size ||
      m.descriptor.mediaType !== e.descriptor.mediaType ||
      "sha256:" + createHash("sha256").update(m.bytes).digest("hex") !==
        e.descriptor.digest
    )
      throw pending();
    return JSON.parse(m.bytes.toString("utf8"));
  }
  return JSON.parse(
    (
      await collectBytes(
        verifyBlobStream(e.descriptor, e.repository.openBlob(e.descriptor)),
        e.descriptor.size,
      )
    ).toString("utf8"),
  );
}
const memberSchema = RegistryObjectRefSchema.extend({
  name: z.string(),
  kind: z.enum(["manifest", "blob"]),
  mediaType: z.string(),
}).strict();
const requestSchema = z
  .object({
    ownerId: z.string(),
    versionId: z.uuid(),
    replicaId: z.uuid(),
    sourceReplicaId: z.uuid(),
    operationId: z.uuid(),
    installationId: z.string(),
    runtimeIdentityId: z.string(),
    nativeEngineId: z.string(),
    backingPathDigest: OciDigestSchema,
    root: RegistryObjectRefSchema,
    parentVersionIds: z.array(z.string()),
    kind: z.literal("workspace"),
    slotId: z.string(),
    format: z.literal("docker-overlay-pax"),
    members: z.array(memberSchema).length(1),
  })
  .strict();
const receiptSchema = z
  .object({
    status: z.literal("staged"),
    request: requestSchema,
    locationRef: z.string(),
    chargedBytes: count,
    evidenceId: z.uuid(),
    nativeIdentity: OciDigestSchema,
  })
  .strict();
type StageRequest = z.output<typeof requestSchema>;
const relayScope = z
  .object({
    enrollmentId: z.uuid(),
    architecture: z.enum(["amd64", "arm64"]),
  })
  .strict();

function relayPath(
  scope: z.output<typeof relayScope>,
  engineId: string,
  manifest: string,
  replicaId: string,
) {
  const { ref } = checkoutRelayReference(
    scope.enrollmentId,
    engineId,
    manifest,
    scope.architecture,
    replicaId,
  );
  return { ref, path: "images/" + encodeURIComponent(ref) };
}

export interface StagedDockerReplica {
  readonly relayScope?: z.output<typeof relayScope>;
  readonly versionId: string;
  readonly replicaId: string;
  readonly sourceReplicaId: string;
  readonly sourceTargetRef: string;
  readonly sourceProof: RegistryClosureProof;
  readonly kind: "system" | "workspace";
  readonly parentVersionIds: readonly string[];
  readonly slotId?: string;
  readonly locationRef: string;
  readonly expectedImageIds?: readonly string[];
  readonly nativeRequest?: Readonly<Record<string, unknown>>;
  readonly chargedBytes: number;
  readonly evidenceId: string;
  readonly nativeIdentity: string;
}
export interface DockerStagePublication {
  readonly identity: ProvisionPlan["identity"];
  readonly ownerId: string;
  readonly nodeId: string;
  readonly engineId: string;
  readonly revisionId: string;
  readonly backingPathDigest: string;
  readonly replicas: readonly StagedDockerReplica[];
}
export type DockerStagePreparation = Omit<
  DockerStagePublication,
  "replicas"
> & {
  replica: Omit<
    StagedDockerReplica,
    "chargedBytes" | "evidenceId" | "nativeIdentity"
  >;
};
export interface DockerRegistryStagePort {
  stage(input: {
    plan: ProvisionPlan;
    row: DockerAllocationBinding;
    nodeId: string;
    sources: readonly StorageContentSource[];
    transport: DockerEngineTransport;
  }): Promise<readonly StagedDockerReplica[]>;
  read(
    identity: ProvisionPlan["identity"],
  ): Promise<readonly StagedDockerReplica[]>;
  readCleanup(
    identity: ProvisionPlan["identity"],
  ): Promise<readonly StagedReplicaCleanupEntry[]>;
  cleanup(input: {
    plan: ProvisionPlan;
    row: DockerAllocationBinding;
    nodeId: string;
    transport: DockerEngineTransport;
  }): Promise<void>;
}
type FrozenRegistrySource = {
  versionId: string;
  replicaId: string;
  targetRef: string;
  proof: RegistryClosureProof;
};
const sourceProof = (
  source: StorageContentSource,
  frozen: readonly FrozenRegistrySource[],
  root?: RegistryObjectRef,
) => {
  const candidate = frozen.find(
    (f) =>
      f.versionId === source.version.view.versionId &&
      (!root || exact(f.proof.root, root)),
  );
  if (!candidate) throw pending();
  const found = source.replicas.find(
    (r) =>
      r.kind === "registry" &&
      r.id === candidate.replicaId &&
      r.location_ref === candidate.targetRef &&
      isDeepStrictEqual(
        RegistryClosureProofSchema.parse(JSON.parse(r.evidence_json)),
        candidate.proof,
      ),
  );
  if (!found) throw pending();
  return found;
};
function isBlank(source: StorageContentSource) {
  return (
    source.version.view.kind === "workspace" &&
    !source.version.view.parentVersionIds.length &&
    source.version.digests.length > 0 &&
    source.version.digests.every((d) => d === "blank:workspace")
  );
}
function local(
  source: StorageContentSource,
  plan: ProvisionPlan,
  nodeId: string,
) {
  return source.replicas.some((r) => {
    if (r.kind !== "local") return false;
    const e = JSON.parse(r.evidence_json);
    return (
      e.replicaId === r.id &&
      e.locationRef === r.location_ref &&
      e.runtimeIdentityId === plan.identity.runtimeIdentityId &&
      e.nodeId === nodeId
    );
  });
}
async function layout(verified: Verified, root = verified.root) {
  const wrapper = await document(member(verified, root, "manifest"));
  if (wrapper.artifactType !== media || wrapper.config?.mediaType !== media)
    throw pending();
  const ref = {
    source: root.source,
    digest: OciDigestSchema.parse(wrapper.config.digest),
    sizeBytes: count.parse(wrapper.config.size),
  };
  return layoutSchema.parse(await document(member(verified, ref, "blob")));
}
async function verifyBlank(verified: Verified, root: RegistryObjectRef) {
  const l = await layout(verified, root);
  if (
    root.source !== "artifact" ||
    l.format !== "filesystem" ||
    l.parents.length ||
    l.parentVersionIds.length ||
    l.members.length !== 1 ||
    l.ociManifest
  )
    throw pending();
  const m = l.members[0]!;
  if (
    m.name !== "lower.tar" ||
    m.offset !== 0 ||
    m.fileSizeBytes !== 1536 ||
    m.object.sizeBytes !== 1536 ||
    m.object.source !== "artifact"
  )
    throw pending();
  const e = member(verified, m.object, "blob"),
    bytes = await collectBytes(
      verifyBlobStream(e.descriptor, e.repository.openBlob(e.descriptor)),
      1536,
    );
  const field = (start: number, end: number) =>
    bytes.subarray(start, end).toString("ascii").replace(/\0.*$/u, "").trim();
  if (
    bytes.length !== 1536 ||
    field(0, 100) !== "./" ||
    bytes[156] !== 53 ||
    Number.parseInt(field(100, 108), 8) !== 0o555 ||
    Number.parseInt(field(124, 136), 8) !== 0 ||
    bytes.subarray(512).some((x) => x !== 0)
  )
    throw pending();
}
async function responseJson(response: Response) {
  if (!response.ok) throw pending();
  return z
    .object({
      Id: OciDigestSchema,
      Size: count,
      Os: z.string(),
      Architecture: z.string(),
    })
    .passthrough()
    .parse(await response.json());
}
/** Docker's classic image store identifies the config; the containerd image
 * store identifies the exact single-platform OCI manifest. Both are verified
 * content objects in the admitted native closure, not guessed provider labels. */
export async function stageDockerSystemPin(
  transport: DockerEngineTransport,
  signal: AbortSignal,
  replicaId: string,
  expectedImageIds: readonly string[],
  architecture: string,
  pull: (inspect: (ref: string) => Promise<Response>) => Promise<Response>,
) {
  if (
    expectedImageIds.length !== 2 ||
    new Set(expectedImageIds).size !== 2 ||
    expectedImageIds.some((id) => !OciDigestSchema.safeParse(id).success)
  )
    throw pending();
  const tag = "hitchlet-checkout-" + replicaId + ":captured";
  const inspect = (ref: string) =>
    transport.send({
      method: "GET",
      path: "images/" + encodeURIComponent(ref) + "/json",
      signal,
    });
  const verify = async (response: Response) => {
    const image = await responseJson(response);
    if (
      !expectedImageIds.includes(image.Id) ||
      image.Os !== "linux" ||
      image.Architecture !== architecture
    )
      throw pending();
    return image;
  };
  let result = await inspect(tag);
  if (result.status !== 404) return verify(result);
  const pulled = await verify(await pull(inspect));
  const tagged = await transport.send({
    method: "POST",
    path:
      "images/" +
      encodeURIComponent(pulled.Id) +
      "/tag?repo=" +
      encodeURIComponent(tag.split(":")[0]!) +
      "&tag=captured",
    signal,
  });
  if (!tagged.ok) throw pending();
  result = await inspect(tag);
  const native = await verify(result);
  if (native.Id !== pulled.Id) throw pending();
  return native;
}
async function pullProgress(response: Response) {
  if (!response.ok || !response.body) throw pending();
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let tail = "";
  try {
    for (;;) {
      const n = await reader.read();
      tail += decoder.decode(n.value, { stream: !n.done });
      const lines = tail.split("\n");
      tail = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const v = JSON.parse(line);
        if (v.error || v.errorDetail) throw pending();
      }
      if (tail.length > 1024 * 1024) throw pending();
      if (n.done) break;
    }
    if (tail.trim()) {
      const v = JSON.parse(tail);
      if (v.error || v.errorDetail) throw pending();
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export function createDockerRegistryStagePort(
  db: Storage,
  channels: DeviceChannels,
  targets: CheckoutRegistryTargets & {
    withRepositories?<T>(
      targetRefs: readonly string[],
      action: () => Promise<T>,
    ): Promise<T>;
  },
  publish: (input: DockerStagePublication) => Promise<void>,
  read: (
    identity: ProvisionPlan["identity"],
  ) => Promise<readonly StagedDockerReplica[]>,
  prepare: (input: DockerStagePreparation) => Promise<void>,
  readCleanup: (
    identity: ProvisionPlan["identity"],
  ) => Promise<readonly StagedReplicaCleanupEntry[]>,
  recordCleanup: (input: StagedReplicaCleanup) => Promise<void>,
): DockerRegistryStagePort {
  const reader = new RegistryContent(db, targets.repository);
  async function runStage({
    plan,
    row,
    nodeId,
    sources,
    transport,
  }: Parameters<DockerRegistryStagePort["stage"]>[0]): Promise<
    readonly StagedDockerReplica[]
  > {
    const claim = plan.provisionClaim,
      selected = plan.resolved.checkout,
      backing = plan.engineStorage;
    if (
      !claim ||
      !selected ||
      !backing ||
      backing.kind !== "local" ||
      !backing.backingId ||
      plan.cleanupAuthorization ||
      plan.executionPhase === "observe" ||
      plan.executionPhase === "cleanup"
    )
      throw pending();
    const currentClaim = claim,
      signal = currentClaim.signal;
    signal.throwIfAborted();
    const identity = plan.identity,
      ownerId = selected.consumerId;
    const frozen =
      (
        selected as typeof selected & {
          registrySources?: readonly FrozenRegistrySource[];
        }
      ).registrySources ?? [];
    const prior = await read(identity);
    const needed = sources.some(
      (s) =>
        !local(s, plan, nodeId) &&
        !prior.some((r) => r.versionId === s.version.view.versionId) &&
        (s.version.view.kind === "system"
          ? s.version.view.versionId === selected.disks.systemVersionId &&
            s.version.view.parentVersionIds.length > 0
          : !isBlank(s)),
    );
    if (!needed) return prior;
    await currentClaim.renew();
    const enrolled = await db.all<{ enrollment_id: string }>(
      `SELECT e.id enrollment_id FROM allocations a
      JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id AND n.backend_kind='docker'
      JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.native_id=? AND ri.backend_kind='docker'
      JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
      JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
      JOIN machines m ON m.id=n.machine_id JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL
      WHERE a.id=? AND a.generation=? AND a.node_id=? AND a.runtime_identity_id=? AND cr.id=?`,
      [
        row.nativeEngineId,
        identity.allocationId,
        identity.generation,
        nodeId,
        identity.runtimeIdentityId,
        row.revisionId,
      ],
    );
    if (enrolled.length !== 1) throw pending();
    const enrollmentId = enrolled[0]!.enrollment_id;
    const byId = new Map(sources.map((s) => [s.version.view.versionId, s]));
    const published = new Map(prior.map((r) => [r.versionId, r])),
      active = new Set<string>();
    const backingPathDigest = digest(backing.path),
      runtimeRoot = posix.join(
        backing.path,
        ".hitchlet-checkout-" + identity.runtimeIdentityId,
      );
    const publication = {
      identity,
      ownerId,
      nodeId,
      engineId: row.nativeEngineId,
      revisionId: row.revisionId,
      backingPathDigest,
    };
    async function settled(receipt: StagedDockerReplica) {
      signal.throwIfAborted();
      await currentClaim.renew();
      await publish({ ...publication, replicas: [receipt] });
      published.set(receipt.versionId, receipt);
    }
    const find = (id: string) => {
      const s = byId.get(id);
      if (!s) throw pending();
      return s;
    };
    async function readArchive(id: string, root?: RegistryObjectRef) {
      const s = find(id),
        row = sourceProof(s, frozen, root);
      const verified = await reader.verify(
        ownerId,
        {
          slot:
            s.version.view.kind === "workspace"
              ? s.version.view.slotId
              : "system",
          versionId: id,
          sources,
        },
        row.id,
      );
      if (root && !exact(root, verified.root)) throw pending();
      return { s, verified, layout: await layout(verified) };
    }
    async function workspace(
      id: string,
      slotId: string,
      requiredRoot?: RegistryObjectRef,
      ancestorClosure?: Verified,
    ): Promise<void> {
      const s = find(id),
        view = s.version.view;
      if (view.kind !== "workspace" || view.slotId !== slotId || active.has(id))
        throw pending();
      if (isBlank(s)) {
        if (requiredRoot) {
          if (!ancestorClosure) throw pending();
          await verifyBlank(ancestorClosure, requiredRoot);
        }
        return;
      }
      if (published.has(id)) {
        if (
          requiredRoot &&
          !exact(published.get(id)!.sourceProof.root, requiredRoot)
        )
          throw pending();
        return;
      }
      active.add(id);
      try {
        // Even when local, the complete parent chain is independently considered.
        if (local(s, plan, nodeId)) {
          if (view.parentVersionIds.length !== 1) throw pending();
          if (requiredRoot) {
            if (!ancestorClosure) throw pending();
            const l = await layout(ancestorClosure, requiredRoot);
            if (
              l.format !== "docker-overlay-pax" ||
              !isDeepStrictEqual(l.parentVersionIds, view.parentVersionIds) ||
              l.parents.length !== 1
            )
              throw pending();
            await workspace(
              view.parentVersionIds[0]!,
              slotId,
              l.parents[0],
              ancestorClosure,
            );
            return;
          }
          await workspace(view.parentVersionIds[0]!, slotId);
          return;
        }
        const { verified, layout: l } = await readArchive(id, requiredRoot);
        if (
          l.format !== "docker-overlay-pax" ||
          view.parentVersionIds.length !== 1 ||
          l.parents.length !== 1 ||
          !isDeepStrictEqual(l.parentVersionIds, view.parentVersionIds) ||
          l.members.length !== 1 ||
          l.ociManifest
        )
          throw pending();
        await workspace(
          view.parentVersionIds[0]!,
          slotId,
          l.parents[0],
          verified,
        );
        const m = l.members[0]!;
        if (
          m.name !== "upper.tar" ||
          m.offset !== 0 ||
          m.fileSizeBytes !== m.object.sizeBytes ||
          m.object.source !== "delta"
        )
          throw pending();
        const e = member(verified, m.object, "blob");
        const replicaId = dockerStageReplicaId(
          plan,
          ownerId,
          id,
          nodeId,
          verified.proof.replicaId,
        );
        const request: StageRequest = requestSchema.parse({
          ownerId,
          versionId: id,
          replicaId,
          sourceReplicaId: verified.proof.replicaId,
          operationId: identity.operationId,
          installationId: identity.installationId,
          runtimeIdentityId: identity.runtimeIdentityId,
          nativeEngineId: row.nativeEngineId,
          backingPathDigest,
          root: verified.root,
          parentVersionIds: view.parentVersionIds,
          kind: "workspace",
          slotId,
          format: l.format,
          members: [
            {
              name: m.name,
              ...m.object,
              kind: "blob",
              mediaType: e.descriptor.mediaType,
            },
          ],
        });
        signal.throwIfAborted();
        await currentClaim.renew();
        const target = {
          versionId: id,
          replicaId,
          sourceReplicaId: verified.proof.replicaId,
          sourceTargetRef: verified.targetRef,
          sourceProof: verified.proof,
          kind: "workspace" as const,
          parentVersionIds: view.parentVersionIds,
          slotId,
          nativeRequest: request,
          locationRef:
            "docker-overlay:" +
            posix.join(runtimeRoot, "replicas", replicaId, "upper"),
        };
        await prepare({ ...publication, replica: target });
        if (channels.commandState(enrollmentId, ["archive.stage"]) !== "ready")
          throw pending();
        const session = channels.currentSession(enrollmentId);
        if (!session || session.aborted) throw pending();
        const lifetime = AbortSignal.any([signal, session]);
        const receipt = await channels.withService(
          enrollmentId,
          lifetime,
          async (stream, s) => {
            await pipeline(
              Readable.fromWeb(
                verifyBlobStream(
                  e.descriptor,
                  e.repository.openBlob(e.descriptor),
                ) as import("node:stream/web").ReadableStream<Uint8Array>,
              ),
              stream,
              { signal: s },
            );
          },
          (serviceId) =>
            channels.call(
              enrollmentId,
              (id) => ({ type: "archive.stage", id }),
              lifetime,
              {
                request: { request, serviceId },
                maxBytes: 128 * 1024,
                decode: receiptSchema.parse,
              },
            ),
        );
        if (
          !isDeepStrictEqual(receipt.request, request) ||
          receipt.locationRef !==
            "docker-overlay:" +
              posix.join(runtimeRoot, "replicas", replicaId, "upper")
        )
          throw pending();
        await settled({
          ...target,
          chargedBytes: receipt.chargedBytes,
          evidenceId: receipt.evidenceId,
          nativeIdentity: receipt.nativeIdentity,
        });
      } finally {
        active.delete(id);
      }
    }
    const system = find(selected.disks.systemVersionId),
      view = system.version.view;
    if (view.kind !== "system") throw pending();
    if (
      !local(system, plan, nodeId) &&
      !published.has(view.versionId) &&
      view.parentVersionIds.length
    ) {
      const { verified, layout: l } = await readArchive(view.versionId);
      if (
        l.format !== "oci" ||
        !l.ociManifest ||
        l.parents.length ||
        !isDeepStrictEqual(l.parentVersionIds, view.parentVersionIds) ||
        !system.version.platform ||
        system.version.platform.kind !== "container"
      )
        throw pending();
      const inner = l.members.find((m) => m.object.digest === l.ociManifest);
      if (!inner || inner.object.source !== "delta") throw pending();
      const image = await document(member(verified, inner.object, "manifest"));
      if (!image.config || !Array.isArray(image.layers)) throw pending();
      const configId = OciDigestSchema.parse(image.config.digest),
        architecture = system.version.platform.architecture;
      member(
        verified,
        {
          source: "delta",
          digest: configId,
          sizeBytes: count.parse(image.config.size),
        },
        "blob",
      );
      const expectedImageIds = [configId, inner.object.digest];
      if (new Set(expectedImageIds).size !== 2) throw pending();
      const replicaId = dockerStageReplicaId(
        plan,
        ownerId,
        view.versionId,
        nodeId,
        verified.proof.replicaId,
      );
      // Before any native write bind both exact possible Docker image IDs; the
      // canonical config reference is only the durable preparation identity.
      // Fence a new private reference before any pull. A retry may encounter its own
      // already-pulled manifest after losing the native or ledger acknowledgement.
      const relay = relayScope.parse({ enrollmentId, architecture });
      const previous = (await readCleanup(identity)).find(
        (e) => e.prepared.replica.replicaId === replicaId,
      );
      if (!previous) {
        const { path } = relayPath(
          relay,
          row.nativeEngineId,
          inner.object.digest,
          replicaId,
        );
        const probe = await transport.send({
          method: "GET",
          path: path + "/json",
          signal,
        });
        await probe.body?.cancel();
        if (probe.status !== 404) throw pending();
      }
      const target = {
        relayScope: relay,
        versionId: view.versionId,
        replicaId,
        sourceReplicaId: verified.proof.replicaId,
        sourceTargetRef: verified.targetRef,
        sourceProof: verified.proof,
        kind: "system" as const,
        parentVersionIds: view.parentVersionIds,
        expectedImageIds,
        locationRef: "docker-image:" + configId,
      };
      await prepare({ ...publication, replica: target });
      const native = await stageDockerSystemPin(
        transport,
        signal,
        replicaId,
        expectedImageIds,
        architecture,
        async (inspect) => {
          const endpoint = await targets.endpoint(verified.targetRef, "delta");
          return withBoundDockerRegistry(
            channels,
            enrollmentId,
            row.nativeEngineId,
            endpoint,
            inner.object.digest,
            architecture,
            replicaId,
            signal,
            async (ref, headers) => {
              await pullProgress(
                await transport.send({
                  method: "POST",
                  path: "images/create?fromImage=" + encodeURIComponent(ref),
                  ...(headers && { headers }),
                  signal,
                }),
              );
              // Read and detach the response while the operation's Registry relay
              // is still bound. Native Image IDs are validated after readback.
              return Response.json(await responseJson(await inspect(ref)));
            },
          );
        },
      );
      await settled({
        ...target,
        locationRef: "docker-image:" + native.Id,
        chargedBytes: native.Size,
        evidenceId: stableId(
          "docker-stage-proof:" + replicaId + ":" + native.Id,
        ),
        nativeIdentity: native.Id,
      });
    }
    for (const w of selected.disks.workspaces)
      await workspace(w.versionId, w.slotId);
    return read(identity);
  }
  async function cleanup({
    plan,
    row,
    nodeId,
    transport,
  }: Parameters<DockerRegistryStagePort["cleanup"]>[0]) {
    const auth = plan.cleanupAuthorization,
      claim = auth?.liveClaim;
    if (!auth || !claim || plan.executionPhase !== "cleanup") throw pending();
    const identity = plan.identity,
      signal = claim.signal;
    const entries = await readCleanup(identity);
    for (const entry of entries) {
      if (entry.cleaned) continue;
      const p = entry.prepared,
        r = p.replica;
      if (
        p.identity.allocationId !== identity.allocationId ||
        p.identity.generation !== identity.generation ||
        p.identity.installationId !== identity.installationId ||
        p.identity.runtimeIdentityId !== identity.runtimeIdentityId ||
        p.nodeId !== nodeId ||
        p.engineId !== row.nativeEngineId ||
        !plan.engineStorage ||
        p.backingPathDigest !== digest(plan.engineStorage.path)
      )
        throw pending();
      signal.throwIfAborted();
      await claim.renew();
      if (r.kind === "workspace") {
        // Use the exact request that was durably written before the native mutation,
        // even if stage ACK was lost or Registry is entirely offline.
        const request = requestSchema.parse(r.nativeRequest);
        const enrolled = await db.all<{ enrollment_id: string }>(
          `SELECT e.id enrollment_id FROM nodes n
          JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.native_id=? AND ri.backend_kind='docker'
          JOIN provider_connections c ON c.id=n.provider_connection_id AND c.runtime_identity_id=ri.id
          JOIN provider_connection_revisions cr ON cr.id=? AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
          JOIN machines m ON m.id=n.machine_id JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL
          WHERE n.id=? AND n.runtime_identity_id=?`,
          [
            row.nativeEngineId,
            row.revisionId,
            nodeId,
            identity.runtimeIdentityId,
          ],
        );
        if (enrolled.length !== 1) throw pending();
        const enrollment = enrolled[0]!.enrollment_id;
        if (
          channels.commandState(enrollment, ["archive.stage.cleanup"], true) !==
          "ready"
        )
          throw pending();
        const receipt = await channels.call(
          enrollment,
          (id) => ({ type: "archive.stage.cleanup", id }),
          signal,
          {
            request: { request },
            cleanup: true,
            maxBytes: 128 * 1024,
            decode: z
              .object({ status: z.literal("absent"), request: requestSchema })
              .strict().parse,
          },
        );
        if (!isDeepStrictEqual(receipt.request, request)) throw pending();
      } else {
        const canonical = OciDigestSchema.parse(
          r.locationRef.slice("docker-image:".length),
        );
        const expected = r.expectedImageIds ?? [canonical]; // original pre-upgrade exact intent
        if (
          r.locationRef !== "docker-image:" + canonical ||
          expected[0] !== canonical ||
          expected.some((id) => !OciDigestSchema.safeParse(id).success) ||
          (r.expectedImageIds &&
            (expected.length !== 2 ||
              new Set(expected).size !== 2 ||
              expected.some(
                (id) =>
                  !r.sourceProof.objects.some(
                    (o) => o.source === "delta" && o.digest === id,
                  ),
              )))
        )
          throw pending();
        const known = entry.receipt?.nativeIdentity;
        if (
          known &&
          (!expected.includes(known) ||
            entry.receipt?.locationRef !== "docker-image:" + known)
        )
          throw pending();
        const tag = "hitchlet-checkout-" + r.replicaId + ":captured";
        const get = () =>
          transport.send({
            method: "GET",
            path: "images/" + encodeURIComponent(tag) + "/json",
            signal,
          });
        const observed = await get();
        if (observed.status !== 404) {
          if (!observed.ok) throw pending();
          const native = z
            .object({ Id: OciDigestSchema, RepoTags: z.array(z.string()) })
            .passthrough()
            .parse(await observed.json());
          if (
            !expected.includes(native.Id) ||
            (known !== undefined && native.Id !== known) ||
            !native.RepoTags.includes(tag)
          )
            throw pending();
          // Never force-delete image IDs or prune shared parents. Remove only
          // the allocation-owned private tag; Docker retains borrowed images.
          const removed = await transport.send({
            method: "DELETE",
            path:
              "images/" + encodeURIComponent(tag) + "?force=false&noprune=true",
            signal,
          });
          if (!removed.ok && removed.status !== 404) throw pending();
          if ((await get()).status !== 404) throw pending();
        }
        // Docker 29 retains the pull-by-digest reference after deleting the private tag.
        // Derive the exact original address even if the device has since re-enrolled.
        // Legacy intents carry no proof of prior absence and cannot authorize this step.
        const scope = z
          .object({ relayScope: relayScope.optional() })
          .parse(r).relayScope;
        if (scope) {
          const manifest = expected[1];
          if (!manifest || manifest === canonical) throw pending();
          const { ref, path } = relayPath(
            scope,
            p.engineId,
            manifest,
            r.replicaId,
          );
          const inspect = () =>
            transport.send({ method: "GET", path: path + "/json", signal });
          const response = await inspect();
          if (response.status !== 404) {
            if (!response.ok) throw pending();
            const image = z
              .object({
                Id: OciDigestSchema,
                Os: z.literal("linux"),
                Architecture: z.string(),
                RepoDigests: z.array(z.string()),
              })
              .parse(await response.json());
            if (
              !expected.includes(image.Id) ||
              (known && known !== image.Id) ||
              image.Architecture !== scope.architecture ||
              !image.RepoDigests.includes(ref)
            )
              throw pending();
            signal.throwIfAborted();
            await claim.renew();
            const result = await transport.send({
              method: "DELETE",
              path: path + "?force=false&noprune=true",
              signal,
            });
            await result.body?.cancel();
            if (!result.ok && result.status !== 404) throw pending();
            const absent = await inspect();
            await absent.body?.cancel();
            if (absent.status !== 404) throw pending();
          }
        }
      }
      signal.throwIfAborted();
      await claim.renew();
      await recordCleanup({
        identity,
        cleanupOperationId: auth.cleanupOperationId,
        ownerToken: auth.ownerToken,
        replicaId: r.replicaId,
        locationRef: r.locationRef,
        evidenceId: stableId(
          JSON.stringify([
            "docker-stage-absent",
            auth.cleanupOperationId,
            r.replicaId,
            r.locationRef,
          ]),
        ),
        kind: "absent",
      });
    }
  }
  return {
    read,
    readCleanup,
    cleanup,
    stage(input) {
      const selected = input.plan.resolved.checkout;
      const frozen =
        (
          selected as
            | (typeof selected & {
                registrySources?: readonly FrozenRegistrySource[];
              })
            | undefined
        )?.registrySources ?? [];
      const refs = [...new Set(frozen.map((s) => s.targetRef))];
      return refs.length && targets.withRepositories
        ? targets.withRepositories(refs, () => runStage(input))
        : runStage(input);
    },
  };
}
