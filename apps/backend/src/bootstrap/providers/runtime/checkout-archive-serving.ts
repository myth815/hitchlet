import { randomUUID, createHash } from "node:crypto";
import { RegistryArchive, RegistryArchiveWorker } from "@hitchlet/images";
import {
  ArtifactRegistryError,
  registryPinTag,
  verifyReplicaClosure,
  verifyBlobStream,
  collectBytes,
  type ReplicaClosureEntry,
} from "@hitchlet/oci-client";
import {
  CapturePlanSchema,
  RegistryClosureProofSchema,
  type RegistryClosureProof,
  type RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import { SaveReceiptSchema } from "@hitchlet/contracts";
import {
  CheckoutStorageError,
  type LocalCapturedReplica,
} from "@hitchlet/resources/checkout-storage";
import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteCheckoutStorage,
  type ArchivePlanningGroup,
  type ArchiveQueueClaim,
  type ArchiveQueueTarget,
  type StorageContentSource,
} from "@hitchlet/sqlite/checkout-storage";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import { CheckoutArchiveQueue } from "../../../workflows/manage-storage/checkout-archive-queue.js";
import {
  DeviceNativeArchiveSource,
  vmDiskArchiveSelection,
  dockerImageArchiveSelection,
  dockerWorkspaceArchiveSelection,
  dockerBlankWorkspaceParentSelection,
  verifiedDockerBlankWorkspaceParent,
  type VerifiedDockerWorkspaceParent,
  type NativeArchiveSelection,
} from "./device-native-archive-source.js";
import { RegistryArchiveTransfer } from "./registry-upload-tasks.js";
import { readPreparedDockerSystemLineage } from "@hitchlet/sqlite/checkout-system-lineage";
import {
  prepareVmArchiveLineage,
  readPreparedVmArchiveLineage,
  verifyVmArchiveLineage,
  type PreparedVmArchiveLineage,
} from "@hitchlet/sqlite/checkout-vm-archive-lineage";
import type { DockerSystemLineagePort } from "./docker-system-archive-serving.js";
import type { CheckoutRegistryTargets } from "./checkout-registry-targets.js";

const unavailable = () =>
  new CheckoutStorageError("storage_unavailable", "archive_source_unconfirmed");
function targetReplicaId(
  operationId: string,
  versionId: string,
  target: string,
): string {
  const bytes = createHash("sha256")
    .update(
      JSON.stringify([
        "checkout-archive-target-v1",
        operationId,
        versionId,
        target,
      ]),
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 80;
  bytes[8] = (bytes[8]! & 63) | 128;
  const x = bytes.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
type AncestorJobs = Map<string, Promise<VerifiedDockerWorkspaceParent>>;
function sameClosure(
  a: RegistryClosureProof,
  b: RegistryClosureProof,
): boolean {
  const key = (x: RegistryClosureProof["root"]) =>
    JSON.stringify([x.source, x.digest, x.sizeBytes]);
  const refs = new Set(a.objects.map(key));
  return (
    key(a.root) === key(b.root) &&
    refs.size === b.objects.length &&
    b.objects.every((x) => refs.has(key(x)))
  );
}
/** Copy source-qualified closure in dependency order; preflight confirms all source objects before any target root publication. */
export async function copyArchiveAncestor(
  targets: CheckoutRegistryTargets,
  stop: AbortSignal,
  operationId: string,
  prior: RegistryClosureProof,
  from: string,
  to: string,
): Promise<RegistryClosureProof> {
  const entries: ReplicaClosureEntry[] = [];
  const reader = new RegistryArchive(targets.repository),
    replicaId = randomUUID();
  const checked = await verifyReplicaClosure(
    prior.root,
    (source) => targets.repository(from, source),
    prior.objects,
    (entry) => entries.push(entry),
  );
  if (!sameClosure(prior, { ...prior, objects: [...checked] }))
    throw unavailable();
  for (const entry of entries) {
    stop.throwIfAborted();
    const destination = await targets.repository(to, entry.source);
    if (entry.kind === "blob") {
      if (await destination.hasBlob(entry.descriptor)) continue;
      const source = await targets.repository(from, entry.source);
      await destination.putBlob(entry.descriptor, () =>
        verifyBlobStream(entry.descriptor, source.openBlob(entry.descriptor)),
      );
    } else await destination.pin(entry.manifest);
  }
  const proof = await reader.verifyReplica(
    operationId,
    replicaId,
    prior.root,
    to,
    prior.objects,
  );
  if (!sameClosure(prior, proof)) throw unavailable();
  return proof;
}

/** The owner ledger, not the caller, determines the retained source and original save. */
async function openSource(
  db: Storage,
  channels: DeviceChannels,
  stop: AbortSignal,
  targets: CheckoutRegistryTargets,
  ownerId: string,
  operationId: string,
  versionId: string,
  sources: readonly StorageContentSource[],
  sourceRef?: string,
  frozenTarget?: string,
  allowAncestorPublish = false,
  jobs: AncestorJobs = new Map(),
  active: ReadonlySet<string> = new Set(),
  allowedTargets?: ReadonlySet<string>,
): Promise<{
  source: DeviceNativeArchiveSource;
  target: string;
  sourceRef: string;
  systemSelection?: NativeArchiveSelection;
  vmSelection?: NativeArchiveSelection;
}> {
  if (active.has(versionId)) throw unavailable();
  const path = new Set(active).add(versionId);
  const version = sources.find((s) => s.version.view.versionId === versionId);
  if (!version) throw unavailable();
  for (const r of version.replicas) {
    if (
      r.kind !== "local" ||
      r.version_id !== versionId ||
      (sourceRef !== undefined && sourceRef !== r.id)
    )
      continue;
    const replica = JSON.parse(r.evidence_json) as LocalCapturedReplica;
    const authority = replica.releaseAuthority;
    if (
      !authority ||
      !["docker", "hyperv", "tart"].includes(authority.backendKind) ||
      replica.replicaId !== r.id ||
      replica.locationRef !== r.location_ref
    )
      continue;
    const row = await db.get<{
      plan_json: string;
      receipt_json: string;
      stop_point_id: string;
      released_at_ms: bigint;
      site_id: string;
      enrollment_id: string;
      installation_id: string;
      runtime_identity_id: string;
      native_id: string;
      node_id: string;
      revision_id: string;
    }>(
      `
      SELECT o.plan_json,o.receipt_json,f.stop_point_id,f.released_at_ms,m.site_id,e.id enrollment_id,
        i.installation_id,n.runtime_identity_id,ri.native_id,n.id node_id,c.current_revision_id revision_id
      FROM checkout_storage_replicas s
      JOIN checkout_storage_operations o ON o.owner_id=s.owner_id AND o.id=? AND o.kind='save' AND o.state='completed'
      JOIN checkout_storage_return_confirmations f ON f.owner_id=o.owner_id AND f.save_operation_id=o.id AND f.released_at_ms IS NOT NULL
      JOIN nodes n ON n.id=? AND n.runtime_identity_id=? AND n.backend_kind=?
      JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.native_id=? AND ri.backend_kind=n.backend_kind
      JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
      JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
      JOIN machines m ON m.id=n.machine_id JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL
      JOIN installations i ON i.singleton=1
      WHERE s.owner_id=? AND s.id=? AND s.version_id=? AND s.location_ref=? AND s.evidence_json=?
        AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=s.owner_id AND gc.replica_id=s.id)
          AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions gc WHERE gc.owner_id=s.owner_id AND gc.replica_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims gc WHERE gc.owner_id=s.owner_id AND gc.version_id=s.version_id)`,
      [
        authority.saveFence.operationId,
        authority.nodeId,
        authority.identity.runtimeIdentityId,
        authority.backendKind,
        authority.nativeRuntimeNamespaceId,
        ownerId,
        r.id,
        versionId,
        r.location_ref,
        r.evidence_json,
      ],
    );
    if (!row) continue;
    const plan = CapturePlanSchema.parse(JSON.parse(row.plan_json));
    const receipt = SaveReceiptSchema.parse(JSON.parse(row.receipt_json));
    if (receipt.kind !== "checkout" && receipt.kind !== "versions") continue;
    const system = receipt.system;
    const view = version.version.view;
    const evidence = {
      ownerId,
      replicaRow: r,
      version: {
        versionId,
        kind: view.kind,
        parentVersionIds: view.parentVersionIds,
        logicalBytes: view.logicalBytes,
        ...(view.kind === "workspace" && { slotId: view.slotId }),
      },
      replica,
      save: {
        ownerId,
        id: authority.saveFence.operationId,
        plan,
        receipt: {
          operationId: receipt.operationId,
          stopPointId: receipt.stopPointId,
          system: system ?? null,
          workspaces: receipt.workspaces,
        },
        returnConfirmation: {
          saveOperationId: authority.saveFence.operationId,
          stopPointId: row.stop_point_id,
          releasedAtMs: Number(row.released_at_ms),
        },
      },
    };
    const binding = {
      engineId: row.native_id,
      nodeId: row.node_id,
      nativeRuntimeNamespaceId: row.native_id,
      installationId: row.installation_id,
      runtimeIdentityId: row.runtime_identity_id,
      connectionRevisionId: row.revision_id,
    };
    const target = frozenTarget ?? targets.targetForSite(row.site_id);
    if (!target || (allowedTargets && !allowedTargets.has(target)))
      throw unavailable();
    const archive = { ownerId, operationId, sourceRef: r.id };
    if (
      authority.backendKind === "hyperv" ||
      authority.backendKind === "tart"
    ) {
      if (
        channels.commandState(row.enrollment_id, [
          "archive.describe",
          "archive.upload",
        ]) !== "ready"
      )
        throw unavailable();
      const selection = vmDiskArchiveSelection(
        archive,
        evidence,
        binding,
        authority.backendKind,
      );
      return {
        source: new DeviceNativeArchiveSource(
          channels,
          row.enrollment_id,
          stop,
          selection,
        ),
        target,
        sourceRef: r.id,
        vmSelection: selection,
      };
    }
    if (view.kind === "system") {
      const selection = dockerImageArchiveSelection(archive, evidence, binding);
      return {
        source: new DeviceNativeArchiveSource(
          channels,
          row.enrollment_id,
          stop,
          selection,
        ),
        target,
        sourceRef: r.id,
        systemSelection: selection,
      };
    }
    const parent = sources.find(
      (s) => s.version.view.versionId === view.parentVersionIds[0],
    );
    const parentView = parent?.version.view;
    const seedRow = parent?.replicas.find(
      (x) => x.kind === "local" && x.location_ref === "blank:workspace",
    );
    let retained: VerifiedDockerWorkspaceParent | undefined;
    if (parent && parentView) {
      const parentId = parentView.versionId;
      const parentRow = parent.replicas.find(
        (x) => x.kind === "registry" && x.location_ref === target,
      );
      const reader = new RegistryArchive(targets.repository);
      const asParent = (
        closure: RegistryClosureProof,
      ): VerifiedDockerWorkspaceParent => ({
        ownerId,
        versionId: parentId,
        targetRef: target,
        closure,
        ...(parentView.kind === "workspace" && { slotId: parentView.slotId }),
        ...(seedRow && { blankSeedReplicaId: seedRow.id }),
      });
      if (parentRow) {
        const closure = RegistryClosureProofSchema.parse(
          JSON.parse(parentRow.evidence_json),
        );
        const verified = await reader.verifyReplica(
          operationId,
          closure.replicaId,
          closure.root,
          target,
          closure.objects,
        );
        if (!sameClosure(closure, verified)) throw unavailable();
        retained = asParent(closure);
      } else if (allowAncestorPublish) {
        if (path.has(parentId)) throw unavailable();
        // The job is request-scoped: no other owner/operation can lend its pins.
        const jobId = JSON.stringify([ownerId, operationId, target, parentId]);
        const existing = jobs.get(jobId);
        const job =
          existing ??
          (async () => {
            stop.throwIfAborted();
            const ledger = new SQLiteCheckoutStorage(db);
            const remote = parent.replicas.find((x) => x.kind === "registry");
            if (remote) {
              // Materialize prior ancestor metadata oldest-first. A retained Registry-only
              // chain must not require its original execution node to remain enrolled.
              const move = async (
                entry: StorageContentSource,
                seen: ReadonlySet<string>,
              ): Promise<RegistryClosureProof> => {
                const id = entry.version.view.versionId;
                if (seen.has(id)) throw unavailable();
                const next = new Set(seen).add(id);
                const current = entry.replicas.find(
                  (x) => x.kind === "registry" && x.location_ref === target,
                );
                if (current) {
                  const prior = RegistryClosureProofSchema.parse(
                    JSON.parse(current.evidence_json),
                  );
                  const verified = await reader.verifyReplica(
                    operationId,
                    prior.replicaId,
                    prior.root,
                    target,
                    prior.objects,
                  );
                  if (!sameClosure(prior, verified)) throw unavailable();
                  return prior;
                }
                const original = entry.replicas.find(
                  (x) => x.kind === "registry",
                );
                if (
                  !original ||
                  (allowedTargets && !allowedTargets.has(original.location_ref))
                )
                  throw unavailable();
                const prior = RegistryClosureProofSchema.parse(
                  JSON.parse(original.evidence_json),
                );
                for (const olderId of entry.version.view.parentVersionIds) {
                  const older = sources.find(
                    (x) => x.version.view.versionId === olderId,
                  );
                  if (!older) throw unavailable();
                  const oldProof = await move(older, next);
                  if (
                    !oldProof.objects.every((o) =>
                      prior.objects.some(
                        (x) =>
                          x.source === o.source &&
                          x.digest === o.digest &&
                          x.sizeBytes === o.sizeBytes,
                      ),
                    )
                  )
                    throw unavailable();
                }
                const proof = await copyArchiveAncestor(
                  targets,
                  stop,
                  operationId,
                  prior,
                  original.location_ref,
                  target,
                );
                await ledger.registerAncestorArchiveParent(
                  ownerId,
                  operationId,
                  id,
                  original.id,
                  target,
                  proof,
                );
                return proof;
              };
              return asParent(await move(parent, path));
            }
            let native: DeviceNativeArchiveSource, ref: string;
            let seed:
              | ReturnType<typeof dockerBlankWorkspaceParentSelection>
              | undefined;
            if (seedRow && parentView.kind === "workspace") {
              seed = dockerBlankWorkspaceParentSelection(
                archive,
                evidence,
                binding,
                { ownerId, version: parentView, replicaRow: seedRow },
              );
              native = new DeviceNativeArchiveSource(
                channels,
                row.enrollment_id,
                stop,
                seed,
              );
              ref = seedRow.id;
            } else {
              const selected = await openSource(
                db,
                channels,
                stop,
                targets,
                ownerId,
                operationId,
                parentId,
                sources,
                undefined,
                target,
                true,
                jobs,
                path,
                allowedTargets,
              );
              native = selected.source;
              ref = selected.sourceRef;
            }
            const description = await native.describe();
            // Local description excludes the ancestor objects already proven on the receiving target.
            const closureObjects = [
              ...description.objects,
              ...(description.retainedParent?.objects ?? []),
            ].filter(
              (x, i, all) =>
                all.findIndex(
                  (y) => y.source === x.source && y.digest === x.digest,
                ) === i,
            );
            const newReplica = { targetRef: target, replicaId: randomUUID() };
            let proof: RegistryClosureProof;
            try {
              proof = await reader.verifyReplica(
                operationId,
                newReplica.replicaId,
                description.manifest,
                target,
                closureObjects,
              );
            } catch (error) {
              if (
                !(error instanceof ArtifactRegistryError) ||
                error.reason !== "artifact_missing"
              )
                throw error;
              const direct = new RegistryArchiveTransfer(channels, {
                resolveSource: async (op, requested) => {
                  if (op !== operationId || requested !== ref)
                    throw unavailable();
                  return native;
                },
                resolveTarget: targets.endpoint,
                registryPinTag,
              });
              await direct.transferObjects(
                operationId,
                ref,
                target,
                description.objects,
              );
              proof = await reader.verifyReplica(
                operationId,
                newReplica.replicaId,
                description.manifest,
                target,
                closureObjects,
              );
            }
            if (seed) {
              const result = verifiedDockerBlankWorkspaceParent(
                seed,
                description,
                newReplica,
                proof,
              );
              await ledger.registerBlankArchiveParent(
                ownerId,
                operationId,
                parentId,
                ref,
                target,
                proof,
              );
              return result;
            }
            await ledger.registerAncestorArchiveParent(
              ownerId,
              operationId,
              parentId,
              ref,
              target,
              proof,
            );
            return asParent(proof);
          })();
        if (!existing) jobs.set(jobId, job);
        try {
          retained = await job;
        } catch (error) {
          if (jobs.get(jobId) === job) jobs.delete(jobId);
          throw error;
        }
      }
    }
    const selection = dockerWorkspaceArchiveSelection(
      archive,
      evidence,
      binding,
      retained,
    );
    return {
      source: new DeviceNativeArchiveSource(
        channels,
        row.enrollment_id,
        stop,
        selection.selection,
        selection.retainedParent,
      ),
      target,
      sourceRef: r.id,
    };
  }
  throw unavailable();
}

/** Receiver independently confirms the actual native package format and exact logical parent identities.
 * A self-contained VM package never pretends to include the original immutable artifact digest. */
async function verifyVmPortableManifest(
  targets: CheckoutRegistryTargets,
  native: PreparedVmArchiveLineage,
  proof: RegistryClosureProof,
) {
  const repo = await targets.repository(native.targetRef, proof.root.source);
  const wrapper = await repo.manifest(registryPinTag(proof.root.digest));
  if (
    wrapper.descriptor.digest !== proof.root.digest ||
    wrapper.descriptor.size !== proof.root.sizeBytes ||
    "manifests" in wrapper.document ||
    wrapper.document.artifactType !==
      "application/vnd.hitchlet.native-replica.v1+json"
  )
    throw unavailable();
  const config = wrapper.document.config;
  if (config.size > 4 * 1024 * 1024) throw unavailable();
  const decoded = JSON.parse(
    (
      await collectBytes(
        verifyBlobStream(config, repo.openBlob(config)),
        config.size,
      )
    ).toString("utf8"),
  ) as {
    format: string;
    parents?: unknown[];
    parentVersionIds?: string[];
    members?: {
      name: string;
      offset: number;
      fileSizeBytes: number;
      object: RegistryObjectRef;
    }[];
  };
  if (
    decoded.format !== (native.backendKind === "tart" ? "raw-disk" : "vhdx") ||
    (decoded.parents?.length ?? 0) !== 0 ||
    JSON.stringify(decoded.parentVersionIds ?? []) !==
      JSON.stringify(native.parentVersionIds) ||
    !decoded.members?.length ||
    decoded.members.some(
      (m) =>
        m.offset !== 0 ||
        m.fileSizeBytes !== m.object.sizeBytes ||
        m.object.source !== "delta",
    )
  )
    throw unavailable();
  if (native.backendKind === "tart") {
    const names = decoded.members.map((m) => m.name).sort();
    if (
      native.slot.kind === "system"
        ? JSON.stringify(names) !==
          JSON.stringify(["config.json", "disk.img", "nvram.bin"])
        : names.length !== 1 ||
          !/^workspace-[0-9a-f-]{36}\.img$/u.test(names[0]!)
    )
      throw unavailable();
  }
}
export function createCheckoutArchiveServing(
  db: Storage,
  channels: DeviceChannels,
  targets: CheckoutRegistryTargets,
  report: () => void,
  concurrency = 4,
  lineage?: DockerSystemLineagePort,
) {
  const stop = new AbortController();
  const ledger = new SQLiteCheckoutStorage(db);
  const open = (
    ownerId: string,
    operationId: string,
    versionId: string,
    sources: readonly StorageContentSource[],
    sourceRef?: string,
    target?: string,
  ) =>
    openSource(
      db,
      channels,
      stop.signal,
      targets,
      ownerId,
      operationId,
      versionId,
      sources,
      sourceRef,
      target,
    );
  const planningScopes = new Map<string, ReadonlySet<string>>();
  const scopeKey = (group: ArchivePlanningGroup) =>
    JSON.stringify([group.ownerId, group.operationId]);
  const scope = async (
    group: ArchivePlanningGroup,
    execute: () => Promise<void>,
  ) => {
    const refs = new Set<string>();
    for (const v of group.versions)
      for (const source of v.sources)
        for (const r of source.replicas) {
          if (r.kind === "registry") {
            refs.add(r.location_ref);
            continue;
          }
          const origin = (JSON.parse(r.evidence_json) as LocalCapturedReplica)
            .releaseAuthority;
          if (!origin) continue;
          const site = await db.get<{ site_id: string }>(
            "SELECT m.site_id FROM nodes n JOIN machines m ON m.id=n.machine_id WHERE n.id=? AND n.runtime_identity_id=?",
            [origin.nodeId, origin.identity.runtimeIdentityId],
          );
          const target = site && targets.targetForSite(site.site_id);
          if (target) refs.add(target);
        }
    await targets.withRepositories(
      [...refs],
      async () => {
        planningScopes.set(scopeKey(group), refs);
        try {
          await execute();
        } finally {
          planningScopes.delete(scopeKey(group));
        }
      },
      ["artifact", "delta"],
    );
  };
  const planner = async (group: ArchivePlanningGroup) => {
    const jobs: AncestorJobs = new Map();
    const planned: ArchiveQueueTarget[] = [];
    for (const v of group.versions) {
      const selected = await openSource(
        db,
        channels,
        stop.signal,
        targets,
        group.ownerId,
        group.operationId,
        v.versionId,
        v.sources,
        undefined,
        undefined,
        true,
        jobs,
        new Set(),
        planningScopes.get(scopeKey(group)),
      );
      const target = selected.target;
      const description = await selected.source.describe();
      const replicaId = targetReplicaId(group.operationId, v.versionId, target);
      const version = v.sources.find(
        (s) => s.version.view.versionId === v.versionId,
      )?.version;
      if (!version) throw unavailable();
      if (selected.vmSelection) {
        const selection = selected.vmSelection.vmDisk,
          replica = selected.vmSelection.replica;
        if (!selection) throw unavailable();
        await prepareVmArchiveLineage(db, {
          ownerId: group.ownerId,
          operationId: group.operationId,
          versionId: v.versionId,
          targetReplicaId: replicaId,
          targetRef: target,
          backendKind: selection.backendKind,
          sourceReplicaId: replica.replicaId,
          sourceEvidenceId: replica.evidenceId,
          locationRef: selection.locationRef,
          authority: selection.releaseAuthority,
          slot: selection.slot,
          parentVersionIds: version.view.parentVersionIds,
          originalDigests: version.digests,
          root: description.manifest,
          objects: description.objects,
        });
      }
      if (
        selected.systemSelection &&
        version.digests.some(
          (d) =>
            !d.startsWith("local:") &&
            d !== "blank:workspace" &&
            !description.objects.some((o) => o.digest === d),
        )
      ) {
        if (!lineage) throw unavailable();
        await lineage.prepare({
          ownerId: group.ownerId,
          operationId: group.operationId,
          version,
          targetRef: target,
          targetReplicaId: replicaId,
          selection: selected.systemSelection,
          plan: description,
        });
      }
      planned.push({
        versionId: v.versionId,
        replicaId,
        locationRef: target,
        sourceRef: selected.sourceRef,
        root: description.manifest,
        objects: description.objects,
      });
    }
    return planned;
  };
  const queue = new CheckoutArchiveQueue(ledger, planner, {
    stop: stop.signal,
    scope,
  });
  const transfer = new RegistryArchiveTransfer(channels, {
    resolveSource: async (operationId, sourceRef) => {
      const selected = await ledger.archiveQueueSource(operationId, sourceRef);
      return (
        await open(
          selected.ownerId,
          operationId,
          selected.versionId,
          selected.sources,
          sourceRef,
          selected.targetRef,
        )
      ).source;
    },
    resolveTarget: targets.endpoint,
    registryPinTag,
  });
  const worker = new RegistryArchiveWorker(
    {
      claim: () => queue.claim(),
      defer: (work: ArchiveQueueClaim, error: unknown) =>
        queue.defer(work, error),
      complete: async (
        work: ArchiveQueueClaim,
        proof: RegistryClosureProof,
      ) => {
        // The lineage port acts only on a matching durable prepared record.
        const key = {
          ownerId: work.ownerId,
          operationId: work.operationId,
          versionId: work.versionId,
          targetReplicaId: work.replicaId,
          targetRef: work.targetRef,
        };
        try {
          const native = await readPreparedVmArchiveLineage(db, key);
          if (native) {
            await verifyVmPortableManifest(targets, native, proof);
            await verifyVmArchiveLineage(db, key, proof);
          }
          if (await readPreparedDockerSystemLineage(db, key)) {
            if (!lineage) throw unavailable();
            await lineage.verify({ ...key, archive: proof });
          }
        } catch (error) {
          await queue.defer(work, error);
          if (!stop.signal.aborted) report();
          return;
        }
        await queue.complete(work, proof);
      },
    },
    transfer,
    new RegistryArchive(targets.repository),
    stop.signal,
    (work, execute) =>
      targets.withRepositories([work.targetRef], execute, [
        "artifact",
        "delta",
      ]),
  );
  let running: Promise<void> | undefined;
  let dirty = false,
    automatic = false;
  function wake(auto = false) {
    if (stop.signal.aborted) return;
    dirty = true;
    automatic = automatic || auto;
    if (running) return;
    const drain = async () => {
      while (!stop.signal.aborted && (await worker.reconcile())) {}
    };
    running = (async () => {
      while (dirty && !stop.signal.aborted) {
        dirty = false;
        if (automatic) {
          automatic = false;
          try {
            for (const item of await ledger.automaticArchiveCandidates()) {
              stop.signal.throwIfAborted();
              if (
                targets.automaticForSite(item.siteId, item.kind) &&
                ["docker", "hyperv", "tart"].includes(item.backendKind) &&
                channels.commandState(item.enrollmentId, [
                  "archive.describe",
                  "archive.upload",
                ]) === "ready"
              )
                await ledger
                  .enqueueAutomaticArchive(
                    item.ownerId,
                    item.saveOperationId,
                    item.resource,
                  )
                  .catch(() => {
                    if (!stop.signal.aborted) report();
                  });
            }
          } catch {
            if (!stop.signal.aborted) report();
          }
        }
        // One shared worker coalesces matching closures; unrelated targets/owners progress independently.
        await Promise.allSettled(
          Array.from({ length: concurrency }, async () => {
            try {
              await drain();
            } catch {
              if (!stop.signal.aborted) report();
            }
          }),
        );
      }
    })().finally(() => {
      running = undefined;
      if (dirty) wake();
    });
  }
  return {
    wake,
    async close() {
      stop.abort();
      queue.close();
      await running;
    },
  };
}
