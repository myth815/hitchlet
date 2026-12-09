import { createHash, randomUUID } from "node:crypto";
import type {
    ToolActivationRequest,
    ToolActivationStore,
    ToolMountOperation,
    ToolPackRuntimeTarget,
} from "@hitchlet/tooling";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { Storage } from "../index.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { delegatedAuthorityUntilSql, SQLiteIdempotencyStore } from "../tickets/index.js";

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
    public async readTarget(request: Pick<ToolActivationRequest, "consumerId" | "ticketId" | "leaseId" | "generation">): Promise<ToolPackRuntimeTarget>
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
        const scope: string = `tickets.tools.${toolId}`;
        const hash: string = requestHash(request);
        const reservation: Awaited<ReturnType<SQLiteIdempotencyStore["reserve"]>> = await this.idempotency.reserve({
            consumerId, scope, key, hash, ticketId, now: Date.now(),
        });
        if (reservation.row.request_hash !== hash)
        {
            throw conflict("idempotency_key_reused");
        }
        await this.storage.run(`INSERT INTO ticket_tool_mounts(allocation_id,generation,tool_id,operation_id,digest,created_at_ms)
            VALUES(?,?,?,?,?,?) ON CONFLICT(allocation_id,generation,tool_id) DO NOTHING`, [
            target.allocationId, target.generation, toolId, randomUUID(), digest, Date.now(),
        ]);
        const operation: ToolMountOperation | undefined = await this.storage.get<ToolMountOperation>(
            "SELECT operation_id AS operationId,digest FROM ticket_tool_mounts WHERE allocation_id=? AND generation=? AND tool_id=?",
            [target.allocationId, target.generation, toolId],
        );
        if (operation === undefined)
        {
            throw new Error("Tool mount operation is unavailable");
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
        const { consumerId, key, ticketId, toolId }: ToolActivationRequest = request;
        const scope: string = `tickets.tools.${toolId}`;
        try
        {
            await this.storage.batchTransaction([
                {
                    kind: "run",
                    sql: `UPDATE ticket_tool_mounts AS tool SET mounted_at_ms=coalesce(mounted_at_ms,${sqliteCurrentTimeMs})
                        WHERE tool.operation_id=? AND tool.tool_id=? AND tool.digest=? AND EXISTS (
                        SELECT 1 FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
                        WHERE t.id=? AND t.consumer_id=? AND l.id=? AND a.id=tool.allocation_id
                            AND a.generation=tool.generation AND l.generation=a.generation AND l.generation=? AND ${activeToolLease})`,
                    params: [operation.operationId, toolId, operation.digest, ticketId, consumerId, request.leaseId, request.generation],
                    expectChanges: 1,
                },
                { ...this.idempotency.completionStatement({consumerId, scope, key, hash: requestHash(request), status: 200, ticketId}), expectChanges: 1 },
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
