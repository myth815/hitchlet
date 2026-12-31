import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  RegistryObjectRefSchema,
  VmNativeArchiveStageSelectionSchema,
} from "@hitchlet/contracts/internal";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { Storage } from "@hitchlet/sqlite";
import type {
  SQLiteCheckoutStaging,
  StagedReplicaReceipt,
} from "@hitchlet/sqlite/checkout-staging";
import type { StorageContentSource } from "@hitchlet/sqlite/checkout-storage";
import {
  collectBytes,
  verifyBlobStream,
  registryPinTag,
} from "@hitchlet/oci-client";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import type { CheckoutRegistryTargets } from "./checkout-registry-targets.js";
import { RegistryContent } from "./registry-checkout-content.js";

type Backend = "hyperv" | "tart";
type Verified = Awaited<ReturnType<RegistryContent["verify"]>>;
const digest = (text: string) =>
  "sha256:" + createHash("sha256").update(text).digest("hex");
const pending = () => Error("VM Registry staging pending");
function stableId(text: string) {
  const b = createHash("sha256").update(text).digest().subarray(0, 16);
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
const media = "application/vnd.hitchlet.native-replica.v1+json";
const layoutSchema = z
  .object({
    schemaVersion: z.literal(1),
    format: z.enum(["raw-disk", "vhdx"]),
    parents: z.array(RegistryObjectRefSchema).default([]),
    parentVersionIds: z.array(z.uuid()),
    members: z
      .array(
        z
          .object({
            name: z.string(),
            offset: z.number().int().nonnegative(),
            fileSizeBytes: z.number().int().nonnegative(),
            object: RegistryObjectRefSchema,
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
const requestSchema = z
  .object({
    nativeRuntimeNamespaceId: z.string(),
    selection: VmNativeArchiveStageSelectionSchema,
  })
  .strict();
const receiptSchema = z
  .object({
    status: z.literal("staged"),
    request: requestSchema,
    replicaId: z.uuid(),
    locationRef: z.string(),
    chargedBytes: z.number().int().safe().nonnegative(),
    evidenceId: z.uuid(),
    nativeIdentity: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    nativeReceipt: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const cleanupSchema = z
  .object({
    status: z.literal("absent"),
    request: requestSchema,
    replicaId: z.uuid(),
    locationRef: z.string().optional(),
    evidenceId: z.string().optional(),
  })
  .strict();
async function layout(verified: Verified) {
  const root = verified.objects.find(
    (e) =>
      e.kind === "manifest" &&
      e.source === verified.root.source &&
      e.descriptor.digest === verified.root.digest,
  );
  if (!root) throw pending();
  const m = await root.repository.manifest(
    registryPinTag(root.descriptor.digest),
  );
  if (
    m.descriptor.digest !== root.descriptor.digest ||
    m.descriptor.size !== root.descriptor.size ||
    "sha256:" + createHash("sha256").update(m.bytes).digest("hex") !==
      root.descriptor.digest
  )
    throw pending();
  const manifest = JSON.parse(m.bytes.toString("utf8"));
  if (manifest.artifactType !== media || manifest.config?.mediaType !== media)
    throw pending();
  const config = verified.objects.find(
    (e) =>
      e.kind === "blob" &&
      e.source === root.source &&
      e.descriptor.digest === manifest.config.digest &&
      e.descriptor.size === manifest.config.size,
  );
  if (!config || config.descriptor.size > 4 * 1024 * 1024) throw pending();
  return layoutSchema.parse(
    JSON.parse(
      (
        await collectBytes(
          verifyBlobStream(
            config.descriptor,
            config.repository.openBlob(config.descriptor),
          ),
          config.descriptor.size,
        )
      ).toString("utf8"),
    ),
  );
}
export function createVmRegistryStaging(
  db: Storage,
  channels: DeviceChannels,
  targets: CheckoutRegistryTargets | undefined,
  ledger: SQLiteCheckoutStaging,
) {
  const reader = targets
    ? new RegistryContent(db, targets.repository)
    : undefined;
  async function binding(plan: ProvisionPlan, backend: Backend) {
    const row = await db.get<{
      node_id: string;
      native_id: string;
      enrollment_id: string;
    }>(
      `SELECT a.node_id,ri.native_id,e.id enrollment_id FROM allocations a JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
   JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=?
   JOIN provider_connections c ON c.id=n.provider_connection_id AND c.runtime_identity_id=ri.id
   JOIN provider_connection_revisions cr ON cr.id=? AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
   JOIN host_enrollments e ON e.machine_id=n.machine_id AND e.device_credential_hash IS NOT NULL AND cr.endpoint_ref='device://'||e.id
   WHERE a.id=? AND a.generation=? AND a.runtime_identity_id=?`,
      [
        backend,
        plan.identity.connectionRevisionId,
        plan.identity.allocationId,
        plan.identity.generation,
        plan.identity.runtimeIdentityId,
      ],
    );
    if (!row) throw pending();
    return row;
  }
  async function stage(
    plan: ProvisionPlan,
    backend: Backend,
    sources: readonly StorageContentSource[],
  ): Promise<readonly StagedReplicaReceipt[]> {
    const selected = plan.resolved.checkout;
    if (!selected) return [];
    const identity = plan.identity,
      prior = await ledger.readStagedReplicas(identity),
      frozen = selected.registrySources ?? [];
    if (
      !frozen.length ||
      !plan.provisionClaim ||
      plan.executionPhase === "observe" ||
      plan.executionPhase === "cleanup" ||
      plan.cleanupAuthorization
    )
      return prior;
    if (prior.length) {
      plan.provisionClaim.signal.throwIfAborted();
      await plan.provisionClaim.renew();
      await ledger.requireVmStageCapacity(identity);
    }
    const heads = [
      selected.disks.systemVersionId,
      ...selected.disks.workspaces.map((w) => w.versionId),
    ];
    if (
      frozen
        .filter((f) => heads.includes(f.versionId))
        .every((f) => prior.some((r) => r.versionId === f.versionId))
    )
      return prior;
    if (!targets || !reader) throw pending();
    const claim = plan.provisionClaim,
      backing = plan.engineStorage;
    if (!backing || backing.kind !== "local" || !backing.backingId)
      throw pending();
    const row = await binding(plan, backend),
      ownerId = selected.consumerId,
      backingPathDigest = digest(backing.path);
    const pub = {
      identity,
      ownerId,
      nodeId: row.node_id,
      engineId: row.native_id,
      revisionId: identity.connectionRevisionId,
      backingPathDigest,
    };
    await targets.withRepositories(
      [...new Set(frozen.map((f) => f.targetRef))],
      async () => {
        for (const versionId of heads) {
          const f = frozen.find((x) => x.versionId === versionId);
          if (!f || prior.some((x) => x.versionId === versionId)) continue;
          const s = sources.find((x) => x.version.view.versionId === versionId);
          if (!s) throw pending();
          const v = s.version.view,
            slot =
              v.kind === "system"
                ? { kind: "system" as const }
                : { kind: "workspace" as const, slotId: v.slotId };
          claim.signal.throwIfAborted();
          await claim.renew();
          const verified = await reader.verify(
            ownerId,
            {
              slot: v.kind === "system" ? "system" : v.slotId,
              versionId,
              sources,
            },
            f.replicaId,
          );
          if (
            verified.targetRef !== f.targetRef ||
            !isDeepStrictEqual(verified.proof, f.proof)
          )
            throw pending();
          const l = await layout(verified);
          if (
            l.parents.length ||
            l.format !== (backend === "hyperv" ? "vhdx" : "raw-disk") ||
            !isDeepStrictEqual(l.parentVersionIds, v.parentVersionIds) ||
            l.members.some(
              (m) =>
                m.offset !== 0 ||
                m.fileSizeBytes !== m.object.sizeBytes ||
                m.object.source !== "delta",
            )
          )
            throw pending();
          const entries = l.members.map((m) => {
            const entry = verified.objects.find(
              (e) =>
                e.kind === "blob" &&
                e.source === m.object.source &&
                e.descriptor.digest === m.object.digest &&
                e.descriptor.size === m.object.sizeBytes,
            );
            if (!entry) throw pending();
            return entry;
          });
          const replicaId = stableId(
            JSON.stringify([
              "vm-stage",
              ownerId,
              versionId,
              identity,
              row.node_id,
              backingPathDigest,
              f.replicaId,
            ]),
          );
          const request = requestSchema.parse({
            nativeRuntimeNamespaceId: row.native_id,
            selection: {
              identity,
              ownerId,
              versionId,
              replicaId,
              sourceReplicaId: f.replicaId,
              root: f.proof.root,
              slot,
              parentVersionIds: v.parentVersionIds,
              members: l.members.map((m) => ({
                name: m.name,
                digest: m.object.digest,
                sizeBytes: m.object.sizeBytes,
              })),
              backingPathDigest,
              format: l.format,
            },
          });
          const locationRef =
            backend === "tart"
              ? "tart-archive:" + row.native_id + ":" + replicaId
              : win32.join(
                  backing.path,
                  ".hitchlet-hyperv-registry",
                  identity.allocationId,
                  replicaId,
                  l.members.at(-1)!.name,
                );
          const prepared = {
            versionId,
            replicaId,
            sourceReplicaId: f.replicaId,
            sourceTargetRef: f.targetRef,
            sourceProof: f.proof,
            kind: v.kind,
            parentVersionIds: v.parentVersionIds,
            ...(v.kind === "workspace" && { slotId: v.slotId }),
            locationRef,
            nativeRequest: request,
            backendKind: backend,
          };
          await ledger.prepareStagedReplica({ ...pub, replica: prepared });
          if (
            channels.commandState(row.enrollment_id, ["archive.stage.vm"]) !==
            "ready"
          )
            throw pending();
          const session = channels.currentSession(row.enrollment_id);
          if (!session || session.aborted) throw pending();
          const lifetime = AbortSignal.any([claim.signal, session]);
          const receipt = await channels.withService(
            row.enrollment_id,
            lifetime,
            async (stream, signal) => {
              async function* bytes() {
                for (const e of entries) {
                  for await (const value of Readable.fromWeb(
                    verifyBlobStream(
                      e.descriptor,
                      e.repository.openBlob(e.descriptor),
                    ) as import("node:stream/web").ReadableStream<Uint8Array>,
                  ))
                    yield value;
                }
              }
              await pipeline(Readable.from(bytes()), stream, { signal });
            },
            (serviceId) =>
              channels.call(
                row.enrollment_id,
                (id) => ({ type: "archive.stage.vm", id }),
                lifetime,
                {
                  request: { request, serviceId },
                  maxBytes: 256 * 1024,
                  decode: receiptSchema.parse,
                },
              ),
          );
          if (
            !isDeepStrictEqual(receipt.request, request) ||
            receipt.replicaId !== replicaId ||
            receipt.locationRef !== locationRef
          )
            throw pending();
          claim.signal.throwIfAborted();
          await claim.renew();
          await ledger.recordStagedReplicas({
            ...pub,
            replicas: [
              {
                ...prepared,
                chargedBytes: receipt.chargedBytes,
                evidenceId: receipt.evidenceId,
                nativeIdentity: receipt.nativeIdentity,
                ...(backend === "hyperv" &&
                  receipt.nativeReceipt && {
                    nativeReceipt: receipt.nativeReceipt,
                  }),
              },
            ],
          });
        }
      },
    );
    return ledger.readStagedReplicas(identity);
  }
  async function cleanup(plan: ProvisionPlan, backend: Backend) {
    const auth = plan.cleanupAuthorization;
    if (!auth || plan.executionPhase !== "cleanup") throw pending();
    const entries = await ledger.readStageCleanup(plan.identity);
    if (!entries.some((e) => !e.cleaned)) return;
    const claim = auth.liveClaim;
    if (!claim) throw pending();
    const row = await binding(plan, backend);
    for (const entry of entries) {
      if (entry.cleaned) continue;
      const p = entry.prepared,
        r = p.replica;
      if (
        r.backendKind !== backend ||
        p.engineId !== row.native_id ||
        p.nodeId !== row.node_id ||
        !plan.engineStorage ||
        p.backingPathDigest !== digest(plan.engineStorage.path)
      )
        throw pending();
      const request = requestSchema.parse(r.nativeRequest);
      claim.signal.throwIfAborted();
      await claim.renew();
      if (
        backend === "hyperv" &&
        (await ledger.retainHyperVStageDependency({
          identity: plan.identity,
          cleanupOperationId: auth.cleanupOperationId,
          ownerToken: auth.ownerToken,
          replicaId: r.replicaId,
          locationRef: r.locationRef,
        }))
      )
        continue;
      if (
        channels.commandState(
          row.enrollment_id,
          ["archive.stage.vm.cleanup"],
          true,
        ) !== "ready"
      )
        throw pending();
      const receipt = await channels.call(
        row.enrollment_id,
        (id) => ({ type: "archive.stage.vm.cleanup", id }),
        claim.signal,
        {
          request: { request },
          cleanup: true,
          maxBytes: 128 * 1024,
          decode: cleanupSchema.parse,
        },
      );
      if (
        !isDeepStrictEqual(receipt.request, request) ||
        receipt.replicaId !== r.replicaId ||
        (receipt.locationRef && receipt.locationRef !== r.locationRef)
      )
        throw pending();
      claim.signal.throwIfAborted();
      await claim.renew();
      await ledger.recordStageCleanup({
        identity: plan.identity,
        cleanupOperationId: auth.cleanupOperationId,
        ownerToken: auth.ownerToken,
        replicaId: r.replicaId,
        locationRef: r.locationRef,
        evidenceId:
          receipt.evidenceId ??
          stableId(
            JSON.stringify([
              "vm-stage-absent",
              auth.cleanupOperationId,
              r.replicaId,
              r.locationRef,
            ]),
          ),
        kind: "absent",
      });
    }
  }
  /** Storage-owned exact continuation after original Ticket and child native replica are settled. */
  async function reclaimRetained() {
    for (const item of await ledger.pendingRetainedStageReclaims()) {
      const p = item.prepared,
        d = item.dependency,
        identity = p.identity,
        r = p.replica;
      const row = await db.get<{ enrollment_id: string }>(
        `SELECT e.id enrollment_id FROM nodes n
     JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='hyperv' AND ri.native_id=?
     JOIN provider_connections c ON c.id=n.provider_connection_id AND c.runtime_identity_id=ri.id AND c.enabled=1
     JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
     JOIN host_enrollments e ON e.machine_id=n.machine_id AND e.device_credential_hash IS NOT NULL AND cr.endpoint_ref='device://'||e.id
     JOIN installations i ON i.singleton=1 AND i.installation_id=?
     WHERE n.id=? AND n.runtime_identity_id=?`,
        [
          p.engineId,
          identity.installationId,
          p.nodeId,
          identity.runtimeIdentityId,
        ],
      );
      if (
        !row ||
        channels.commandState(
          row.enrollment_id,
          ["archive.stage.vm.cleanup"],
          true,
        ) !== "ready"
      )
        continue;
      const session = channels.currentSession(row.enrollment_id);
      if (!session || session.aborted) continue;
      const request = requestSchema.parse(r.nativeRequest);
      const receipt = await channels.call(
        row.enrollment_id,
        (id) => ({ type: "archive.stage.vm.cleanup", id }),
        session,
        {
          request: { request },
          cleanup: true,
          maxBytes: 128 * 1024,
          decode: cleanupSchema.parse,
        },
      );
      if (
        !isDeepStrictEqual(receipt.request, request) ||
        receipt.replicaId !== d.replicaId ||
        (receipt.locationRef && receipt.locationRef !== d.locationRef)
      )
        throw pending();
      await ledger.completeRetainedStageReclaim(
        item,
        receipt.evidenceId ??
          stableId(
            JSON.stringify([
              "vm-stage-dependency-absent",
              d.cleanupOperationId,
              d.replicaId,
              d.locationRef,
            ]),
          ),
      );
    }
  }
  return {
    stage,
    cleanup,
    reclaimRetained,
    readCleanup: ledger.readStageCleanup.bind(ledger),
  };
}
export type VmRegistryStaging = ReturnType<typeof createVmRegistryStaging>;
