import { createHash } from "node:crypto";
import type {
  StorageByteRange,
  StorageContentStream,
} from "@hitchlet/contracts";
import {
  RegistryClosureProofSchema,
  type RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import {
  ArtifactRegistryError,
  exportDisks,
  exportMembers,
  openDisk,
  registryPinTag,
  verifyBlobStream,
  verifyReplicaClosure,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
  type PortableDisk,
  type ReplicaClosureEntry,
} from "@hitchlet/oci-client";
import type { RegistryRepositoryResolver } from "@hitchlet/images";
import type { Storage } from "@hitchlet/sqlite";
import { vmArchiveLineageMatches } from "@hitchlet/sqlite/checkout-vm-archive-lineage";
import type { CheckoutContentPort } from "@hitchlet/sqlite/checkout-storage";
import {
  CheckoutContentSourceOffline,
  CheckoutContentPrivateRepresentation,
} from "./checkout-content-selection.js";
import { streamGenerator } from "./checkout-content-tar.js";
import { assertVerifiedDockerSystemArchiveLineage } from "./docker-system-archive-serving.js";

/** Existing configured Registry target resolver; never a caller-provided repository URL. */
export type RegistryCheckoutRepository = RegistryRepositoryResolver;
type Slot = Parameters<CheckoutContentPort["export"]>[2][number];
type ObjectEntry = Readonly<{
  source: RegistryObjectRef["source"];
  kind: "manifest" | "blob";
  descriptor: OciDescriptor;
  repository: OciContentRepository;
}>;
type Verified = Readonly<{
  slot: Slot;
  root: RegistryObjectRef;
  objects: readonly ObjectEntry[];
  raw: boolean;
  containsVhdx: boolean;
  proof: import("@hitchlet/contracts/internal").RegistryClosureProof;
  targetRef: string;
}>;
const unsupported = (reason: string) =>
  new CheckoutStorageError("storage_content_unsupported", reason);
const unavailable = (reason: string) =>
  new CheckoutStorageError("storage_unavailable", reason);
const referenceKey = (object: RegistryObjectRef) =>
  object.source + ":" + object.digest;
const descriptorRef = (
  entry: Pick<ReplicaClosureEntry, "source" | "descriptor">,
): RegistryObjectRef => ({
  source: entry.source,
  digest: entry.descriptor.digest,
  sizeBytes: entry.descriptor.size,
});
const emptyDigest =
  "sha256:" + createHash("sha256").update(Buffer.alloc(0)).digest("hex");
const rawTypes = new Set([
  "application/vnd.hitchlet.disk.snapshot.v1",
  "application/vnd.hitchlet.disk.delta.v1",
]);

/** Resolve an exact owner-retained registry replica, not an arbitrary registry object. */
export class RegistryContent {
  constructor(
    private readonly db: Storage,
    private readonly repository: RegistryCheckoutRepository,
  ) {}
  async verify(
    owner: string,
    slot: Slot,
    replicaId?: string,
  ): Promise<Verified> {
    const source = slot.sources.find(
      (s) => s.version.view.versionId === slot.versionId,
    );
    if (!source) throw unavailable("checkout_version_unavailable");
    const selected = source.replicas.find(
      (r) =>
        r.kind === "registry" &&
        r.version_id === slot.versionId &&
        (replicaId === undefined || r.id === replicaId),
    );
    if (!selected) throw unsupported("checkout_registry_replica_unavailable");
    const proof = RegistryClosureProofSchema.safeParse(
      JSON.parse(selected.evidence_json),
    );
    if (!proof.success || proof.data.replicaId !== selected.id)
      throw unavailable("checkout_registry_replica_evidence_invalid");
    const actual = await this.db.get<{ id: string; plan_json: string }>(
      `SELECT r.id,o.plan_json FROM checkout_storage_replicas r
      JOIN checkout_storage_operations o ON o.owner_id=r.owner_id AND o.id=? AND o.kind='archive' AND o.state='completed'
      WHERE r.owner_id=? AND r.id=? AND r.version_id=? AND r.kind='registry' AND r.location_ref=? AND r.evidence_json=?
      AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas g WHERE g.owner_id=r.owner_id AND g.replica_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims g WHERE g.owner_id=r.owner_id AND g.version_id=r.version_id)`,
      [
        proof.data.operationId,
        owner,
        selected.id,
        slot.versionId,
        selected.location_ref,
        selected.evidence_json,
      ],
    );
    if (!actual)
      throw unavailable("checkout_registry_replica_authority_changed");
    const plan: unknown = JSON.parse(actual.plan_json);
    if (!Array.isArray(plan))
      throw unavailable("checkout_registry_archive_plan_changed");
    const matchesPlan = (
      versionId: string,
      replicaId: string,
      targetRef: string,
      rootRef: RegistryObjectRef,
    ) =>
      plan.some((p: unknown) => {
        if (!p || typeof p !== "object") return false;
        const row = p as Record<string, unknown>,
          root = row.root as Partial<RegistryObjectRef> | undefined;
        return (
          row.versionId === versionId &&
          row.replicaId === replicaId &&
          row.locationRef === targetRef &&
          root?.source === rootRef.source &&
          root.digest === rootRef.digest &&
          root.sizeBytes === rootRef.sizeBytes
        );
      });
    if (
      !matchesPlan(
        slot.versionId,
        selected.id,
        selected.location_ref,
        proof.data.root,
      )
    ) {
      // Ancestor replicas are independently receiver-verified before a descendant's
      // immutable group plan is frozen. Authorize only through that completed
      // descendant's actual retained closure and the original Storage parent graph.
      const descendants = await this.db.all<{
        id: string;
        version_id: string;
        location_ref: string;
        evidence_json: string;
      }>(
        `WITH RECURSIVE descendants(id) AS (
        SELECT child_id FROM checkout_storage_parents WHERE owner_id=? AND parent_id=?
        UNION SELECT p.child_id FROM checkout_storage_parents p JOIN descendants d ON d.id=p.parent_id WHERE p.owner_id=?
      ) SELECT r.id,r.version_id,r.location_ref,r.evidence_json FROM checkout_storage_replicas r
      JOIN descendants d ON d.id=r.version_id
      WHERE r.owner_id=? AND r.kind='registry' AND r.location_ref=?`,
        [owner, slot.versionId, owner, owner, selected.location_ref],
      );
      const ancestor = proof.data;
      if (
        !descendants.some((row) => {
          const record = RegistryClosureProofSchema.safeParse(
            JSON.parse(row.evidence_json),
          );
          if (
            !record.success ||
            record.data.operationId !== ancestor.operationId ||
            record.data.replicaId !== row.id ||
            !matchesPlan(
              row.version_id,
              row.id,
              row.location_ref,
              record.data.root,
            )
          )
            return false;
          return ancestor.objects.every((x) =>
            record.data.objects.some(
              (y) =>
                x.source === y.source &&
                x.digest === y.digest &&
                x.sizeBytes === y.sizeBytes,
            ),
          );
        })
      )
        throw unavailable("checkout_registry_archive_plan_changed");
    }

    const repositories = new Map<
      RegistryObjectRef["source"],
      Promise<OciContentRepository>
    >();
    const repo = (kind: RegistryObjectRef["source"]) => {
      const prior = repositories.get(kind);
      if (prior) return prior;
      const next = this.repository(selected.location_ref, kind);
      repositories.set(kind, next);
      return next;
    };
    const discovered: Array<Omit<ObjectEntry, "repository">> = [];
    let raw = false,
      containsVhdx = false;
    try {
      const verified = await verifyReplicaClosure(
        proof.data.root,
        repo,
        proof.data.objects,
        (entry) => {
          // Read the native format from the already verified config, including
          // every ancestor; never fetch private payloads to build a public catalog.
          if (entry.kind === "manifest" && entry.nativeFormat === "vhdx")
            containsVhdx = true;
          // Only store descriptors; fetch manifest bytes on demand during streamed output.
          if (
            entry.kind === "manifest" &&
            entry.source === proof.data.root.source &&
            entry.descriptor.digest === proof.data.root.digest
          )
            raw = rawTypes.has(entry.manifest.document.artifactType ?? "");
          discovered.push({
            source: entry.source,
            kind: entry.kind,
            descriptor: entry.descriptor,
          });
        },
      );
      const expected = new Map(
        proof.data.objects.map((o) => [referenceKey(o), o.sizeBytes]),
      );
      if (
        verified.length !== expected.size ||
        verified.some((o) => expected.get(referenceKey(o)) !== o.sizeBytes)
      )
        throw unavailable("checkout_registry_closure_changed");
      const missingDigests = source.version.digests
        .filter((d) => !d.startsWith("local:") && d !== "blank:workspace")
        .filter((d) => !verified.some((o) => o.digest === d));
      const vmLineage = await vmArchiveLineageMatches(
        this.db,
        {
          ownerId: owner,
          versionId: slot.versionId,
          operationId: proof.data.operationId,
          targetReplicaId: selected.id,
          targetRef: selected.location_ref,
        },
        source.version,
        proof.data.root,
        verified,
        true,
      );
      if (missingDigests.length && !vmLineage) {
        // The normalized native system image has its own closed OCI root. The
        // original accepted image is verified separately, never appended as a false child.
        if (
          source.version.view.kind !== "system" ||
          source.version.platform?.kind !== "container"
        )
          throw unavailable("checkout_registry_version_closure_changed");
        const accepted = await assertVerifiedDockerSystemArchiveLineage(
          this.db,
          {
            ownerId: owner,
            versionId: slot.versionId,
            operationId: proof.data.operationId,
            targetReplicaId: selected.id,
            targetRef: selected.location_ref,
          },
          source.version,
          proof.data,
          this.repository,
        );
        if (missingDigests.some((d) => d !== accepted))
          throw unavailable("checkout_registry_version_closure_changed");
      }
      if (
        !vmLineage &&
        source.version.digests.includes("blank:workspace") &&
        !verified.some((o) => o.source === "artifact")
      )
        throw unavailable("checkout_registry_blank_parent_missing");
      const objects = await Promise.all(
        discovered.map(async (o) => ({
          ...o,
          repository: await repo(o.source),
        })),
      );
      return {
        slot,
        root: proof.data.root,
        objects,
        raw,
        containsVhdx,
        proof: proof.data,
        targetRef: selected.location_ref,
      };
    } catch (e) {
      if (e instanceof ArtifactRegistryError) {
        if (e.reason === "registry_unavailable" && e.observedUnavailable)
          throw new CheckoutContentSourceOffline(
            "checkout_registry_source_offline",
          );
        throw unavailable("checkout_registry_" + e.reason);
      }
      throw e;
    }
  }
}

async function manifest(entry: ObjectEntry): Promise<OciManifest> {
  const found = await entry.repository.manifest(
    registryPinTag(entry.descriptor.digest),
  );
  if (
    found.descriptor.digest !== entry.descriptor.digest ||
    found.descriptor.size !== entry.descriptor.size ||
    found.descriptor.mediaType !== entry.descriptor.mediaType ||
    found.bytes.length !== entry.descriptor.size ||
    "sha256:" + createHash("sha256").update(found.bytes).digest("hex") !==
      entry.descriptor.digest
  )
    throw new ArtifactRegistryError("artifact_invalid");
  return found;
}
function exactObject(
  entries: ReadonlyMap<string, ObjectEntry>,
  kind: ObjectEntry["kind"],
  digest: string,
): ObjectEntry {
  const found = entries.get(kind + ":" + digest);
  if (!found) throw new ArtifactRegistryError("artifact_invalid");
  return found;
}
/** Every digest lookup stays within the verified source-qualified closure. */
function openedDisk(verified: Verified) {
  const entries = verified.objects;
  const root = entries.find(
    (e) =>
      e.kind === "manifest" &&
      e.source === verified.root.source &&
      e.descriptor.digest === verified.root.digest,
  );
  if (!root) throw new ArtifactRegistryError("artifact_invalid");
  const byDigest = new Map(
    entries.map((e) => [e.kind + ":" + e.descriptor.digest, e]),
  );
  const readOnly: OciContentRepository = {
    async manifest(digest) {
      return manifest(exactObject(byDigest, "manifest", digest));
    },
    async hasBlob(d) {
      const e = exactObject(byDigest, "blob", d.digest);
      if (e.descriptor.size !== d.size)
        throw new ArtifactRegistryError("artifact_invalid");
      return e.repository.hasBlob(e.descriptor);
    },
    openBlob(d) {
      const e = exactObject(byDigest, "blob", d.digest);
      if (e.descriptor.size !== d.size)
        throw new ArtifactRegistryError("artifact_invalid");
      return e.repository.openBlob(e.descriptor);
    },
    async putBlob() {
      throw new ArtifactRegistryError("artifact_unsupported");
    },
    async pin() {
      throw new ArtifactRegistryError("artifact_unsupported");
    },
  };
  return openDisk(readOnly, root.descriptor);
}
function nativeName(
  entry: Pick<ObjectEntry, "source" | "kind" | "descriptor">,
): string {
  return (
    entry.source +
    "-" +
    entry.descriptor.digest.slice("sha256:".length) +
    "." +
    entry.kind
  );
}
function nativeMember(entry: ObjectEntry): PortableDisk {
  const size = entry.descriptor.size;
  if (size === 0 && entry.descriptor.digest !== emptyDigest)
    throw new ArtifactRegistryError("artifact_invalid");
  return {
    name: nativeName(entry),
    disk: {
      logicalBytes: size,
      async *read(start = 0, end = size) {
        if (start !== 0 || end !== size)
          throw new ArtifactRegistryError("artifact_unsupported");
        if (entry.kind === "manifest") {
          yield (await manifest(entry)).bytes;
          return;
        }
        const reader = verifyBlobStream(
          entry.descriptor,
          entry.repository.openBlob(entry.descriptor),
        ).getReader();
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) return;
            yield next.value;
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      },
    },
  };
}
function nativeArchive(verified: readonly Verified[]) {
  const entries = new Map<string, ObjectEntry>();
  for (const slot of verified)
    for (const e of slot.objects) {
      const name = nativeName(e),
        prior = entries.get(name);
      if (prior && prior.descriptor.size !== e.descriptor.size)
        throw new ArtifactRegistryError("artifact_invalid");
      if (!prior) entries.set(name, e);
    }
  const catalog = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      representation: "hitchlet-retained-native-closure",
      slots: verified.map((v) => ({
        slot: v.slot.slot,
        versionId: v.slot.versionId,
        root: v.root,
        objects: v.objects.map((e) => ({
          name: nativeName(e),
          kind: e.kind,
          ...descriptorRef(e),
          mediaType: e.descriptor.mediaType,
        })),
      })),
    }),
  );
  const metadata: PortableDisk = {
    name: "hitchlet-storage.json",
    disk: {
      logicalBytes: catalog.length,
      async *read(start = 0, end = catalog.length) {
        yield catalog.subarray(start, end);
      },
    },
  };
  return exportMembers([
    metadata,
    ...[...entries.values()]
      .sort((a, b) => nativeName(a).localeCompare(nativeName(b)))
      .map(nativeMember),
  ]);
}
function rangeOf(size: number, range?: StorageByteRange) {
  if (!range) return { start: 0, end: size };
  const start =
    "suffixLength" in range
      ? Math.max(0, size - range.suffixLength)
      : range.start;
  const end =
    "suffixLength" in range
      ? size
      : range.endInclusive === undefined
        ? size
        : Math.min(size - 1, range.endInclusive) + 1;
  if (start >= size || end <= start)
    throw new CheckoutStorageError(
      "storage_range_not_satisfiable",
      "storage_range_not_satisfiable",
      size,
    );
  return { start, end };
}

/** Content exported from retained Registry replicas without creating a new VM or exposing a provider path. */
export function createRegistryCheckoutContent(
  db: Storage,
  repository: RegistryCheckoutRepository,
  acquire?: (
    targetRefs: readonly string[],
    kinds?: readonly RegistryObjectRef["source"][],
  ) => Promise<() => void>,
): CheckoutContentPort {
  const storage = new RegistryContent(db, repository);
  return {
    async read() {
      throw unsupported("checkout_registry_guest_filesystem_unsupported");
    },
    async export(
      owner,
      resource,
      slots,
      options,
    ): Promise<StorageContentStream> {
      const choices = slots.map((slot) => {
        const source = slot.sources.find(
          (s) => s.version.view.versionId === slot.versionId,
        );
        if (!source) throw unavailable("checkout_version_unavailable");
        const rows = source.replicas.filter(
          (r) => r.kind === "registry" && r.version_id === slot.versionId,
        );
        if (!rows.length)
          throw unsupported("checkout_registry_replica_unavailable");
        return { slot, source, rows, index: 0 };
      });
      const isOffline = (error: unknown) =>
        error instanceof CheckoutContentSourceOffline ||
        (error instanceof ArtifactRegistryError &&
          error.reason === "registry_unavailable" &&
          error.observedUnavailable);
      function verifiedOrAdvance<T>(
        results: PromiseSettledResult<T>[],
      ): T[] | undefined {
        const failed = results.flatMap((r, i) =>
          r.status === "rejected" ? [{ i, error: r.reason }] : [],
        );
        // An authority, corruption or unknown-custody failure on any selected
        // slot still stops the complete export, even if another site is offline.
        const hard = failed.find((r) => !isOffline(r.error));
        if (hard) throw hard.error;
        if (!failed.length)
          return results.map((r) => (r as PromiseFulfilledResult<T>).value);
        if (
          failed.some(
            ({ i }) => choices[i]!.index + 1 >= choices[i]!.rows.length,
          )
        )
          throw new CheckoutContentSourceOffline(
            "checkout_registry_source_offline",
          );
        for (const { i } of failed) choices[i]!.index++;
        return undefined;
      }
      // Reserve all selected physical repositories as one shared lane. Acquiring
      // them incrementally while holding another can deadlock against a queued
      // exclusive reclaim. An alternate attempt releases the whole old lane.
      for (;;) {
        const targets: string[] = [],
          kinds = new Set<RegistryObjectRef["source"]>();
        for (const choice of choices) {
          const row = choice.rows[choice.index]!;
          targets.push(row.location_ref);
          const proof = RegistryClosureProofSchema.safeParse(
            JSON.parse(row.evidence_json),
          );
          if (!proof.success || proof.data.replicaId !== row.id)
            throw unavailable("checkout_registry_replica_evidence_invalid");
          for (const o of proof.data.objects) kinds.add(o.source);
          if (choice.source.version.view.kind === "system")
            kinds.add("artifact");
        }
        const release = acquire ? await acquire(targets, [...kinds]) : () => {};
        let handed = false;
        try {
          // Wait for every verifier to end before releasing its physical lane.
          const verified = verifiedOrAdvance(
            await Promise.allSettled(
              choices.map((c) =>
                storage.verify(owner, c.slot, c.rows[c.index]!.id),
              ),
            ),
          );
          if (!verified) continue;
          // A VHDX differencing locator may embed private absolute/relative host
          // paths and native identifiers in the original bytes. Renaming TAR
          // entries or editing the OCI config would not make that exact closure
          // portable and safe. This affects only consumer export; internal
          // immutable restore verification and local guest file access remain intact.
          if (verified.some((v) => v.containsVhdx))
            throw new CheckoutContentPrivateRepresentation(
              "checkout_vhdx_portable_export_unsupported",
            );
          const raw = verified.every((v) => v.raw);
          if (!raw && options?.range)
            throw new CheckoutStorageError(
              "storage_range_unsupported",
              "checkout_native_archive_range_unsupported",
            );
          let archive;
          if (raw) {
            const disks = verifiedOrAdvance(
              await Promise.allSettled(
                verified.map(async (v) => {
                  const disk = await openedDisk(v),
                    expected = v.slot.sources.find(
                      (s) => s.version.view.versionId === v.slot.versionId,
                    )?.version.view.logicalBytes;
                  if (expected !== disk.logicalBytes)
                    throw unavailable(
                      "checkout_registry_disk_geometry_changed",
                    );
                  return {
                    name: v.slot.slot
                      ? v.slot.slot.replaceAll("/", "-") + ".raw"
                      : "disk.raw",
                    disk,
                  };
                }),
              ),
            );
            if (!disks) continue;
            archive = exportDisks(disks);
          } else archive = nativeArchive(verified);
          const { start, end } = rangeOf(archive.sizeBytes, options?.range);
          const name =
            (resource.kind === "version"
              ? resource.versionId
              : resource.checkoutId) +
            (raw ? "-retained-disks.tar" : "-retained-native.tar");
          const result: StorageContentStream = {
            metadata: {
              fileName: name,
              contentType: "application/x-tar",
              representation: raw ? "raw-disks" : "native-closure",
              acceptRanges: raw,
              contentLength: end - start,
              ...(options?.range && {
                contentRange: {
                  start,
                  endInclusive: end - 1,
                  totalBytes: archive.sizeBytes,
                },
              }),
            },
            body: heldRegistryBody(
              streamGenerator(
                (async function* () {
                  yield* archive.read(start, end);
                })(),
              ),
              release,
            ),
          };
          handed = true;
          return result;
        } finally {
          if (!handed) release();
        }
      }
    },
  };
}

/** Keep source repository ownership until the actual stream ends or is cancelled, even before first pull. */
export function heldRegistryBody(
  body: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    reader.releaseLock();
    release();
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          finish();
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });
}
