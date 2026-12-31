import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { EngineStorageRevisionSchema } from "@hitchlet/contracts/admin";
import type {
  StorageReadRequest,
  StorageReadResult,
  StorageResourceRef,
  StorageExportOptions,
  StorageContentStream,
  StorageByteRange,
} from "@hitchlet/contracts";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type { DockerEngineTransport } from "@hitchlet/provider-docker";
import type { Storage } from "@hitchlet/sqlite";
import type {
  CheckoutContentPort,
  StorageContentSource,
} from "@hitchlet/sqlite/checkout-storage";
import type { DockerSshConnections } from "./docker-connections.js";
import {
  CheckoutTarReader,
  prefixedArchive,
  streamGenerator,
  type CheckoutTarEntry,
} from "./checkout-content-tar.js";

type Replica = StorageContentSource["replicas"][number];
interface NativeReplica {
  readonly replica: Replica;
  readonly nodeId: string;
  readonly runtimeIdentityId: string;
  readonly revisionId: string;
  readonly engineId: string;
  readonly root: string;
  readonly evidenceId: string;
}
interface NativeLayer {
  readonly replicaId: string;
  readonly path: string;
  readonly evidenceId: string;
  readonly parentVersionId: string;
  readonly slotId: string;
}
interface DiskView {
  readonly native: NativeReplica;
  readonly imageId: string;
  readonly imageReplicaId: string;
  readonly layers?: readonly NativeLayer[];
  readonly blank?: string;
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const image = /^docker-image:(sha256:[a-f0-9]{64})$/u;
const safeRoot = (p: string) =>
  posix.isAbsolute(p) &&
  !/[,:\\\u0000\r\n]/u.test(p) &&
  !p.split("/").some((n) => n === "." || n === "..");
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const unavailable = (message: string) =>
  new CheckoutStorageError("storage_unavailable", message);
const unsupported = (message: string) =>
  new CheckoutStorageError("storage_content_unsupported", message);
const alias = (id: string) => "hitchlet-checkout-" + id + ":captured";

/** Native resolver rechecks the exact consumer-owned replica record and its current verified connection. */
class LocalDockerContent {
  constructor(
    private readonly db: Storage,
    private readonly connections: Pick<DockerSshConnections, "forRevision">,
  ) {}
  private async replica(
    owner: string,
    source: StorageContentSource,
    kind: "system" | "workspace",
    same?: NativeReplica,
  ): Promise<NativeReplica | undefined> {
    for (const r of source.replicas) {
      if (
        r.kind !== "local" ||
        r.version_id !== source.version.view.versionId ||
        !(kind === "system"
          ? image.test(r.location_ref)
          : r.location_ref.startsWith("docker-overlay:"))
      )
        continue;
      const e = record(JSON.parse(r.evidence_json));
      if (
        e.replicaId !== r.id ||
        e.locationRef !== r.location_ref ||
        typeof e.evidenceId !== "string" ||
        !uuid.test(e.evidenceId) ||
        typeof e.nodeId !== "string" ||
        typeof e.runtimeIdentityId !== "string" ||
        !uuid.test(r.id)
      )
        continue;
      const actual = await this.db.get<{
        node_id: string;
        runtime_identity_id: string;
        current_revision_id: string;
        native_id: string;
        engine_storage_json: string | null;
      }>(
        `SELECT n.id AS node_id,n.runtime_identity_id,c.current_revision_id,ri.native_id,ri.engine_storage_json
          FROM checkout_storage_replicas s
          JOIN nodes n ON n.id=? AND n.runtime_identity_id=? AND n.backend_kind='docker'
          JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='docker'
          JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
          JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
          WHERE s.owner_id=? AND s.id=? AND s.version_id=? AND s.kind='local' AND s.location_ref=? AND s.evidence_json=?
          AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=s.owner_id AND gc.replica_id=s.id)
          AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims gc WHERE gc.owner_id=s.owner_id AND gc.version_id=s.version_id)`,
        [
          e.nodeId,
          e.runtimeIdentityId,
          owner,
          r.id,
          r.version_id,
          r.location_ref,
          r.evidence_json,
        ],
      );
      if (!actual?.engine_storage_json) continue;
      const backing = EngineStorageRevisionSchema.safeParse(
        JSON.parse(actual.engine_storage_json),
      );
      if (
        !backing.success ||
        backing.data.kind !== "local" ||
        !backing.data.backingId ||
        !safeRoot(backing.data.path)
      )
        continue;
      const root = posix.join(
        backing.data.path,
        ".hitchlet-checkout-" + actual.runtime_identity_id,
      );
      const native = {
        replica: r,
        nodeId: actual.node_id,
        runtimeIdentityId: actual.runtime_identity_id,
        revisionId: actual.current_revision_id,
        engineId: actual.native_id,
        root,
        evidenceId: e.evidenceId,
      };
      if (
        same &&
        (same.runtimeIdentityId !== native.runtimeIdentityId ||
          same.nodeId !== native.nodeId ||
          same.revisionId !== native.revisionId ||
          same.root !== root)
      )
        continue;
      return native;
    }
  }
  async resolve(
    owner: string,
    versionId: string,
    sources: readonly StorageContentSource[],
    helper?: { versionId: string; sources: readonly StorageContentSource[] },
  ): Promise<DiskView> {
    const byId = new Map(sources.map((s) => [s.version.view.versionId, s]));
    const selected = byId.get(versionId);
    if (!selected) throw unavailable("checkout_version_unavailable");
    if (selected.version.view.kind === "system") {
      const native = await this.replica(owner, selected, "system");
      if (!native)
        throw unsupported("checkout_system_content_provider_unavailable");
      return {
        native,
        imageId: native.replica.location_ref.slice("docker-image:".length),
        imageReplicaId: native.replica.id,
      };
    }
    const head = await this.replica(owner, selected, "workspace");
    if (!head)
      throw unsupported("checkout_workspace_content_provider_unavailable");
    const layers: NativeLayer[] = [];
    const seen = new Set<string>();
    const slotId = selected.version.view.slotId;
    let current = selected;
    for (;;) {
      const v = current.version.view;
      if (
        v.kind !== "workspace" ||
        v.slotId !== slotId ||
        seen.has(v.versionId)
      )
        throw unavailable("checkout_workspace_closure_invalid");
      seen.add(v.versionId);
      if (!v.parentVersionIds.length) {
        if (!current.version.digests.every((d) => d === "blank:workspace"))
          throw unsupported("checkout_workspace_seed_unavailable");
        break;
      }
      if (v.parentVersionIds.length !== 1)
        throw unsupported("checkout_workspace_closure_not_linear");
      const r = await this.replica(owner, current, "workspace", head);
      if (!r) throw unavailable("checkout_workspace_replica_unavailable");
      const path = posix.join(head.root, "replicas", r.replica.id, "upper");
      if (r.replica.location_ref !== "docker-overlay:" + path)
        throw unavailable("checkout_workspace_replica_location_changed");
      layers.push({
        replicaId: r.replica.id,
        path,
        evidenceId: r.evidenceId,
        parentVersionId: v.parentVersionIds[0]!,
        slotId,
      });
      const parent = byId.get(v.parentVersionIds[0]!);
      if (!parent) throw unavailable("checkout_workspace_parent_missing");
      current = parent;
    }
    // The helper is a stopped container from this same consumer's exact saved system; never another tenant's image.
    if (!helper) {
      const row = await this.db.get<{
        version_id: string;
        view_json: string;
        platform_json: string;
        digests_json: string;
        charged_bytes: bigint;
      }>(
        `SELECT v.id AS version_id,v.view_json,v.platform_json,v.digests_json,v.charged_bytes
          FROM checkout_storage_checkout_disks w JOIN checkout_storage_checkout_disks s ON s.owner_id=w.owner_id AND s.checkout_id=w.checkout_id AND s.slot_key='system'
          JOIN checkout_storage_versions v ON v.owner_id=s.owner_id AND v.id=s.version_id
          JOIN checkout_storage_references ref ON ref.owner_id=s.owner_id AND ref.resource_id=s.checkout_id AND ref.kind='checkout' AND ref.released_at IS NULL
          WHERE w.owner_id=? AND w.version_id=? ORDER BY s.checkout_id LIMIT 1`,
        [owner, versionId],
      );
      if (row) {
        const replicas = await this.db.all<Replica>(
          "SELECT id,version_id,kind,location_ref,evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND version_id=?",
          [owner, row.version_id],
        );
        helper = {
          versionId: row.version_id,
          sources: [
            {
              version: {
                view: JSON.parse(row.view_json),
                platform: JSON.parse(row.platform_json),
                digests: JSON.parse(row.digests_json),
                chargedBytes: Number(row.charged_bytes),
              },
              replicas,
            },
          ],
        };
      }
    }
    const system = helper?.sources.find(
      (s) =>
        s.version.view.versionId === helper?.versionId &&
        s.version.view.kind === "system",
    );
    const nativeImage =
      system && (await this.replica(owner, system, "system", head));
    if (!nativeImage)
      throw unsupported("checkout_workspace_helper_system_unavailable");
    return {
      native: head,
      imageId: nativeImage.replica.location_ref.slice("docker-image:".length),
      imageReplicaId: nativeImage.replica.id,
      layers,
      blank: posix.join(head.root, "blank"),
    };
  }
  async open(view: DiskView): Promise<NativeCheckoutView> {
    const transport = await this.connections.forRevision(
      view.native.revisionId,
    );
    const native = new NativeCheckoutView(transport, view);
    try {
      await native.prepare();
      return native;
    } catch (error) {
      await native.close();
      throw error;
    }
  }
}

/** Read-only ephemeral stopped helper. It never attaches to or starts a consumer's old container. */
class NativeCheckoutView {
  private readonly id = randomUUID();
  private readonly name = "hitchlet-content-" + this.id;
  private readonly marker = "io.hitchlet.checkout-content";
  private readonly abort = new AbortController();
  private closing?: Promise<void>;
  constructor(
    private readonly transport: DockerEngineTransport,
    private readonly view: DiskView,
  ) {}
  private async json(
    method: string,
    path: string,
    body?: unknown,
    missing = false,
  ): Promise<Record<string, unknown> | undefined> {
    const response = await this.transport.send({
      method,
      path,
      timeoutMs: 15000,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    if (missing && response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable("checkout_native_content_operation_failed");
    }
    if (response.status === 204) {
      await response.body?.cancel();
      return {};
    }
    return record(await response.json());
  }
  async prepare() {
    const info = await this.json("GET", "info");
    if (info?.ID !== this.view.native.engineId)
      throw unavailable("checkout_native_engine_changed");
    // System replica must still be protected by its exact tag. Workspace helper has
    // already been matched to an authorized system replica and is inspected by immutable ID.
    const system = await this.json(
      "GET",
      "images/" + encodeURIComponent(alias(this.view.imageReplicaId)) + "/json",
      undefined,
      true,
    );
    if (system?.Id !== this.view.imageId)
      throw unavailable("checkout_protected_image_changed");
    const mounts: Record<string, unknown>[] = [];
    if (this.view.layers) {
      const options = {
        type: "overlay",
        device: "overlay",
        o:
          "lowerdir=" +
          [...this.view.layers.map((l) => l.path), this.view.blank!].join(":"),
      };
      const v = await this.json("POST", "volumes/create", {
        Name: this.name,
        Driver: "local",
        DriverOpts: options,
        Labels: { [this.marker]: this.id },
      });
      if (
        v?.Name !== this.name ||
        record(v.Labels)[this.marker] !== this.id ||
        Object.entries(options).some(
          ([key, value]) => record(v.Options)[key] !== value,
        )
      )
        throw unavailable("checkout_content_volume_creation_unknown");
      mounts.push({
        Type: "volume",
        Source: this.name,
        Target: "/workspace",
        ReadOnly: true,
        VolumeOptions: { NoCopy: true },
      });
      for (const layer of this.view.layers)
        mounts.push({
          Type: "bind",
          Source: posix.dirname(layer.path),
          Target: "/.__hitchlet_checkout_receipts/" + layer.replicaId,
          ReadOnly: true,
        });
    }
    // No command is ever started; network is disabled, root and mounts are read-only.
    const c = await this.json(
      "POST",
      "containers/create?name=" + encodeURIComponent(this.name),
      {
        Image: this.view.imageId,
        Cmd: ["/bin/true"],
        Labels: { [this.marker]: this.id },
        HostConfig: {
          NetworkMode: "none",
          ReadonlyRootfs: true,
          Mounts: mounts,
        },
      },
    );
    if (typeof c?.Id !== "string")
      throw unavailable("checkout_content_container_creation_unknown");
    const checked = await this.json("GET", "containers/" + this.name + "/json");
    const host = record(checked?.HostConfig);
    const observedMounts = Array.isArray(checked?.Mounts)
      ? checked.Mounts.map(record)
      : [];
    if (
      checked?.Image !== this.view.imageId ||
      record(record(checked?.Config).Labels)[this.marker] !== this.id ||
      record(checked?.State).Running !== false ||
      host.NetworkMode !== "none" ||
      host.ReadonlyRootfs !== true ||
      mounts.some(
        (mount) =>
          !observedMounts.some(
            (actual) =>
              actual.Destination === mount.Target &&
              actual.RW === false &&
              (mount.Type === "volume"
                ? actual.Name === mount.Source
                : actual.Source === mount.Source),
          ),
      )
    )
      throw unavailable("checkout_content_container_identity_changed");
    for (const layer of this.view.layers ?? []) {
      const entries = await this.archive(
        "/.__hitchlet_checkout_receipts/" + layer.replicaId + "/owner.json",
      );
      let marker: Record<string, unknown> | undefined;
      try {
        for await (const e of entries) {
          if (
            marker ||
            e.name !== "owner.json" ||
            e.type !== "0" ||
            e.size > 65536
          )
            throw unavailable("checkout_replica_receipt_invalid");
          const pieces: Uint8Array[] = [];
          for await (const data of e.data()) pieces.push(data);
          marker = record(JSON.parse(Buffer.concat(pieces).toString("utf8")));
        }
      } finally {
        await entries.return(undefined);
      }
      if (
        marker?.replicaId !== layer.replicaId ||
        marker.evidenceId !== layer.evidenceId ||
        marker.slotId !== layer.slotId ||
        marker.parentVersionId !== layer.parentVersionId
      )
        throw unavailable("checkout_replica_receipt_changed");
    }
  }
  private async archive(
    path: string,
  ): Promise<AsyncGenerator<CheckoutTarEntry>> {
    const response = await this.transport.send({
      method: "GET",
      path:
        "containers/" + this.name + "/archive?path=" + encodeURIComponent(path),
      signal: this.abort.signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw unavailable("checkout_native_archive_unavailable");
    }
    return new CheckoutTarReader(response.body).entries();
  }
  async entries(): Promise<AsyncGenerator<CheckoutTarEntry>> {
    if (this.view.layers) return this.archive("/workspace/.");
    const response = await this.transport.send({
      method: "GET",
      path: "containers/" + this.name + "/export",
      signal: this.abort.signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw unavailable("checkout_native_archive_unavailable");
    }
    return new CheckoutTarReader(response.body).entries();
  }
  async close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.abort.abort();
      // Check deterministic private label before removal, including a lost create acknowledgement.
      const c = await this.json(
        "GET",
        "containers/" + this.name + "/json",
        undefined,
        true,
      );
      if (c) {
        if (
          record(record(c.Config).Labels)[this.marker] !== this.id ||
          record(c.State).Running !== false
        )
          throw unavailable("checkout_content_cleanup_identity_changed");
        await this.json("DELETE", "containers/" + this.name + "?v=true");
        if (
          await this.json(
            "GET",
            "containers/" + this.name + "/json",
            undefined,
            true,
          )
        )
          throw unavailable("checkout_content_cleanup_unconfirmed");
      }
      if (this.view.layers) {
        const volume = await this.json(
          "GET",
          "volumes/" + this.name,
          undefined,
          true,
        );
        if (volume) {
          if (record(volume.Labels)[this.marker] !== this.id)
            throw unavailable("checkout_content_cleanup_identity_changed");
          await this.json("DELETE", "volumes/" + this.name);
          if (await this.json("GET", "volumes/" + this.name, undefined, true))
            throw unavailable("checkout_content_cleanup_unconfirmed");
        }
      }
    })());
  }
}

function resolveRange(size: number, range: StorageByteRange | undefined) {
  if (!range) return { start: 0, end: size - 1, length: size };
  if (!size)
    throw new CheckoutStorageError(
      "storage_range_not_satisfiable",
      "storage_range_not_satisfiable",
      size,
    );
  const start =
    "suffixLength" in range
      ? Math.max(0, size - range.suffixLength)
      : range.start;
  const end =
    "suffixLength" in range
      ? size - 1
      : Math.min(size - 1, range.endInclusive ?? size - 1);
  if (start >= size || end < start)
    throw new CheckoutStorageError(
      "storage_range_not_satisfiable",
      "storage_range_not_satisfiable",
      size,
    );
  return { start, end, length: end - start + 1 };
}
function cursor(name: string) {
  return Buffer.from(name, "utf8").toString("base64url");
}

/** Controller composition: only immutable owner-selected local Docker replicas are supported.
 * VM disk extraction and Registry-only copies require their real provider reader rather than guessed paths. */
export function createDockerCheckoutContent(
  db: Storage,
  connections: Pick<DockerSshConnections, "forRevision">,
): CheckoutContentPort {
  const native = new LocalDockerContent(db, connections);
  return {
    async read(owner, versionId, input, sources): Promise<StorageReadResult> {
      const view = await native.resolve(owner, versionId, sources);
      const helper = await native.open(view);
      let entries: AsyncGenerator<CheckoutTarEntry> | undefined;
      try {
        entries = await helper.entries();
        if (input.kind === "directory") {
          const at = input.path ?? "",
            prefix = at ? at + "/" : "";
          let found = !at;
          const items = new Map<
            string,
            | { kind: "directory"; name: string }
            | { kind: "file"; name: string; sizeBytes: number }
          >();
          for await (const e of entries) {
            if (e.name === at && e.type === "5") found = true;
            if (!e.name.startsWith(prefix) || e.name === at) continue;
            const rest = e.name.slice(prefix.length),
              name = rest.split("/")[0]!;
            if (!name) continue;
            if (rest.includes("/") || e.type === "5") {
              items.set(name, { kind: "directory", name });
              found = true;
            } else if (e.type === "0" || e.type === "7")
              items.set(name, { kind: "file", name, sizeBytes: e.size });
          }
          if (!found) throw new CheckoutStorageError("not_found");
          const start = input.cursor
            ? Buffer.from(input.cursor, "base64url").toString("utf8")
            : "";
          const ordered = [...items.values()]
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .filter((i) => i.name > start);
          const limit = input.limit ?? 100,
            page = ordered.slice(0, limit);
          await helper.close();
          return {
            kind: "directory",
            items: page,
            nextCursor:
              ordered.length > limit ? cursor(page.at(-1)!.name) : null,
          };
        }
        // A manual iterator is necessary: returning from for-await closes the
        // archive before the streaming response has consumed the selected file.
        for (;;) {
          const next = await entries.next();
          if (next.done) break;
          const e = next.value;
          if (e.name !== input.path) continue;
          if (e.type !== "0" && e.type !== "7")
            throw unsupported(
              "checkout_content_link_or_special_file_unsupported",
            );
          const range = resolveRange(e.size, input.range);
          const source = entries;
          const body = streamGenerator(
            (async function* () {
              let offset = 0;
              try {
                for await (const part of e.data()) {
                  const after = offset + part.length,
                    start = Math.max(0, range.start - offset),
                    end = Math.min(part.length, range.end + 1 - offset);
                  if (end > start) yield part.subarray(start, end);
                  offset = after;
                  if (offset > range.end) break;
                }
              } finally {
                await source.return(undefined);
                await helper.close();
              }
            })(),
            async () => {
              await source.return(undefined);
              await helper.close();
            },
          );
          return {
            kind: "file",
            metadata: {
              fileName: posix.basename(input.path),
              contentType: "application/octet-stream",
              acceptRanges: true,
              contentLength: range.length,
              ...(input.range && {
                contentRange: {
                  start: range.start,
                  endInclusive: range.end,
                  totalBytes: e.size,
                },
              }),
            },
            body,
          };
        }
        throw new CheckoutStorageError("not_found");
      } catch (error) {
        await entries?.return(undefined);
        await helper.close();
        throw error;
      }
    },
    async export(
      owner,
      resource,
      slots,
      options: StorageExportOptions = {},
    ): Promise<StorageContentStream> {
      if (options.range)
        throw new CheckoutStorageError("storage_range_unsupported");
      const system = slots.find((slot) => slot.slot === "system");
      // Resolve all requested disks before committing response metadata. Each is read separately
      // from its own immutable helper, never from the original returned allocation.
      const views = await Promise.all(
        slots.map(async (slot) => ({
          slot: slot.slot,
          view: await native.resolve(
            owner,
            slot.versionId,
            slot.sources,
            system,
          ),
        })),
      );
      const helpers: { slot: string; helper: NativeCheckoutView }[] = [];
      const close = async () => {
        const results = await Promise.allSettled(
          helpers.map((h) => h.helper.close()),
        );
        const errors = results.filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );
        if (errors.length)
          throw new AggregateError(
            errors.map((error) => error.reason),
            "checkout_content_cleanup_unconfirmed",
          );
      };
      try {
        for (const { slot, view } of views)
          helpers.push({ slot, helper: await native.open(view) });
      } catch (error) {
        await close();
        throw error;
      }
      const body = streamGenerator(
        (async function* () {
          try {
            for (const { slot, helper } of helpers) {
              try {
                yield* prefixedArchive(await helper.entries(), slot);
              } finally {
                await helper.close();
              }
            }
            yield new Uint8Array(1024);
          } finally {
            await close();
          }
        })(),
        close,
      );
      return {
        metadata: {
          fileName:
            (resource.kind === "version"
              ? resource.versionId
              : resource.checkoutId) + ".tar",
          contentType: "application/x-tar",
          acceptRanges: false,
        },
        body,
      };
    },
  };
}
