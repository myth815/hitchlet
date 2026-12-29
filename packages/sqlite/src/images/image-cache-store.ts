import { hostAvailableSql } from "../inventory/host-power.js";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import { sqliteCurrentTimeMs } from "../execution/index.js";
import { localImageEvictionBlockedSql } from "./cache-eviction-references.js";
import { randomUUID } from "node:crypto";
import type {
  ClaimedImageCacheOperation,
  ImageCacheDiagnostic,
  ImageCacheOperationKind,
  ImageCacheOperationReceipt,
  ImageCacheOperationStore,
} from "@hitchlet/images";
import type {
  HyperVTemplateTarget,
  ImageCacheReadStore,
  ImageCacheTarget,
} from "@hitchlet/inventory";
export type {
  ClaimedImageCacheOperation,
  ImageCacheDiagnostic,
  ImageCacheOperationKind,
  ImageCacheOperationReceipt,
} from "@hitchlet/images";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { parseJson, type Row } from "../admin-row-values.js";

const evictionScope = {
  nodeId: "cache.node_id",
  artifactId: "cache.image_artifact_id",
  digest: "artifact.content_digest",
};

/** A cache must remain the reserved, unpinned reference while delete is authorized. */
const reservedEvictionSql = `cache.desired_state='absent' AND cache.observed_state='evicting'
    AND cache.digest_verified_at_ms IS NOT NULL AND cache.local_ref=artifact.content_digest
    AND (cache.pinned_until_ms IS NULL OR cache.pinned_until_ms<=max(?, ${sqliteCurrentTimeMs}))`;

// A Controller restart must honor the previous claimant until the durable lease expires.
const unexpiredEngineClaim = (operation: string, clock: string): string => `
  EXISTS (
    SELECT 1 FROM operations running
    LEFT JOIN runtime_identities active ON active.id=running.runtime_identity_id
    LEFT JOIN runtime_identities target ON target.id=${operation}.runtime_identity_id
    WHERE running.id<>${operation}.id AND running.kind IN ('image-cache.pull','image-cache.evict')
      AND running.state='running' AND running.locked_until_ms>${clock}
      AND COALESCE(active.native_id,running.runtime_identity_id,running.node_id)=
        COALESCE(target.native_id,${operation}.runtime_identity_id,${operation}.node_id)
  )`;

const currentCacheOwner = `id=? AND state='running' AND owner_token=?
  AND locked_until_ms>max(?, ${sqliteCurrentTimeMs})
  AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`;
const confirmedCacheDelete = `(COALESCE(json_extract(result_json,'$.deleteAttempted'),0)=0
  OR COALESCE(json_extract(result_json,'$.deleteConfirmed'),0)=1)`;

const DIAGNOSTICS = new Set<ImageCacheDiagnostic>([
  "runtime_identity_mismatch",
  "connection_revision_unavailable",
  "capacity_unverified",
  "artifact_verification_failed",
  "engine_unavailable",
  "image_in_use",
  "cache_referenced",
  "operation_superseded",
  "provider_error",
]);

function safeInteger(value: unknown): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number))
    throw new RangeError("Unsafe cache operation integer");
  return number;
}

function nullableInteger(value: unknown): number | null {
  return value === null || value === undefined ? null : safeInteger(value);
}

function diagnostic(value: unknown): ImageCacheDiagnostic | null {
  if (typeof value !== "string") return null;
  return DIAGNOSTICS.has(value as ImageCacheDiagnostic)
    ? (value as ImageCacheDiagnostic)
    : null;
}

/** Durable, narrow SQL boundary for image-cache operations and their receipts. */
export class SQLiteImageCacheStore
  implements ImageCacheOperationStore, ImageCacheReadStore
{
  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
    private readonly leaseMs = 360_000,
  ) {}

  /** Reads the local VM export and its bound namespace without creating a Docker cache entry. */
  async hyperVTemplate(
    input: ImageCacheTarget,
  ): Promise<HyperVTemplateTarget | undefined> {
    const row = await this.db.get<Row>(
      `SELECT ri.native_id AS nativeRuntimeNamespaceId, a.artifact_ref AS artifactRef,
              a.content_digest AS digest, a.architecture, a.guest_os AS guestOs,
              n.config_json, ri.id AS runtimeIdentityId, cr.id AS connectionRevisionId,
              (SELECT installation_id FROM installations WHERE singleton=1) AS installationId
       FROM nodes n
       JOIN machines m ON m.id=n.machine_id AND m.admission='enabled'
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='hyperv'
       JOIN provider_connections pc ON pc.id=n.provider_connection_id
         AND pc.runtime_identity_id=ri.id AND pc.enabled=1
       JOIN provider_connection_revisions cr ON cr.id=pc.current_revision_id
         AND cr.verified_runtime_identity_id=ri.id
       JOIN image_artifacts a ON a.id=? AND a.backend_kind=n.backend_kind
       WHERE n.id=? AND n.backend_kind='hyperv' AND n.admission='enabled'`,
      [input.artifactId, input.nodeId],
    );
    if (!row) return undefined;
    if (typeof row.config_json !== "string")
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Hyper-V runtime configuration missing",
      );
    return {
      nativeRuntimeNamespaceId: String(row.nativeRuntimeNamespaceId),
      artifactRef: String(row.artifactRef),
      digest: String(row.digest),
      architecture: String(row.architecture),
      guestOs: String(row.guestOs),
      runtime: {
        nodeId: input.nodeId,
        runtimeIdentityId: String(row.runtimeIdentityId),
        connectionRevisionId: String(row.connectionRevisionId),
        installationId: String(row.installationId),
        config: parseJson(row.config_json),
      },
    };
  }

  async operationReceipt(
    nodeId: string,
    operationId: string,
  ): Promise<ImageCacheOperationReceipt | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT o.id,o.node_id,o.image_artifact_id,o.kind,o.state,o.attempt_count,o.next_check_at_ms,
              json_extract(o.result_json,'$.diagnostic') AS diagnostic,
              c.desired_state,c.observed_state,c.local_ref,c.size_mib,c.digest_verified_at_ms,c.pinned_until_ms
       FROM operations o LEFT JOIN image_caches c
         ON c.node_id=o.node_id AND c.image_artifact_id=o.image_artifact_id
       WHERE o.id=? AND o.node_id=? AND o.kind IN ('image-cache.pull','image-cache.evict')`,
      [operationId, nodeId],
    );
    if (!row) return undefined;
    const kind = String(row.kind);
    if (kind !== "image-cache.pull" && kind !== "image-cache.evict")
      return undefined;
    const observed = row.observed_state;
    return {
      operationId: String(row.id),
      nodeId: String(row.node_id),
      artifactId: String(row.image_artifact_id),
      kind,
      state: String(row.state) as ImageCacheOperationReceipt["state"],
      attemptCount: safeInteger(row.attempt_count),
      nextCheckAtMs: safeInteger(row.next_check_at_ms),
      cache:
        row.desired_state === null || row.desired_state === undefined
          ? null
          : {
              desiredState: String(row.desired_state) as "present" | "absent",
              observedState: String(
                observed,
              ) as ImageCacheOperationReceipt["cache"] extends infer C
                ? C extends { observedState: infer S }
                  ? S
                  : never
                : never,
              localRef:
                typeof row.local_ref === "string" ? row.local_ref : null,
              sizeMiB: nullableInteger(row.size_mib),
              digestVerifiedAtMs: nullableInteger(row.digest_verified_at_ms),
              pinnedUntilMs: nullableInteger(row.pinned_until_ms),
            },
      diagnostic: diagnostic(row.diagnostic),
    };
  }

  async claimDue(
    limit = 16,
    onePerEngine = false,
    occupiedEngines: readonly string[] = [],
  ): Promise<readonly ClaimedImageCacheOperation[]> {
    const now = this.now();
    const due = await this.db.all<Record<string, unknown>>(
      `WITH ranked AS (
         SELECT o.id,o.next_check_at_ms,o.created_at_ms,
           ROW_NUMBER() OVER (
             PARTITION BY COALESCE(r.native_id,o.runtime_identity_id,o.node_id)
             ORDER BY o.next_check_at_ms,o.created_at_ms,o.id
           ) AS engine_position
         FROM operations o LEFT JOIN runtime_identities r ON r.id=o.runtime_identity_id
         WHERE o.kind IN ('image-cache.pull','image-cache.evict')
           AND ((o.state IN ('planned','unknown') AND o.next_check_at_ms<=?)
             OR (o.state='running' AND o.locked_until_ms<=?))
           AND o.controller_epoch<=(SELECT controller_epoch FROM installations WHERE singleton=1)
           AND (?=0 OR NOT ${unexpiredEngineClaim("o", "?")})
           AND NOT EXISTS (
             SELECT 1 FROM json_each(?) busy
             WHERE busy.value=COALESCE(r.native_id,o.runtime_identity_id,o.node_id)
           )
       )
       SELECT id FROM ranked WHERE (?=0 OR engine_position=1)
       ORDER BY next_check_at_ms,created_at_ms,id LIMIT ?`,
      [
        now,
        now,
        onePerEngine ? 1 : 0,
        now,
        JSON.stringify(occupiedEngines),
        onePerEngine ? 1 : 0,
        Math.max(1, Math.min(limit, 64)),
      ],
    );
    const candidates = due.map(({ id }) => ({
      id: String(id),
      ownerToken: randomUUID(),
    }));
    if (!candidates.length) return [];
    // A failed claim or readback rolls back the whole dispatch batch. No Engine
    // can be left locked by a claim that was never returned to the worker.
    const results = await this.db.batchTransaction(
      candidates.flatMap(({ id, ownerToken }) => [
        {
          kind: "run" as const,
          sql: `WITH claim_clock(now_ms) AS MATERIALIZED (SELECT max(?, ${sqliteCurrentTimeMs}))
         UPDATE operations AS candidate SET state='running',owner_token=?,locked_until_ms=(SELECT now_ms FROM claim_clock)+?,attempt_count=attempt_count+1,
              controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1),
              version=version+1,updated_at_ms=(SELECT now_ms FROM claim_clock)
         WHERE id=? AND kind IN ('image-cache.pull','image-cache.evict')
           AND controller_epoch<=(SELECT controller_epoch FROM installations WHERE singleton=1)
           AND (?=0 OR NOT ${unexpiredEngineClaim("candidate", "(SELECT now_ms FROM claim_clock)")})
           AND ((state IN ('planned','unknown') AND next_check_at_ms<=(SELECT now_ms FROM claim_clock))
             OR (state='running' AND locked_until_ms<=(SELECT now_ms FROM claim_clock)))`,
          params: [now, ownerToken, this.leaseMs, id, onePerEngine ? 1 : 0],
        },
        {
          kind: "get" as const,
          sql: `SELECT o.id,o.node_id,o.image_artifact_id,o.kind,o.owner_token,o.version,o.attempt_count,o.controller_epoch,
                o.runtime_identity_id,o.connection_revision_id,ri.native_id,
                r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,r.config_json,
                a.artifact_ref,a.content_digest,a.architecture,c.size_mib,
                COALESCE(json_extract(o.result_json,'$.deleteAttempted'),0) AS delete_attempted,
                COALESCE(json_extract(o.result_json,'$.deleteConfirmed'),0) AS delete_confirmed,
                json_extract(o.result_json,'$.deleteImageId') AS delete_image_id
         FROM operations o
         JOIN runtime_identities ri ON ri.id=o.runtime_identity_id AND ri.backend_kind='docker'
         JOIN provider_connection_revisions r ON r.id=o.connection_revision_id
           AND r.verified_runtime_identity_id=o.runtime_identity_id
         JOIN image_artifacts a ON a.id=o.image_artifact_id AND a.backend_kind='docker'
         LEFT JOIN image_caches c ON c.node_id=o.node_id AND c.image_artifact_id=o.image_artifact_id
         WHERE o.id=? AND o.state='running' AND o.owner_token=? AND o.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
          params: [id, ownerToken],
        },
      ]),
    );
    const claimed: ClaimedImageCacheOperation[] = [];
    let handlingId: string | undefined;
    try {
      for (const [index, candidate] of candidates.entries()) {
        const { id, ownerToken } = candidate;
        handlingId = id;
        const [result, row] = results.slice(index * 2, index * 2 + 2) as [
          { changes: bigint },
          Record<string, unknown> | undefined,
        ];
        if (result.changes !== 1n) continue;
        if (!row) {
          await this.finish(
            id,
            ownerToken,
            "unknown",
            "connection_revision_unavailable",
          );
          continue;
        }
        try {
          const config: unknown = JSON.parse(String(row.config_json));
          if (!config || typeof config !== "object" || Array.isArray(config))
            throw new Error();
          const architecture = String(row.architecture);
          if (architecture !== "amd64" && architecture !== "arm64")
            throw new Error();
          claimed.push({
            operationId: String(row.id),
            nodeId: String(row.node_id),
            artifactId: String(row.image_artifact_id),
            kind: String(row.kind) as ImageCacheOperationKind,
            ownerToken,
            version: safeInteger(row.version),
            attemptCount: safeInteger(row.attempt_count),
            controllerEpoch: safeInteger(row.controller_epoch),
            runtimeIdentityId: String(row.runtime_identity_id),
            nativeEngineId: String(row.native_id),
            connectionRevisionId: String(row.connection_revision_id),
            endpointRef: String(row.endpoint_ref),
            providerEndpointId: String(row.provider_endpoint_id),
            secretVersionRef:
              typeof row.secret_version_ref === "string"
                ? row.secret_version_ref
                : null,
            connectionConfig: config as Record<string, unknown>,
            artifactRef: String(row.artifact_ref),
            digest: String(row.content_digest),
            architecture,
            sizeMiB: nullableInteger(row.size_mib),
            deleteAttempted: Number(row.delete_attempted) === 1,
            deleteConfirmed: Number(row.delete_confirmed) === 1,
            deleteImageId:
              typeof row.delete_image_id === "string"
                ? row.delete_image_id
                : null,
          });
        } catch {
          await this.finish(
            id,
            ownerToken,
            "failed",
            "artifact_verification_failed",
          );
        }
      }
    } catch (error: unknown) {
      // A rejected record can fail while writing its own diagnostic. Release
      // the other claims since none has left this method for native execution.
      try {
        await this.releaseUndispatchedClaims(
          candidates.filter(({ id }) => id !== handlingId),
        );
      } catch (releaseError: unknown) {
        throw new AggregateError(
          [error, releaseError],
          "Image cache claims could not be handed off or released",
        );
      }
      throw error;
    }
    return claimed;
  }

  /** Makes undispatched peers immediately eligible without touching a new owner. */
  private async releaseUndispatchedClaims(
    candidates: readonly { id: string; ownerToken: string }[],
  ): Promise<void> {
    if (!candidates.length) return;
    const now = this.now();
    await this.db.batchTransaction(
      candidates.map(({ id, ownerToken }) => ({
        kind: "run" as const,
        sql: `UPDATE operations SET state='unknown',owner_token=NULL,locked_until_ms=NULL,
          version=version+1,updated_at_ms=MAX(?,${sqliteCurrentTimeMs})
          WHERE id=? AND owner_token=? AND state='running'
            AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
        params: [now, id, ownerToken],
      })),
    );
  }

  async assertCurrent(op: ClaimedImageCacheOperation): Promise<boolean> {
    const now = this.now();
    const renewed = await this.db.run(
      `WITH claim_clock(now_ms) AS MATERIALIZED (SELECT max(?, ${sqliteCurrentTimeMs}))
       UPDATE operations SET locked_until_ms=(SELECT now_ms FROM claim_clock)+?
        WHERE id=? AND node_id=? AND runtime_identity_id=? AND connection_revision_id=?
         AND image_artifact_id=? AND kind=? AND state='running' AND owner_token=? AND version=?
         AND locked_until_ms>(SELECT now_ms FROM claim_clock) AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
         AND EXISTS(SELECT 1 FROM image_artifacts a WHERE a.id=operations.image_artifact_id AND a.content_digest=?)`,
      [
        now,
        this.leaseMs,
        op.operationId,
        op.nodeId,
        op.runtimeIdentityId,
        op.connectionRevisionId,
        op.artifactId,
        op.kind,
        op.ownerToken,
        op.version,
        op.digest,
      ],
    );
    return renewed.changes === 1n;
  }

  async pullAllowed(op: ClaimedImageCacheOperation): Promise<boolean> {
    const now = this.now();
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT 1 AS allowed FROM operations o JOIN nodes n ON n.id=o.node_id
       JOIN machines m ON m.id=n.machine_id JOIN provider_connections pc ON pc.id=n.provider_connection_id
       WHERE o.id=? AND o.state='running' AND o.owner_token=? AND o.version=?
         AND n.admission='enabled' AND n.observed_health='healthy' AND n.observed_at_ms<=? AND n.observed_at_ms+${NODE_OBSERVATION_MAX_AGE_MS}>?
         AND m.admission='enabled' AND ${hostAvailableSql("m")} AND m.source='local' AND pc.enabled=1
         AND o.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
         AND EXISTS(SELECT 1 FROM system_maintenance WHERE paused=0 AND disk_state='healthy' AND recovery_json IS NULL)`,
      [op.operationId, op.ownerToken, op.version, now, now],
    );
    return !!row;
  }

  async evictionBlock(
    op: ClaimedImageCacheOperation,
  ): Promise<"cache_referenced" | "image_in_use" | undefined> {
    const available = await this.db.get<{ ready: bigint }>(
      `SELECT 1 AS ready FROM image_caches cache JOIN image_artifacts artifact ON artifact.id=cache.image_artifact_id
        WHERE cache.node_id=? AND cache.image_artifact_id=? AND artifact.content_digest=?
          AND ${reservedEvictionSql} AND NOT ${localImageEvictionBlockedSql(evictionScope)}`,
      [op.nodeId, op.artifactId, op.digest, this.now()],
    );
    return available ? undefined : "cache_referenced";
  }

  /**
   * Lists unpinned cached artifacts eligible for disk-pressure eviction review.
   * @param nodeId - Node under storage pressure.
   * @param now - Controller time used to verify the image pin deadline.
   * @returns Candidate artifact identities in least-recent-use order.
   */
  async evictionCandidates(
    nodeId: string,
    now: number,
  ): Promise<readonly string[]> {
    const rows = await this.db.all<{ image_artifact_id: string }>(
      "SELECT c.image_artifact_id FROM image_caches c JOIN image_artifacts artifact ON artifact.id=c.image_artifact_id WHERE c.node_id=? AND c.observed_state='ready' AND (c.pinned_until_ms IS NULL OR c.pinned_until_ms<=?) ORDER BY COALESCE((SELECT max(a.updated_at_ms) FROM allocations a JOIN image_artifacts used ON used.id=a.image_artifact_id WHERE a.node_id=c.node_id AND used.content_digest=artifact.content_digest),c.digest_verified_at_ms,0) LIMIT 8",
      [nodeId, now],
    );
    return rows.map((row) => row.image_artifact_id);
  }

  async recordReady(
    op: ClaimedImageCacheOperation,
    localRef: string,
    sizeMiB: number,
  ): Promise<boolean> {
    if (!Number.isSafeInteger(sizeMiB) || sizeMiB < 0 || localRef !== op.digest)
      return false;
    const now = this.now();
    return this.writeCacheReceipt(
      [
        {
          kind: "run",
          sql: `UPDATE image_caches SET desired_state='present',observed_state='ready',local_ref=?,size_mib=?,digest_verified_at_ms=?,last_error_json=NULL
                WHERE node_id=? AND image_artifact_id=? AND EXISTS(SELECT 1 FROM operations o WHERE ${currentCacheOwner} AND version=?)`,
          params: [
            localRef,
            sizeMiB,
            now,
            op.nodeId,
            op.artifactId,
            op.operationId,
            op.ownerToken,
            now,
            op.version,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE operations SET state='succeeded',result_json=json_object('verifiedDigest',?,'sizeMiB',?),owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
                WHERE ${currentCacheOwner} AND version=?`,
          params: [
            op.digest,
            sizeMiB,
            now,
            op.operationId,
            op.ownerToken,
            now,
            op.version,
          ],
          expectChanges: 1,
        },
      ],
      () => this.currentCacheReceipt(op, now, false),
    );
  }

  async recordAbsent(op: ClaimedImageCacheOperation): Promise<boolean> {
    const now = this.now();
    return this.writeCacheReceipt(
      [
        {
          kind: "run",
          sql: `UPDATE image_caches SET desired_state='absent',observed_state='missing',local_ref=NULL,size_mib=NULL,digest_verified_at_ms=NULL,last_error_json=NULL
                WHERE node_id=? AND image_artifact_id=? AND observed_state='evicting'
                  AND EXISTS(SELECT 1 FROM operations o WHERE ${currentCacheOwner} AND version=?)`,
          params: [
            op.nodeId,
            op.artifactId,
            op.operationId,
            op.ownerToken,
            now,
            op.version,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE operations SET state='succeeded',result_json=json_object('removedDigest',?),owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
                WHERE ${currentCacheOwner} AND version=? AND ${confirmedCacheDelete}`,
          params: [
            op.digest,
            now,
            op.operationId,
            op.ownerToken,
            now,
            op.version,
          ],
          expectChanges: 1,
        },
      ],
      () => this.currentCacheReceipt(op, now, true),
    );
  }

  async markDeleteStarted(
    op: ClaimedImageCacheOperation,
    imageId: string,
  ): Promise<boolean> {
    const now: number = this.now();
    const eligible = `${currentCacheOwner} AND version=? AND kind='image-cache.evict'
      AND (COALESCE(json_extract(result_json,'$.deleteAttempted'),0)=0 OR json_extract(result_json,'$.deleteImageId')=?)
      AND node_id=? AND runtime_identity_id=? AND image_artifact_id=?
      AND EXISTS(SELECT 1 FROM image_caches cache JOIN image_artifacts artifact ON artifact.id=cache.image_artifact_id
        WHERE cache.node_id=operations.node_id AND cache.image_artifact_id=operations.image_artifact_id AND artifact.content_digest=?
          AND ${reservedEvictionSql} AND NOT ${localImageEvictionBlockedSql(evictionScope)})`;
    const params = [
      op.operationId,
      op.ownerToken,
      now,
      op.version,
      imageId,
      op.nodeId,
      op.runtimeIdentityId,
      op.artifactId,
      op.digest,
      now,
    ] as const;
    // A confirmation is valid only until another native delete is authorized.
    return this.writeCacheReceipt(
      [
        {
          kind: "run",
          sql: `UPDATE operations SET result_json=json_set(COALESCE(result_json,'{}'),
                '$.deleteAttempted',1,'$.deleteConfirmed',0,'$.deleteImageId',?)
                WHERE ${eligible}`,
          params: [imageId, ...params],
          expectChanges: 1,
        },
      ],
      () => this.db.get(`SELECT 1 FROM operations WHERE ${eligible}`, params),
    );
  }

  async markDeleteConfirmed(op: ClaimedImageCacheOperation): Promise<boolean> {
    const eligible = `${currentCacheOwner} AND version=? AND kind='image-cache.evict'
      AND COALESCE(json_extract(result_json,'$.deleteAttempted'),0)=1`;
    const params = [
      op.operationId,
      op.ownerToken,
      this.now(),
      op.version,
    ] as const;
    return this.writeCacheReceipt(
      [
        {
          kind: "run",
          sql: `UPDATE operations SET result_json=json_set(COALESCE(result_json,'{}'),'$.deleteConfirmed',1)
                WHERE ${eligible}`,
          params,
          expectChanges: 1,
        },
      ],
      () => this.db.get(`SELECT 1 FROM operations WHERE ${eligible}`, params),
    );
  }

  async finish(
    operationId: string,
    ownerToken: string,
    state: "failed" | "unknown",
    code: ImageCacheDiagnostic,
  ): Promise<void> {
    const now = this.now();
    const owner = `${currentCacheOwner} AND kind IN ('image-cache.pull','image-cache.evict')`;
    await this.writeCacheReceipt(
      [
        {
          kind: "run",
          sql: `UPDATE operations SET state=?,result_json=json_set(COALESCE(result_json,'{}'),'$.diagnostic',?),next_check_at_ms=?,owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
              WHERE ${owner}`,
          params: [
            state,
            code,
            now + (state === "unknown" ? 15_000 : 60_000),
            now,
            operationId,
            ownerToken,
            now,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE image_caches SET observed_state=CASE WHEN EXISTS(SELECT 1 FROM operations o WHERE o.id=? AND o.kind='image-cache.evict') THEN 'evicting' ELSE 'unknown' END,last_error_json=json_object('code',?)
              WHERE EXISTS(SELECT 1 FROM operations o WHERE o.id=? AND o.node_id=image_caches.node_id AND o.image_artifact_id=image_caches.image_artifact_id AND o.state=? AND o.owner_token IS NULL)`,
          params: [operationId, code, operationId, state],
        },
      ],
      () =>
        this.db.get(`SELECT 1 FROM operations WHERE ${owner}`, [
          operationId,
          ownerToken,
          now,
        ]),
    );
  }

  /** Checks the original owner and cache state again only after a write was rolled back. */
  private currentCacheReceipt(
    op: ClaimedImageCacheOperation,
    now: number,
    eviction: boolean,
  ): Promise<unknown> {
    return this.db.get(
      `SELECT 1 FROM operations WHERE ${currentCacheOwner} AND version=?
        ${eviction ? `AND ${confirmedCacheDelete}` : ""}
        AND EXISTS(SELECT 1 FROM image_caches c WHERE c.node_id=? AND c.image_artifact_id=?
          ${eviction ? "AND c.observed_state='evicting'" : ""})`,
      [
        op.operationId,
        op.ownerToken,
        now,
        op.version,
        op.nodeId,
        op.artifactId,
      ],
    );
  }

  /** Converts a stale owner or precondition into a lost race and surfaces storage failures. */
  private async writeCacheReceipt(
    statements: readonly Statement[],
    stillEligible: () => Promise<unknown>,
  ): Promise<boolean> {
    try {
      await this.db.batchTransaction(statements);
      return true;
    } catch (error: unknown) {
      if (
        !(error instanceof StorageError) ||
        error.code !== "STORAGE_CAS_FAILED"
      )
        throw error;
      const eligible = await stillEligible().catch((readError: unknown) => {
        throw new AggregateError(
          [error, readError],
          "Cache receipt ownership could not be checked",
        );
      });
      if (eligible) throw error;
      return false;
    }
  }

  async finishKnownFailure(
    op: ClaimedImageCacheOperation,
    code: ImageCacheDiagnostic,
    cacheState: "missing" | "ready" | "invalid",
  ): Promise<void> {
    const now = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE image_caches SET observed_state=?,
                desired_state=CASE WHEN ?='ready' THEN 'present' ELSE desired_state END,
                local_ref=CASE WHEN ?='ready' THEN local_ref ELSE NULL END,
                size_mib=CASE WHEN ?='ready' THEN size_mib ELSE NULL END,
                digest_verified_at_ms=CASE WHEN ?='ready' THEN digest_verified_at_ms ELSE NULL END,
                last_error_json=json_object('code',?)
              WHERE node_id=? AND image_artifact_id=?
                AND EXISTS(SELECT 1 FROM operations o WHERE o.id=? AND o.kind=? AND o.state='running' AND o.owner_token=? AND o.version=? AND o.locked_until_ms>max(?, ${sqliteCurrentTimeMs}) AND o.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1))`,
        params: [
          cacheState,
          cacheState,
          cacheState,
          cacheState,
          cacheState,
          code,
          op.nodeId,
          op.artifactId,
          op.operationId,
          op.kind,
          op.ownerToken,
          op.version,
          now,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `UPDATE operations SET state='failed',result_json=json_set(COALESCE(result_json,'{}'),'$.diagnostic',?),next_check_at_ms=?,owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
              WHERE id=? AND state='running' AND owner_token=? AND version=? AND locked_until_ms>max(?, ${sqliteCurrentTimeMs}) AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
        params: [
          code,
          now + 60_000,
          now,
          op.operationId,
          op.ownerToken,
          op.version,
          now,
        ],
        expectChanges: 1,
      },
    ]);
  }
}
