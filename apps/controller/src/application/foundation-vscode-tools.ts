import { createHash, randomUUID } from "node:crypto";
import type { VsCodeMountReceipt, VsCodeMountRequest } from "@hitchlet/contracts";
import type { Storage } from "../storage/index.js";
import { SQLiteIdempotencyStore } from "../storage/idempotency-store.js";
import { conflict, notFound } from "./errors.js";

/** Frozen identity of the running workload passed to the Runtime transport. */
export interface VsCodeRuntimeTarget
{
    /** The controller allocation that owns the native container. */
    readonly allocationId: string;
    /** Current allocation and lease generation. */
    readonly generation: number;
    /** Complete native Docker container ID. */
    readonly containerId: string;
    /** The execution connection used when provisioning this container. */
    readonly connectionRevisionId: string;
    /** The runtime that created the container. */
    readonly runtimeIdentityId: string;
    /** The leased node. */
    readonly nodeId: string;
}

/**
 * Attaches and observes the pinned pack in the original workload mount namespace.
 * @param target - Original running workload scope.
 * @param digest - The immutable registered package content identity.
 * @param operationId - Durable mount request identity.
 */
export type MountVsCodeAtRuntime = (target: VsCodeRuntimeTarget, digest: string, operationId: string) => Promise<void>;

/** Owner-scoped lease details along with its original provision and container facts. */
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
    /** Flag from the same ready lease and profile checks as SSH access. */
    readonly accessible: bigint;
}

/** Durable request for one package in one environment generation. */
interface ToolMountRow
{
    /** Stable identifier across retries and Controller restarts. */
    readonly operationId: string;
    /** Package digest frozen on first request. */
    readonly digest: string;
}

const scope: string = "tickets.tools.vscode";
const executable: VsCodeMountReceipt["executable"] = "/opt/hitchlet-tools/vscode/bin/code-server";
const databaseClock: string = `CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)`;
const activeToolLease: string = `t.phase='ready' AND l.state='active' AND a.desired_state='present' AND a.observed_state='running'
    AND l.claimed_at_ms IS NOT NULL AND l.expires_at_ms > (${databaseClock})
    AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id)
    AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r
        ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id)`;

/** Coordinates the IDE tool mount without altering a lease or allocating a container. */
export class VsCodeTools
{
    /** Same idempotency namespace used by the existing Ticket commands. */
    private readonly idempotency: SQLiteIdempotencyStore;
    /** Concurrent requests for the same verified mount share one in-flight Runtime call. */
    private readonly inFlight: Map<string, Promise<void>> = new Map<string, Promise<void>>();

    /**
     * Wires the tool operation to the serving ledger and approved Runtime transport.
     * @param storage - Controller storage for the original lease.
     * @param digest - Digest of the enabled package variant for this deployment.
     * @param attach - Runtime attachment and namespace observation.
     */
    public constructor(private readonly storage: Storage, private readonly digest: string, private readonly attach: MountVsCodeAtRuntime)
    {
        this.idempotency = new SQLiteIdempotencyStore(storage);
    }

    /**
     * Persists or replays one mount request against the consumer's confirmed active lease.
     * @param consumerId - Authenticated owner of the Ticket.
     * @param ticketId - Ticket that already owns the workload.
     * @param key - Idempotency key for the exact original request.
     * @param request - Confirmed lease identity and generation.
     * @returns The durable identity and fixed entry point of a verified runtime mount.
     */
    public async mount(consumerId: string, ticketId: string, key: string, request: VsCodeMountRequest): Promise<VsCodeMountReceipt>
    {
        const target: VsCodeRuntimeTarget = await this.target(consumerId, ticketId, request);
        const hash: string = createHash("sha256").update(JSON.stringify([ticketId, request.leaseId, request.generation])).digest("hex");
        const reservation: Awaited<ReturnType<SQLiteIdempotencyStore["reserve"]>> = await this.idempotency.reserve({
            consumerId, scope, key, hash, ticketId, now: Date.now(),
        });
        if (reservation.row.request_hash !== hash)
        {
            throw conflict("idempotency_key_reused");
        }
        await this.storage.run(`INSERT INTO ticket_vscode_mounts(allocation_id,generation,operation_id,digest,created_at_ms)
            VALUES(?,?,?,?,?) ON CONFLICT(allocation_id,generation) DO NOTHING`, [
            target.allocationId, target.generation, randomUUID(), this.digest, Date.now(),
        ]);
        const operation: ToolMountRow | undefined = await this.storage.get<ToolMountRow>(
            "SELECT operation_id AS operationId,digest FROM ticket_vscode_mounts WHERE allocation_id=? AND generation=?",
            [target.allocationId, target.generation],
        );
        if (operation === undefined)
        {
            throw new Error("Tool mount operation is unavailable");
        }
        await this.mountOnce(await this.target(consumerId, ticketId, request), operation);
        try
        {
            await this.storage.batchTransaction([
                {
                    kind: "run",
                    sql: `UPDATE ticket_vscode_mounts AS tool SET mounted_at_ms=coalesce(mounted_at_ms,${databaseClock})
                        WHERE tool.operation_id=? AND EXISTS (
                        SELECT 1 FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
                        WHERE t.id=? AND t.consumer_id=? AND l.id=? AND a.id=tool.allocation_id
                            AND a.generation=tool.generation AND ${activeToolLease})`,
                    params: [operation.operationId, ticketId, consumerId, request.leaseId],
                    expectChanges: 1,
                },
                {...this.idempotency.completionStatement({consumerId, scope, key, hash, status: 200, ticketId}), expectChanges: 1},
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
        return {ticketId, leaseId: request.leaseId, generation: request.generation, operationId: operation.operationId, status: "mounted", executable};
    }

    /**
     * Verifies ownership and resolves the exact workload from the original ready allocation.
     * @param consumerId - The operator's authenticated consumer identity.
     * @param ticketId - Ticket owning the requested lease.
     * @param request - Confirmed lease and generation asserted by the consumer.
     * @returns A native target scoped to this allocation.
     */
    private async target(consumerId: string, ticketId: string, request: VsCodeMountRequest): Promise<VsCodeRuntimeTarget>
    {
        const row: ToolLeaseRow | undefined = await this.storage.get<ToolLeaseRow>(`
            SELECT a.id AS allocationId,a.generation,a.runtime_identity_id AS runtimeIdentityId,a.node_id AS nodeId,l.id AS leaseId,
                (SELECT m.provider_id FROM managed_resources m
                 WHERE m.allocation_id=a.id AND m.generation=a.generation AND m.kind='container' AND m.ownership='owned'
                     AND m.observed_state='present' AND coalesce(json_extract(m.details_json,'$.memberName'),'workload')='workload'
                 ORDER BY m.id LIMIT 1) AS containerId,
                (SELECT o.connection_revision_id FROM operations o
                 WHERE o.allocation_id=a.id AND o.generation=a.generation AND o.kind='allocation.provision' AND o.state='succeeded'
                     AND json_extract(o.intent_json,'$.executionMode')='portainer'
                     AND json_extract(o.intent_json,'$.runtimeConfig.runtimeProfile.toolPacksEnabled')=1
                 ORDER BY o.created_at_ms DESC LIMIT 1) AS connectionRevisionId,
                (${activeToolLease}) AS accessible
            FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
            WHERE t.id=? AND t.consumer_id=?`, [ticketId, consumerId]);
        if (row === undefined)
        {
            throw notFound();
        }
        if (row.leaseId !== request.leaseId || Number(row.generation) !== request.generation)
        {
            throw conflict("generation_conflict");
        }
        if (row.accessible !== 1n)
        {
            throw conflict("lease_not_accessible");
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
     * Coalesces simultaneous retries while allowing another attempt after an uncertain outcome.
     * @param target - Same attested workload for each retry.
     * @param operation - Durable operation and pinned digest.
     */
    private async mountOnce(target: VsCodeRuntimeTarget, operation: ToolMountRow): Promise<void>
    {
        const existing: Promise<void> | undefined = this.inFlight.get(operation.operationId);
        if (existing !== undefined)
        {
            await existing;
            return;
        }
        const pending: Promise<void> = this.attachAndReport(target, operation);
        this.inFlight.set(operation.operationId, pending);
        try
        {
            await pending;
        }
        finally
        {
            this.inFlight.delete(operation.operationId);
        }
    }

    /**
     * Shares the same retryable error with every caller waiting for the operation.
     * @param target - Exact runtime workload subject.
     * @param operation - Frozen package and the original operation identity.
     */
    private async attachAndReport(target: VsCodeRuntimeTarget, operation: ToolMountRow): Promise<void>
    {
        try
        {
            await this.attach(target, operation.digest, operation.operationId);
        }
        catch (error: unknown)
        {
            throw new ToolMountUnconfirmed(error);
        }
    }
}

/** A lost or failed Runtime response leaves the original durable request open. */
export class ToolMountUnconfirmed extends Error
{
    /**
     * Carries local diagnostics without including them in the public error response.
     * @param cause - The runtime failure or uncertain transport result.
     */
    public constructor(cause: unknown)
    {
        super("VS Code tool mount has not been verified", { cause });
        this.name = "ToolMountUnconfirmed";
    }
}
