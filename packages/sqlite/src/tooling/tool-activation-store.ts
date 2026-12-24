import { createHash, randomUUID } from "node:crypto";
import type {
    ToolActivationRequest,
    ToolActivationStore,
    ToolActivationSubject,
    ToolDeactivationRequest,
    ToolUnmountOperation,
    ToolMountOperation,
    ToolPackRuntimeTarget,
} from "@hitchlet/tooling";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { delegatedAuthorityUntilSql } from "../tickets/delegation-authority.js";
import { SQLiteIdempotencyStore } from "../tickets/index.js";
import { activeLeaseUseSql } from "../lease-access-read-store.js";

/** Owner-scoped lease and provision facts projected by SQLite. */
interface ToolLeaseRow
{
    /** Internal allocation identity. */
    readonly allocationId: string;
    /** Actual environment generation. */
    readonly generation: bigint;
    /** Native workload container if provision proved one present. */
    readonly containerId: string | null;
    /** Frozen execution connection revision. */
    readonly connectionRevisionId: string | null;
    /** Runtime identity owning the allocation. */
    readonly runtimeIdentityId: string;
    /** Node owning the allocation. */
    readonly nodeId: string;
    /** Active lease ID selected from the same allocation. */
    readonly leaseId: string;
}

/** Current and historical activation states used to reconcile an uncertain key. */
interface StoredMountState
{
    /** An unmount has started for the original operation. */
    readonly retiring: number;
    /** A successful unmount proves the original activation had completed. */
    readonly retired: number;
}

/** Stable unmount operation resolved for this activation. */
interface StoredToolUnmount
{
    /** Operation identity used by all attempts for the original mount. */
    readonly operationId: string;
    /** Verified native completion timestamp, when available. */
    readonly unmountedAt: number | bigint | null;
}
export const activeToolLease: string = `t.phase='ready' AND l.state='active' AND a.desired_state='present' AND a.observed_state='running'
    AND l.claimed_at_ms IS NOT NULL AND l.expires_at_ms > (${sqliteCurrentTimeMs})
    AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807) > (${sqliteCurrentTimeMs})
    AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id)
    AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r
        ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id)`;

/** Keeps tool mount authority and confirmation in the customer's serving ledger. */
export class SQLiteToolActivationStore implements ToolActivationStore
{
    /** Shares the original owner-scoped Ticket command journal. */
    private readonly idempotency: SQLiteIdempotencyStore;

    /**
     * Attaches tooling persistence to the serving database.
     * @param storage - Controller database used for the existing lease and command records.
     */
    public constructor(private readonly storage: Storage)
    {
        this.idempotency = new SQLiteIdempotencyStore(storage);
    }

    /**
     * Projects the exact owned workload bound to the Lease.
     * @param request - Owner, original Ticket, lease and environment generation.
     * @returns A native target scoped to the active allocation.
     */
    public async readTarget(request: ToolActivationSubject): Promise<ToolPackRuntimeTarget>
    {
        const row: ToolLeaseRow | undefined = await this.storage.get<ToolLeaseRow>(`
            SELECT a.id AS allocationId,a.generation,a.runtime_identity_id AS runtimeIdentityId,a.node_id AS nodeId,l.id AS leaseId,
                (SELECT m.provider_id FROM managed_resources m
                 WHERE m.allocation_id=a.id AND m.generation=a.generation AND m.kind='container' AND m.ownership='owned'
                     AND m.observed_state='present' AND coalesce(json_extract(m.details_json,'$.memberName'),'workload')='workload'
                 ORDER BY m.id LIMIT 1) AS containerId,
                (SELECT o.connection_revision_id FROM operations o
                 WHERE o.allocation_id=a.id AND o.generation=a.generation AND o.kind='allocation.provision' AND o.state='succeeded'
                     AND json_extract(o.intent_json,'$.executionMode')='docker'
                     AND (json_extract(o.intent_json,'$.runtimeConfig.runtimeProfile.toolPacksEnabled')=1
                          OR json_type(o.intent_json,'$.runtimeConfig.runtimeProfile.toolSession')='object')
                 ORDER BY o.created_at_ms DESC LIMIT 1) AS connectionRevisionId
            FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
            WHERE t.id=? AND t.consumer_id=? AND a.generation=l.generation`, [request.ticketId, request.consumerId]);
        if (row === undefined)
        {
            throw notFound();
        }
        if (row.leaseId !== request.leaseId || Number(row.generation) !== request.generation)
        {
            throw conflict("generation_conflict");
        }
        if (row.containerId === null || !/^[a-f0-9]{64}$/u.test(row.containerId) || row.connectionRevisionId === null)
        {
            throw conflict("tool_pack_unsupported");
        }
        return {
            allocationId: row.allocationId,
            generation: request.generation,
            containerId: row.containerId,
            connectionRevisionId: row.connectionRevisionId,
            runtimeIdentityId: row.runtimeIdentityId,
            nodeId: row.nodeId,
        };
    }

    /**
     * Journals the request and pins one package operation for the allocation generation.
     * @param request - Original owner-scoped mount request.
     * @param target - Authorized workload receiving the tool.
     * @param digest - Package digest to pin if the mount is new.
     * @returns The original durable mount identity and digest.
     */
    public async prepare(request: ToolActivationRequest, target: ToolPackRuntimeTarget, digest: string): Promise<ToolMountOperation>
    {
        const { consumerId, key, ticketId, toolId }: ToolActivationRequest = request;
        const scope: string = mountScope(toolId);
        const hash: string = requestHash(request);
        const reservation: Awaited<ReturnType<SQLiteIdempotencyStore["reserve"]>> = await this.idempotency.reserve({ consumerId, scope, key, hash, ticketId, now: Date.now() });
        if (reservation.record.requestHash !== hash)
        {
            throw conflict("idempotency_key_reused");
        }
        const saved: ToolMountOperation | undefined = mountBinding(reservation.record.safeResponseJson);
        if (saved?.confirmed)
        {
            return saved;
        }
        if (saved)
        {
            const row: StoredMountState | undefined = await this.storage.get<StoredMountState>(`
                SELECT 0 AS retiring,1 AS retired FROM ticket_tool_unmounts
                    WHERE mount_operation_id=? AND unmounted_at_ms IS NOT NULL
                UNION ALL
                SELECT EXISTS(SELECT 1 FROM ticket_tool_unmounts u WHERE u.mount_operation_id=m.operation_id) AS retiring,0 AS retired
                    FROM ticket_tool_mounts m WHERE m.operation_id=?`, [saved.operationId, saved.operationId]);
            if (!row || Number(row.retiring) === 1)
            {
                throw conflict("tool_pack_transition_pending");
            }
            return Number(row.retired) === 1 ? { ...saved, confirmed: true } : saved;
        }
        if (reservation.record.safeResponseJson !== null)
        {
            // Legacy successful keys had only a ticket reference. The first activation predates migration.
            const original: ToolMountOperation | undefined = await this.storage.get<ToolMountOperation>(`
                SELECT operationId,digest FROM (
                    SELECT operation_id AS operationId,digest,created_at_ms FROM ticket_tool_mounts
                        WHERE allocation_id=? AND generation=? AND tool_id=? AND mounted_at_ms IS NOT NULL
                    UNION ALL
                    SELECT mount_operation_id AS operationId,digest,created_at_ms FROM ticket_tool_unmounts
                        WHERE allocation_id=? AND generation=? AND tool_id=?
                ) ORDER BY created_at_ms LIMIT 1`,
            [target.allocationId, target.generation, toolId, target.allocationId, target.generation, toolId]);
            if (original === undefined)
            {
                throw conflict("tool_pack_transition_pending");
            }
            return { ...original, confirmed: true };
        }
        await this.storage.batchTransaction([
            { kind: "run", sql: `INSERT INTO ticket_tool_mounts(allocation_id,generation,tool_id,operation_id,digest,created_at_ms)
                VALUES(?,?,?,?,?,?) ON CONFLICT(allocation_id,generation,tool_id) DO NOTHING`,
                params: [target.allocationId, target.generation, toolId, randomUUID(), digest, Date.now()] },
            { kind: "run", sql: `UPDATE idempotency_keys SET safe_response_json=(
                SELECT json_object('operationId',m.operation_id,'digest',m.digest) FROM ticket_tool_mounts m
                WHERE m.allocation_id=? AND m.generation=? AND m.tool_id=?
                    AND NOT EXISTS(SELECT 1 FROM ticket_tool_unmounts u WHERE u.mount_operation_id=m.operation_id)
                ) WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND request_hash=? AND safe_response_json IS NULL`,
                params: [target.allocationId, target.generation, toolId, consumerId, scope, key, hash] },
        ]);
        const row: Awaited<ReturnType<SQLiteIdempotencyStore["get"]>> = await this.idempotency.get(consumerId, scope, key);
        const operation: ToolMountOperation | undefined = mountBinding(row?.safeResponseJson);
        if (!operation)
        {
            throw conflict("tool_pack_transition_pending");
        }
        return operation;
    }

    /**
     * Rechecks the lease using database time and completes verification and idempotency together.
     * @param request - Original owner-scoped mount request.
     * @param operation - Mount operation observed by the runtime.
     */
    public async confirm(request: ToolActivationRequest, operation: ToolMountOperation): Promise<void>
    {
        const completion: Statement = toolCompletion(request, mountScope(request.toolId), requestHash(request), { ...operation, confirmed: true });
        if (operation.confirmed)
        {
            await this.storage.run(completion.sql, completion.params);
            return;
        }
        const { consumerId, ticketId, toolId }: ToolActivationRequest = request;
        try
        {
            await this.storage.batchTransaction([
                {
                    kind: "run",
                    sql: `UPDATE ticket_tool_mounts AS tool SET mounted_at_ms=coalesce(mounted_at_ms,${sqliteCurrentTimeMs})
                        WHERE tool.operation_id=? AND tool.tool_id=? AND tool.digest=?
                        AND NOT EXISTS(SELECT 1 FROM ticket_tool_unmounts u WHERE u.mount_operation_id=tool.operation_id)
                        AND EXISTS (
                        SELECT 1 FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
                        WHERE t.id=? AND t.consumer_id=? AND l.id=? AND a.id=tool.allocation_id
                            AND a.generation=tool.generation AND l.generation=a.generation AND l.generation=? AND ${activeLeaseUseSql})`,
                    params: [operation.operationId, toolId, operation.digest, ticketId, consumerId, request.leaseId, request.generation],
                    expectChanges: 1,
                },
                completion,
            ]);
        }
        catch (error: unknown)
        {
            if (error instanceof Error && "code" in error && error.code === "STORAGE_CAS_FAILED")
            {
                throw conflict("lease_not_accessible");
            }
            throw error;
        }
    }

    /**
     * Creates or reads back the unmount for the exact original activation.
     * @param request - Owner-scoped request and idempotency identity.
     * @param target - Workload authorized by the original lease.
     * @returns The stable operation and its recorded completion.
     */
    public async prepareUnmount(request: ToolDeactivationRequest, target: ToolPackRuntimeTarget): Promise<ToolUnmountOperation>
    {
        const { consumerId, key, ticketId, toolId, mountOperationId }: ToolDeactivationRequest = request;
        if (key !== undefined)
        {
            const hash: string = unmountHash(request);
            const reservation: Awaited<ReturnType<SQLiteIdempotencyStore["reserve"]>> = await this.idempotency.reserve({ consumerId, scope: unmountScope(toolId), key, hash, ticketId, now: Date.now() });
            if (reservation.record.requestHash !== hash)
            {
                throw conflict("idempotency_key_reused");
            }
        }
        await this.storage.run(`INSERT INTO ticket_tool_unmounts(
            mount_operation_id,operation_id,allocation_id,generation,tool_id,digest,created_at_ms)
            SELECT operation_id,?,allocation_id,generation,tool_id,digest,created_at_ms FROM ticket_tool_mounts
            WHERE allocation_id=? AND generation=? AND tool_id=? AND operation_id=? AND mounted_at_ms IS NOT NULL
            ON CONFLICT(mount_operation_id) DO NOTHING`,
        [randomUUID(), target.allocationId, target.generation, toolId, mountOperationId]);
        const recorded: StoredToolUnmount | undefined = await this.storage.get<StoredToolUnmount>(`
            SELECT operation_id AS operationId,unmounted_at_ms AS unmountedAt FROM ticket_tool_unmounts
            WHERE allocation_id=? AND generation=? AND tool_id=? AND mount_operation_id=?`,
        [target.allocationId, target.generation, toolId, mountOperationId]);
        if (!recorded)
        {
            throw conflict("tool_pack_mount_conflict");
        }
        return { operationId: recorded.operationId, confirmed: recorded.unmountedAt !== null };
    }

    /**
     * Retires the original mount after its absence was verified.
     * @param request - Original unmount request.
     * @param operation - Verified durable operation.
     */
    public async confirmUnmount(request: ToolDeactivationRequest, operation: ToolUnmountOperation): Promise<void>
    {
        const key: string | undefined = request.key;
        const completion: Statement | undefined = key === undefined ? undefined
            : toolCompletion({ ...request, key }, unmountScope(request.toolId), unmountHash(request), { operationId: operation.operationId });
        try
        {
            await this.storage.batchTransaction([
                { kind: "run", sql: `UPDATE ticket_tool_unmounts AS tool SET unmounted_at_ms=${sqliteCurrentTimeMs}
                    WHERE tool.operation_id=? AND tool.mount_operation_id=? AND tool.unmounted_at_ms IS NULL AND EXISTS (
                        SELECT 1 FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
                        WHERE t.id=? AND t.consumer_id=? AND l.id=? AND a.id=tool.allocation_id
                            AND a.generation=tool.generation AND l.generation=a.generation AND l.generation=? AND ${activeLeaseUseSql})`,
                  params: [operation.operationId, request.mountOperationId, request.ticketId, request.consumerId, request.leaseId, request.generation], expectChanges: 1 },
                { kind: "run", sql: "DELETE FROM ticket_tool_mounts WHERE operation_id=?", params: [request.mountOperationId], expectChanges: 1 },
                ...(completion === undefined ? [] : [completion]),
            ]);
        }
        catch (error: unknown)
        {
            if (error instanceof Error && "code" in error && error.code === "STORAGE_CAS_FAILED")
            {
                throw conflict("lease_not_accessible");
            }
            throw error;
        }
    }

}

/**
 * Derives the existing mount request fingerprint from its original identity.
 * @param request - The owner-scoped activation request.
 * @returns SHA-256 request fingerprint used by the Ticket command journal.
 */
function requestHash(request: ToolActivationRequest): string
{
    return createHash("sha256").update(JSON.stringify([request.ticketId, request.leaseId, request.generation])).digest("hex");
}

/**
 * Reads the mount journal namespace for a package.
 * @param toolId - Package key.
 * @returns Owner-scoped ledger namespace.
 */
function mountScope(toolId: string): string
{
    return `tickets.tools.${toolId}`;
}
/**
 * Reads the unmount journal namespace for a package.
 * @param toolId - Package key.
 * @returns Owner-scoped ledger namespace.
 */
function unmountScope(toolId: string): string
{
    return `tickets.tools.unmount.${toolId}`;
}
/**
 * Pins the original mount identity into the unmount request fingerprint.
 * @param request - Owner-scoped unmount request.
 * @returns Request hash.
 */
function unmountHash(request: ToolDeactivationRequest): string
{
    return createHash("sha256").update(JSON.stringify([request.ticketId, request.leaseId, request.generation, request.mountOperationId])).digest("hex");
}
/**
 * Reads the durable mount reference in a replay entry.
 * @param value - Persisted safe response.
 * @returns The bound mount, if the key has been prepared.
 */
function mountBinding(value: unknown): ToolMountOperation | undefined
{
    if (typeof value !== "string")
    {
        return undefined;
    }
    const binding: Partial<ToolMountOperation> = JSON.parse(value) as Partial<ToolMountOperation>;
    return typeof binding.operationId === "string" && typeof binding.digest === "string"
        ? { operationId: binding.operationId, digest: binding.digest, ...(binding.confirmed === true ? { confirmed: true } : {}) }
        : undefined;
}
/**
 * Writes the receipt for the original bound request.
 * @param request - Owner-scoped tool command.
 * @param scope - Journal namespace.
 * @param hash - Original request fingerprint.
 * @param receipt - Safe receipt fields to retain for replay.
 * @returns Statement committed alongside native observation.
 */
function toolCompletion(request: ToolActivationRequest, scope: string, hash: string, receipt: object): Statement
{
    return {
        kind: "run",
        sql: "UPDATE idempotency_keys SET response_status=200,safe_response_json=? WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND request_hash=? AND ticket_id=?",
        params: [JSON.stringify({ ...receipt, ticketId: request.ticketId }), request.consumerId, scope, request.key, hash, request.ticketId],
        expectChanges: 1,
    };
}
