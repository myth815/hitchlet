import type { ToolPackUnmountRequest, ToolPackUnmountReceipt, CheckoutView, SaveReceipt, StorageReferenceView } from "@hitchlet/contracts";
import { SQLiteLeaseMemory, SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import type { CleanupReturnProgress, StorageReturnPort, StorageReturnProgress, StorageReturnReceipt, StorageReturnRequest } from "@hitchlet/environment-lifecycle";
import type { OwnedResource, ProvisionPlan, ResolvedCheckout, CleanupReceipt, ExecutionPort } from "@hitchlet/execution-contract";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { TicketSettlementKind, TicketStatus } from "@differentiableai/foundation/tickets";
import { ReadyTicketViewSchema, ResourceEventPageSchema, type CursorPage, type AcquireRequest, type ConsumerAcquireReceipt, type EnvironmentView, type LeaseRenewalView, type RecoverableTicketCommand, type ReadyTicketView, type ResourceEvent, type RenewReceipt, type RenewRequest, type TicketView, type TicketDelegationReceipt, type ToolPackMountRequest } from "@hitchlet/contracts";
import type { ConfirmLeaseDecision, LeaseRenewalResult } from "@hitchlet/contracts/lease-environment";
import { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import { createTicketQueries, type TicketQueries } from "../src/bootstrap/sqlite/queries.js";
import { SQLiteHitchletTicketLedger, SQLiteRenewalStore, SQLiteTicketReturnEvidenceSource, SQLiteTicketViewReader } from "@hitchlet/sqlite/tickets";
import { FoundationTicketReturnReconciler } from "@hitchlet/tickets";
import { expect, it, vi, type MockInstance } from "vitest";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { buildApp } from "../src/bootstrap/storage.js";
import { createConsumerTicketLifecycle, type ConsumerTicketLifecycle } from "../src/bootstrap/sqlite/consumer-ticket-lifecycle.js";
import { TicketLifecycle, TicketLifecycleEvent, TicketLifecycleEvents } from "@hitchlet/tickets";
import { LeaseContractEvidenceKind } from "@hitchlet/contracts/ticket-return";
import type { HitchletLeaseContract } from "@hitchlet/tickets/contract";
import { conflict } from "@hitchlet/contracts/application-errors";
import type { AttachToolPackAtRuntime, DetachToolPackAtRuntime, ToolPackRuntimeTarget } from "@hitchlet/tooling";
import { createLeaseService, type LeaseService } from "../src/bootstrap/sqlite/leases.js";
import { TicketDeadlines } from "../src/bootstrap/sqlite/ticket-deadlines.js";
import { roleScopes } from "@hitchlet/access";
import type { BackendOperationWorker as OperationWorker } from "../src/workflows/provision-environment/operation-coordination.js";
import { createOperationWorker } from "../src/bootstrap/sqlite/operation-worker.js";
import { createTicketService, type TicketService, type AcquireResult } from "../src/bootstrap/sqlite/tickets.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { PersistentSimulator, type SimulatorFault } from "../src/bootstrap/providers/simulator.js";
import type { SqlValue, Statement } from "@hitchlet/sqlite/protocol";
import { fixtureLogto } from "./fixtures/logto.js";
import type { CapturePlan, CheckoutOperationFence, StoppedCheckoutProof, HyperVVhdxLayer, HyperVWorkspaceSeed, HyperVLocalCheckoutReplica, HyperVCheckoutProvision } from "@hitchlet/contracts/internal";
import type { SQLiteCheckoutStorage as SQLiteCheckoutStorageType, NewStoragePreparation } from "@hitchlet/sqlite/checkout-storage";
import type { CheckoutReturnCoordinator as CheckoutReturnCoordinatorType } from "../src/workflows/manage-storage/checkout-return.js";
import type { CheckoutQualificationCoordinator as CheckoutQualificationCoordinatorType } from "../src/workflows/manage-storage/checkout-qualification.js";
import type { HyperVCheckoutProvisionResolver } from "../src/bootstrap/providers/hyperv/hyperv-runtime-resolver.js";
import { holdSqliteWriteLock, openStorageForWriteLockTest } from "./fixtures/sqlite-write-lock.js";

/** Disposable Simulator inputs. Both the SQLite file and Provider state survive Controller reopen. */
type LeaseFixture = {
    /** Temporary root owned by the test. */
    readonly root: string;
    /** SQLite directory shared by successive Controller instances. */
    readonly dataDir: string;
    /** Durable simulated Provider directory. */
    readonly simulatorDir: string;
    /** Optional connection opener for tests that exercise a second SQLite writer. */
    readonly openStorage?: typeof openStorage;
    /** Optional Storage handoff capability for the original cleanup worker. */
    readonly storageReturn?: StorageReturnPort;
    /** Signed Logto access token for the initial M2M client. */
    readonly token: string;
    /** Consumer party that owns the test tickets. */
    readonly consumerId: string;
    /** Local issuer for signed fixture identities and test-local mappings. */
    readonly logto: Awaited<ReturnType<typeof fixtureLogto>>;
    /** Consumers mapped before the Controller reads its Logto configuration. */
    readonly delegationHolders: readonly [string, string];
    /** Ordinary acquisition request accepted by the seeded profiles. */
    readonly request: AcquireRequest;
};

/** Public API server plus the same application services normally driven by background lanes. */
type LeaseController = {
    /** Loopback origin for the SDK. */
    readonly origin: string;
    /** Live test storage connection. */
    readonly storage: Storage;
    /** Internal reader for Foundation contract state. */
    readonly contracts: SQLiteHitchletTicketLedger;
    /** Scheduler service bound to this installation. */
    readonly tickets: TicketService;
    /** The owner projection used to check Lease facts after a worker pass. */
    readonly queries: TicketQueries;
    /** Lease confirmation service for advancing the test deterministically. */
    readonly leases: LeaseService;
    /** Worker that executes pending Simulator work. */
    readonly worker: OperationWorker;
    /**
     * Closes the instance before the fixture directory can be removed or reopened.
     */
    close(): Promise<void>;
};

/** Original allocation and lease authority used to seed the temporary Simulator storage binding. */
interface RetainedBindingRow
{
    /** Original allocation. */
    allocation_id: string;
    /** Original lease. */
    lease_id: string;
    /** Provision operation that admitted the allocation. */
    provision_id: string;
    /** Original allocation generation. */
    generation: bigint;
    /** Current original allocation control version. */
    control_version: bigint;
    /** Accepted base system image. */
    image_version_id: string;
}

/** Exact stopped checkout fixture's original native allocation identity. */
interface CaptureAllocationRow
{
    /** Original allocation. */
    id: string;
    /** Runtime identity retained by the original allocation. */
    runtime_identity_id: string;
    /** Original allocation generation. */
    generation: bigint;
    /** Original lease. */
    lease_id: string;
    /** Original provision operation. */
    operation_id: string;
    /** Installation that issued the operation. */
    installation_id: string;
    /** Original provider connection revision. */
    connection_revision_id: string;
    /** Provider backend kind. */
    backend_kind: string;
    /** Accepted base image version. */
    image_version_id: string;
    /** Original provider native namespace. */
    native_id: string;
}

/** Exact cleanup intent row containing the reserved Storage operation and checkout. */
interface CaptureCleanupIntentRow
{
    /** Persisted original cleanup intent. */
    intent_json: string;
    /** Original cleanup control version. */
    control_version: bigint;
    /** Cleanup operation identity. */
    id: string;
}

/** Mutable test copy of the native absence receipt before its timestamp is set. */
type FixtureCleanupReceipt = { -readonly [Field in keyof CleanupReceipt]: CleanupReceipt[Field] };

/** Native compute exit observed by the capture fixture. */
interface FixtureComputeExit
{
    /** Time of verified compute release. */
    verifiedAtMs: number;
    /** Actual native absence records for the original lease. */
    destructionReceipts: FixtureCleanupReceipt[];
}

/** Provider callback subset used to inject a lost native handoff acknowledgment. */
interface CaptureHandoffFixture
{
    /**
     * Captures the exact stopped checkout and records its original replicas.
     * @returns Original stopped disk proof.
     */
    captureStoppedCheckout(): Promise<StoppedCheckoutProof>;
    /**
     * Reads back and accepts the original committed Storage handoff.
     * @returns Original native absence receipt.
     */
    acceptCheckoutStorage?(): Promise<CleanupReceipt>;
}

/** Native node selected by the independent provider capability test. */
interface QualificationNodeRow
{
    /** Inventory node identity. */
    id: string;
    /** Backend providing native capability verification. */
    backend_kind: string;
}

/** Durable Ticket referenced by a process-local wake. */
interface TicketWakeNotice
{
    /** Original Ticket identifier. */
    readonly ticketId: string;
}

/** End input whose Ticket can be changed by the fixture after invocation. */
interface MutableConsumerEndCommand
{
    /** Authenticated Ticket owner. */
    consumerId: string;
    /** Target field controlled by the test. */
    ticketId: string;
    /** Idempotency identity for the end request. */
    key: string;
    /** Original normalized end request. */
    body: Parameters<TicketService["requestConsumerEnd"]>[0]["body"];
}

/** Test input for the domain's frozen retention selection. */
type RetainedEndBody = Parameters<TicketService["requestConsumerEnd"]>[0]["body"] &
    Readonly<Record<"retention", Readonly<Record<string, unknown>>>>;

/** Selected fields from the durable cleanup operation. */
interface CleanupOperationRow
{
    /** Original cleanup operation identifier. */
    readonly id: string;
    /** Allocation control version bound to this operation. */
    readonly control_version: bigint;
    /** Persisted execution state of the operation. */
    readonly state: string;
}

/** Lease state used to compare renewal confirmations in the integration test. */
interface LeaseVersionExpiryRow
{
    /** Lease generation used by the renewal request. */
    readonly generation: bigint;
    /** Current lease revision. */
    readonly version: bigint;
    /** Expiry persisted by SQLite. */
    readonly expires_at_ms: bigint;
}

/**
 * Initializes a fresh database using the real Simulator setup command.
 * @returns The directories, seed identities and a valid ordinary acquire request.
 */
async function seedFixture(): Promise<LeaseFixture>
{
    const root: string = await mkdtemp(join(tmpdir(), "hitchlet-foundation-lease-"));
    const dataDir: string = join(root, "ledger");
    try
    {
        const { stdout }: Readonly<Record<"stdout", string>> = await promisify(execFile)(process.execPath, [resolve("dist/cli/init-simulator.js")], {
            env: { DATA_DIR: dataDir },
        });
        const consumerId: string = seedField(stdout, /Consumer ID: (\S+)/);
        const delegationHolders: readonly [string, string] = [randomUUID(), randomUUID()];
        const middle: string = delegationHolders[0];
        const leaf: string = delegationHolders[1];
        const logto: LeaseFixture["logto"] = await fixtureLogto(join(root, "logto.json"));
        await logto.writeMachines({
            original: { consumerId, scopes: roleScopes("consumer") },
            [middle]: { consumerId: middle, scopes: ["tickets:read", "tickets:write"] },
            [leaf]: { consumerId: leaf, scopes: ["tickets:read", "tickets:write"] },
        });
        return {
            root,
            dataDir,
            simulatorDir: join(root, "simulator"),
            token: await logto.token("original"),
            consumerId,
            logto,
            delegationHolders,
            request: {
                image: { versionId: seedField(stdout, /Image version: (\S+)/) },
                resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
                networkProfileId: seedField(stdout, /Network profile: (\S+)/),
                lease: { requestedSeconds: 900, maximumLifetimeSeconds: 3600 },
            },
        };
    }
    catch (error)
    {
        await rm(root, { recursive: true, force: true });
        throw error;
    }
}

/**
 * Reads one field from the fixture setup command without including its output in exceptions.
 * @param output - Captured setup output.
 * @param field - Pattern with a single capture group.
 * @returns The requested fixture field.
 */
function seedField(output: string, field: RegExp): string
{
    const value: string | undefined = output.match(field)?.[1];
    if (value === undefined)
    {
        throw new Error(`Incomplete fixture seed for ${field.source}`);
    }
    return value;
}

/**
 * Opens normal API and worker paths, using an isolated loopback port and file-backed SQLite.
 * @param fixture - The same durable directories must be supplied on reopen.
 * @param fault - Optional Simulator-side fault, scoped to this worker.
 * @param now - Clock for the worker's deadline lane.
 * @param attachToolPack - Optional controlled runtime call for the web integration fixture.
 * @param ticketEvents - Optional process-local lifecycle source supplied to the routes.
 * @param detachToolPack - Optional scoped Runtime detach callback.
 * @returns Controller components and their disposer.
 */
async function openController(
    fixture: LeaseFixture,
    fault: SimulatorFault = "none",
    now: () => number = Date.now,
    attachToolPack?: AttachToolPackAtRuntime,
    ticketEvents?: TicketLifecycleEvents,
    detachToolPack?: DetachToolPackAtRuntime,
): Promise<LeaseController>
{
    const storage: Storage = await (fixture.openStorage ?? openStorage)(fixture.dataDir);
    let application: Awaited<ReturnType<typeof buildApp>> | undefined;
    try
    {
        const installation: Readonly<Record<"installation_id", string>> | undefined = await storage.get(
            "SELECT installation_id FROM installations WHERE singleton=1",
        );
        if (installation === undefined)
        {
            throw new Error("No Simulator installation in fixture");
        }
        const app: Awaited<ReturnType<typeof buildApp>> = await buildApp(loadConfig({
            HOST: "127.0.0.1",
            LOG_LEVEL: "silent",
            DATA_DIR: fixture.dataDir,
            HITCHLET_LOGTO_FILE: fixture.logto.configFile,
            SIMULATOR_DATA_DIR: fixture.simulatorDir,
            EXECUTION_MODE: "simulator",
            ...(attachToolPack ? {
                HITCHLET_TOOL_PACKS_JSON: JSON.stringify({ vscode: `sha256:${"a".repeat(64)}`, git: `sha256:${"b".repeat(64)}` }),
            } : {}),
        }), { storage, ...(attachToolPack ? { mountToolPack: attachToolPack } : {}), ...(ticketEvents ? { ticketEvents } : {}), ...(detachToolPack ? { unmountToolPack: detachToolPack } : {}) });
        application = app;
        const origin: string = await app.listen({ host: "127.0.0.1", port: 0 });
        return {
            origin,
            storage,
            contracts: new SQLiteHitchletTicketLedger(storage),
            queries: createTicketQueries(storage),
            tickets: createTicketService({ storage, installationId: installation.installation_id }),
            leases: createLeaseService(storage),
            worker: createOperationWorker({
                storage,
                installationId: installation.installation_id,
                execution: new PersistentSimulator(fixture.simulatorDir, fault),
                ...(fixture.storageReturn ? { storageReturn: fixture.storageReturn } : {}),
                now,
                ...(ticketEvents ? { events: ticketEvents } : {}),
            }),
            close,
        };
    }
    catch (error)
    {
        await close();
        throw error;
    }

    /**
     * Closes the API connection before shutting down the SQLite worker.
     */
    async function close(): Promise<void>
    {
        try
        {
            await application?.close();
        }
        finally
        {
            await storage.close();
        }
    }
}

/**
 * Sends the real SDK request and loses its response after the server has accepted it.
 * @param target - Exact write endpoint whose accepted response is discarded.
 * @returns A fetch implementation using the ordinary loopback listener.
 */
function dropAcceptedWrite(target: string): typeof fetch
{
    return send;

    /**
     * Drops only successful writes to the selected endpoint.
     * @param input - Real SDK request input.
     * @param init - Real SDK method and headers.
     * @returns The original response for every other request.
     */
    async function send(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
    {
        const request: Request = new Request(input, init);
        const response: Response = await fetch(request);
        if ((request.method === "POST" || request.method === "PATCH") && new URL(request.url).pathname === target && response.ok)
        {
            await response.arrayBuffer();
            throw new TypeError("fixture lost the accepted response");
        }
        return response;
    }
}

/**
 * Gets the exact command a public SDK consumer may replay after transport interruption.
 * @param request - An SDK write with response-loss injection enabled.
 * @returns Prepared request recorded before transmission.
 */
async function lostCommand(request: Promise<unknown>): Promise<RecoverableTicketCommand>
{
    try
    {
        await request;
    }
    catch (error)
    {
        if (error instanceof ComputeClientError && error.code === "NETWORK_RESULT_UNKNOWN" && error.recovery.command !== null)
        {
            return error.recovery.command;
        }
        throw error;
    }
    throw new Error("Fixture expected an unknown result for the accepted write");
}

/**
 * Reads the committed Lease from the application's owner projection.
 * @param controller - Controller whose worker completed provisioning.
 * @param consumerId - Ticket owner.
 * @param ticketId - Original Ticket.
 * @returns The delivered Ticket and Lease.
 */
async function readReady(controller: LeaseController, consumerId: string, ticketId: string): Promise<ReadyTicketView>
{
    return ReadyTicketViewSchema.parse(await controller.queries.get(consumerId, ticketId));
}

/**
 * Reads the number of outstanding capacity claims for one physical Ticket.
 * @param storage - Controller SQLite connection.
 * @param ticketId - Ordinary SDK Ticket identifier.
 * @returns Outstanding claim count.
 */
async function outstanding(storage: Storage, ticketId: string): Promise<bigint>
{
    const result: Readonly<Record<"n", bigint>> | undefined = await storage.get(
        "SELECT count(*) n FROM capacity_claims c JOIN allocations a ON a.id=c.allocation_id WHERE a.ticket_id=? AND c.state<>'released'",
        [ticketId],
    );
    if (result === undefined)
    {
        throw new Error("Missing aggregate result");
    }
    return result.n;
}

it("serves the consumer contract and exposes only current operations", async function testConsumerContractDefault(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    const controller: LeaseController = await openController(fixture, "none", Date.now);
    try
    {
        const client: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const response: Response = await fetch(`${controller.origin}/v1/tickets`, {
            method: "POST",
            headers: { authorization: `Bearer ${fixture.token}`, "content-type": "application/json", "idempotency-key": randomUUID() },
            body: JSON.stringify(fixture.request),
        });
        expect(response.status).toBe(202);
        const location: string | null = response.headers.get("Location");
        expect(location).toMatch(/^\/v1\/tickets\//u);
        const result: unknown = await response.json();
        expect(result).toMatchObject({ ticket: { status: "pending", expiresAt: null } });

        expect((await client.tickets.get(location!.split("/").at(-1)!)).status).toBe("pending");
        const oldRoute: Response = await fetch(`${controller.origin}${location}/renew`, {
            method: "POST",
            headers: { authorization: `Bearer ${fixture.token}`, "content-type": "application/json", "idempotency-key": randomUUID() },
            body: "{}",
        });
        expect(oldRoute.status).toBe(404);

        const specification: Response = await fetch(`${controller.origin}/v1/openapi.json`);
        const document: unknown = await specification.json();
        expect(document).toHaveProperty(["paths", "/v1/tickets/{ticketId}", "patch"]);
        expect(document).not.toHaveProperty(["paths", "/v1/tickets/{ticketId}/renew"]);
        expect(document).toHaveProperty(["paths", "/v1/tickets/{ticketId}/tool-packs/{toolId}", "post"]);
        expect(document).not.toHaveProperty(["paths", "/v1/tickets/{ticketId}/tools/vscode"]);
        expect(document).not.toHaveProperty(["components", "schemas", "VsCodeMountReceipt"]);
    }
    finally
    {
        await controller.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
});

it("accepts only enrolled Tickets after restart and preserves their approved duration", async function testAutomaticAcceptance(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const oneTerm: AcquireRequest = { ...fixture.request, lease: { requestedSeconds: 900 } };
        const automatic: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "automatic-consumer", oneTerm, { automaticLease: true });
        const unenrolled: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "manual-consumer", fixture.request);
        expect(await controller.tickets.acquire(fixture.consumerId, "automatic-consumer", oneTerm, { automaticLease: true }))
            .toMatchObject({ ticketId: automatic.ticketId, replayed: true });
        await expect(controller.tickets.acquire(fixture.consumerId, "automatic-consumer", oneTerm))
            .rejects.toMatchObject({ code: "idempotency_key_reused" });

        await controller.tickets.refreshSimulatorFixtureObservation();
        await controller.tickets.reserveNext();
        await controller.tickets.reserveNext();
        await controller.worker.reconcileBeforeScheduling();
        const before: LeaseVersionExpiryRow | undefined = await controller.storage.get(
            "SELECT generation,version,expires_at_ms FROM leases WHERE ticket_id=?", [automatic.ticketId],
        );
        if (before === undefined)
        {
            throw new Error("No automatic lease was provisioned");
        }
        expect(await controller.contracts.read(automatic.ticketId)).toMatchObject({ status: TicketStatus.Offered });
        await expect(controller.leases.renew(fixture.consumerId, automatic.ticketId, "manual-override", {
            generation: Number(before.generation), expectedLeaseVersion: Number(before.version),
        })).rejects.toMatchObject({ code: "lease_not_renewable" });

        await controller.close();
        controller = await openController(fixture);
        const lifecycle: ConsumerTicketLifecycle = createConsumerTicketLifecycle(controller.storage, controller.leases);
        await lifecycle.reconcile();
        expect(await controller.leases.reconcilePending()).toBe(1);
        expect(await controller.contracts.read(automatic.ticketId)).toMatchObject({ status: TicketStatus.Active });
        expect(await controller.contracts.read(unenrolled.ticketId)).toMatchObject({ status: TicketStatus.Offered });
        expect(await controller.storage.get("SELECT state,expires_at_ms,claimed_at_ms FROM leases WHERE ticket_id=?", [automatic.ticketId]))
            .toEqual({ state: "active", expires_at_ms: before.expires_at_ms, claimed_at_ms: expect.any(BigInt) });
        expect(await controller.storage.get("SELECT state,claimed_at_ms FROM leases WHERE ticket_id=?", [unenrolled.ticketId]))
            .toEqual({ state: "active", claimed_at_ms: null });
        const nearExpiry: number = Number(before.expires_at_ms) - 2_000;
        const lateLeases: LeaseService = createLeaseService(controller.storage, atNearExpiry);
        const lateLifecycle: ConsumerTicketLifecycle = createConsumerTicketLifecycle(controller.storage, lateLeases, atNearExpiry);
        await lateLifecycle.reconcile();
        expect(await lateLeases.reconcilePending()).toBe(0);
        expect(await controller.storage.get("SELECT count(*) n FROM idempotency_keys WHERE ticket_id=? AND route_scope='tickets.lease_automatic'", [automatic.ticketId]))
            .toEqual({ n: 1n });

        /**
         * Moves the lease scan close to the single approved interval's expiry.
         * @returns Test clock time in Unix milliseconds.
         */
        function atNearExpiry(): number
        {
            return nearExpiry;
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

/** An authenticated downstream consumer created for the delegation fixture. */
interface DelegationHolder
{
    /** Identity referenced by the parent grant. */
    readonly id: string;
    /** Public client authenticated as this holder. */
    readonly client: HitchletClient;
}

/**
 * Adds a distinct holder with the fixture's existing image and node grants.
 * @param controller - Live disposable Controller.
 * @param fixture - Owns the issuer and the base Consumer grants.
 * @param id - Bound Logto client and distinct Consumer identity.
 * @returns The new Consumer and its SDK.
 */
async function createDelegationHolder(
    controller: LeaseController,
    fixture: LeaseFixture,
    id: string,
): Promise<DelegationHolder>
{
    const now: number = Date.now();
    await controller.storage.batchTransaction([
        {
            kind: "run",
            sql: "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) SELECT ?,?,'agent','consumer',authorization_json,quota_json,?,? FROM consumers WHERE id=?",
            params: [id, id, now, now, fixture.consumerId],
            expectChanges: 1,
        },
    ]);
    return {
        id,
        client: new HitchletClient(controller.origin, { auth: { kind: "bearer", token: () => fixture.logto.token(id) } }),
    };
}

/**
 * Provisions and accepts one environment using the same scheduler and lease lane as ordinary Tickets.
 * @param controller - Live disposable Controller.
 * @param ticketId - Accepted Ticket expected at the head of the test queue.
 */
async function provisionDelegationFixture(controller: LeaseController, ticketId: string): Promise<void>
{
    await controller.tickets.refreshSimulatorFixtureObservation();
    expect(await controller.tickets.reserveNext()).toMatchObject({ ticketId });
    await controller.worker.reconcileBeforeScheduling();
    await createConsumerTicketLifecycle(controller.storage, controller.leases).reconcile();
    await controller.leases.reconcilePending();
    expect(await controller.contracts.read(ticketId)).toMatchObject({ status: TicketStatus.Active });
}

it("issues three levels in one Foundation ledger and settles them from the leaf", checkDelegationBranch, 20_000);

/**
 * Covers public grant replay, audience scoping, and the physical and contract return order.
 */
async function checkDelegationBranch(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture, "none", Date.now);
        const root: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const middle: DelegationHolder = await createDelegationHolder(controller, fixture, fixture.delegationHolders[0]);
        const leaf: DelegationHolder = await createDelegationHolder(controller, fixture, fixture.delegationHolders[1]);
        const rootId: string = (await root.tickets.acquire({ ...fixture.request, delegable: true })).ticket.id;
        await provisionDelegationFixture(controller, rootId);

        const grant: Parameters<HitchletClient["ticketDelegations"]["grant"]>[1] = { recipientId: middle.id, request: { ...fixture.request, delegable: true } };
        await expect(root.ticketDelegations.grant(rootId, { ...grant, recipientId: randomUUID() })).rejects.toMatchObject({ statusCode: 404 });
        const rejectedGrant: Parameters<HitchletClient["ticketDelegations"]["grant"]>[1] = {
            ...grant,
            request: { ...grant.request, image: { versionId: randomUUID() } },
        };
        await expect(root.ticketDelegations.grant(rootId, rejectedGrant, { idempotencyKey: "rejected-grant" }))
            .rejects.toMatchObject({ code: "invalid_request", operationOutcome: "rejected" });
        await controller.storage.run("UPDATE consumers SET status='disabled',version=version+1 WHERE id=?", [middle.id]);
        await expect(root.ticketDelegations.grant(rootId, rejectedGrant, { idempotencyKey: "rejected-grant" }))
            .rejects.toMatchObject({ code: "invalid_request", operationOutcome: "rejected" });
        await expect(root.ticketDelegations.grant(rootId, {
            ...grant,
            recipientId: randomUUID(),
        }, { idempotencyKey: "rejected-grant" })).rejects.toMatchObject({ code: "idempotency_key_reused" });
        await controller.storage.run("UPDATE consumers SET status='active',version=version+1 WHERE id=?", [middle.id]);
        const middleQuota: unknown = (await controller.storage.get("SELECT quota_json FROM consumers WHERE id=?", [middle.id]))?.quota_json;
        if (typeof middleQuota !== "string")
        {
            throw new Error("Missing recipient quota fixture");
        }
        await controller.storage.run("UPDATE consumers SET quota_json=json_set(quota_json,'$.maxLeaseTtlSeconds',300),version=version+1 WHERE id=?", [middle.id]);
        const quotaGrant: Promise<TicketDelegationReceipt> = root.ticketDelegations.grant(rootId, grant, { idempotencyKey: "reject-recipient-quota" });
        await expect(quotaGrant).rejects.toMatchObject({ code: "invalid_request", operationOutcome: "rejected" });
        await expect(quotaGrant).rejects.toHaveProperty("details", {});
        await controller.storage.run("UPDATE consumers SET quota_json=?,version=version+1 WHERE id=?", [middleQuota, middle.id]);
        const middleReceipt: TicketDelegationReceipt = await root.ticketDelegations.grant(rootId, grant, { idempotencyKey: "middle-grant" });
        const middleId: string = middleReceipt.ticketId;
        expect(await root.ticketDelegations.grant(rootId, grant, { idempotencyKey: "middle-grant" })).toEqual({ ...middleReceipt, replayed: true });
        await expect(root.ticketDelegations.grant(rootId, { ...grant, recipientId: leaf.id }, { idempotencyKey: "exceeds-sibling-budget" })).rejects.toMatchObject({
            statusCode: 409,
        });
        await expect(root.tickets.get(middleId)).rejects.toMatchObject({ statusCode: 404 });
        await provisionDelegationFixture(controller, middleId);

        const leafReceipt: TicketDelegationReceipt = await middle.client.ticketDelegations.grant(middleId, { recipientId: leaf.id, request: fixture.request });
        const leafId: string = leafReceipt.ticketId;
        await provisionDelegationFixture(controller, leafId);
        const leafAccessKey: string = "delegated-access";
        const leafAccess: Awaited<ReturnType<HitchletClient["ticketCapabilities"]["getAccess"]>> = await leaf.client.ticketCapabilities.getAccess(leafId, { idempotencyKey: leafAccessKey });
        expect(await leaf.client.ticketCapabilities.getAccess(leafId, { idempotencyKey: leafAccessKey })).toEqual(leafAccess);
        expect(await controller.storage.get("SELECT response_status,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.access' AND idempotency_key=?", [leaf.id, leafAccessKey]))
            .toEqual({ response_status: 200n, safe_response_json: JSON.stringify({ ticketId: leafId }) });
        expect(await controller.contracts.read(leafId)).toMatchObject({ parentId: middleId });
        expect(await controller.contracts.read(middleId)).toMatchObject({ parentId: rootId });
        expect(await controller.storage.all("SELECT id FROM foundation_ticket_ledgers")).toEqual([{ id: rootId }]);
        expect(await root.ticketDelegations.list(rootId)).toMatchObject([{ ticketId: middleId }]);
        await expect(root.ticketDelegations.recall(rootId, leafId)).rejects.toMatchObject({ statusCode: 404 });
        await expect(root.ticketDelegations.recall(rootId, middleId)).resolves.toMatchObject({ phase: "releasing" });
        expect(await controller.storage.get(
            "SELECT actor_type,actor_id FROM audit_entries WHERE target_id=? AND action='ticket.delegation.recall'",
            [middleId],
        )).toEqual({ actor_type: "consumer", actor_id: fixture.consumerId });

        await root.tickets.end(rootId);
        for (let pass: number = 0; pass < 3; pass++)
        {
            await controller.worker.reconcileBeforeScheduling();
            await controller.worker.reconcileExpiries();
        }
        expect(await controller.storage.all(
            "SELECT aggregate_id AS id FROM events WHERE event_type='ticket.released' AND aggregate_id IN (?,?,?) ORDER BY events.id",
            [rootId, middleId, leafId],
        )).toEqual([{ id: leafId }, { id: middleId }, { id: rootId }]);
        for (const id of [rootId, middleId, leafId])
        {
            expect(await outstanding(controller.storage, id)).toBe(0n);
            expect(await controller.contracts.read(id)).toMatchObject({ status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Recalled } });
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}

it("recovers original provisioning and cleanup when committed Ticket wakes are not consumed", async function testMissingWakes(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    const events: TicketLifecycleEvents = new TicketLifecycleEvents();
    const queued: string[] = [];
    const provisioned: string[] = [];
    const closing: string[] = [];
    events.subscribe(TicketLifecycleEvent.Queued, recordQueued);
    events.subscribe(TicketLifecycleEvent.Provisioned, recordProvisioned);
    events.subscribe(TicketLifecycleEvent.Closing, recordClosing);
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture, "none", Date.now, undefined, events);
        const client: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const original: ConsumerAcquireReceipt = await client.tickets.acquire(fixture.request, { idempotencyKey: "missing-wake-acquire" });
        const ticketId: string = original.ticket.id;
        const replay: ConsumerAcquireReceipt = await client.tickets.acquire(fixture.request, { idempotencyKey: "missing-wake-acquire" });
        expect(replay.ticket.id).toBe(ticketId);
        expect(queued).toEqual([ticketId]);
        expect((await client.tickets.get(ticketId)).status).toBe("pending");

        await controller.close();
        controller = await openController(fixture, "none", Date.now, undefined, events);
        const resumedClient: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        await controller.tickets.refreshSimulatorFixtureObservation();
        const reserved: Awaited<ReturnType<TicketService["reserveNext"]>> = await controller.tickets.reserveNext();
        expect(reserved).toMatchObject({ ticketId });
        expect(await controller.tickets.reserveNext()).toBeNull();
        await controller.worker.reconcileBeforeScheduling();
        expect(provisioned).toEqual([ticketId]);
        const lifecycle: ConsumerTicketLifecycle = createConsumerTicketLifecycle(controller.storage, controller.leases);
        await lifecycle.reconcile();
        await controller.leases.reconcilePending();
        expect((await resumedClient.tickets.get(ticketId)).status).toBe("ready");
        expect(await outstanding(controller.storage, ticketId)).toBe(1n);

        await resumedClient.tickets.end(ticketId, { idempotencyKey: "missing-wake-return" });
        await resumedClient.tickets.end(ticketId, { idempotencyKey: "missing-wake-return" });
        expect(closing).toEqual([ticketId]);
        expect((await resumedClient.tickets.get(ticketId)).status).toBe("closing");

        await controller.close();
        controller = await openController(fixture);
        await controller.worker.reconcileCleanupLane();
        const finishedClient: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        expect((await finishedClient.tickets.get(ticketId)).status).toBe("closed");
        expect(await outstanding(controller.storage, ticketId)).toBe(0n);
        expect(await controller.storage.all(
            "SELECT o.kind, o.state FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind LIKE 'allocation.%' ORDER BY o.kind",
            [ticketId],
        )).toEqual([
            { kind: "allocation.cleanup", state: "succeeded" },
            { kind: "allocation.provision", state: "succeeded" },
        ]);
        const historyHeaders: RequestInit = { headers: { authorization: `Bearer ${fixture.token}` } };
        const eventUrl: string = `${controller.origin}/v1/tickets/${ticketId}/events`;
        const firstResponse: Response = await fetch(`${eventUrl}?limit=1`, historyHeaders);
        expect(firstResponse.status).toBe(200);
        const firstPage: CursorPage<ResourceEvent> = ResourceEventPageSchema.parse(await firstResponse.json());
        expect(firstPage.nextCursor).toBe(firstPage.items[0]?.id);
        const globalResponse: Response = await fetch(`${controller.origin}/v1/events?ticketId=${ticketId}&limit=1`, historyHeaders);
        expect(globalResponse.status).toBe(200);
        expect(await globalResponse.json()).toEqual(firstPage);
        const continuation: Response = await fetch(`${eventUrl}?after=${firstPage.nextCursor}`, historyHeaders);
        expect(continuation.status).toBe(200);
        const laterEvents: CursorPage<ResourceEvent> = ResourceEventPageSchema.parse(await continuation.json());
        expect(laterEvents.items.some(isOriginalDelivery)).toBe(true);
    }
    finally
    {
        await controller?.close();
        events.dispose();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Identifies the committed delivery in the same Ticket history.
     * @param event - A decoded resource event from the continuation page.
     * @returns Whether the event reports Ticket readiness.
     */
    function isOriginalDelivery(event: ResourceEvent): boolean
    {
        return event.eventType === "ticket.ready";
    }

    /**
     * Observes the durable request without scheduling it.
     * @param notice - Original Ticket signalled by the request workflow.
     */
    function recordQueued(notice: TicketWakeNotice): void
    {
        queued.push(notice.ticketId);
    }

    /**
     * Observes the verified environment without confirming the lease.
     * @param notice - Original Ticket signalled by the delivery workflow.
     */
    function recordProvisioned(notice: TicketWakeNotice): void
    {
        provisioned.push(notice.ticketId);
    }

    /**
     * Observes the durable return request without scheduling its cleanup.
     * @param notice - Original Ticket signalled by the return workflow.
     */
    function recordClosing(notice: TicketWakeNotice): void
    {
        closing.push(notice.ticketId);
    }
}, 15_000);

/**
 * Identifies the established delivery batch by its last durable effect.
 * @param statement - A write from the original transaction.
 * @returns Whether the write inserts a public readiness event.
 */
function writesReadyEvent(statement: Statement): boolean
{
    return statement.sql.includes("'ticket.ready'");
}

/**
 * Observes the records covered by the atomic tenant delivery.
 * @param storage - Controller connection whose write batch is under observation.
 * @param ticketId - Original Ticket receiving the environment.
 * @returns The joined Ticket, Lease, Allocation, capacity claim and operation.
 */
function deliverySnapshot(storage: Storage, ticketId: string): Promise<Record<string, SqlValue> | undefined>
{
    return storage.get(
        "SELECT t.phase AS ticket_phase, t.version AS ticket_version, t.ready_at_ms, " +
        "l.state AS lease_state, l.version AS lease_version, l.starts_at_ms, l.claim_by_ms, l.expires_at_ms, l.renew_until_ms, " +
        "c.state AS capacity_state, c.version AS capacity_version, a.manifest_complete, a.manifest_id, a.actual_resources_json, a.version AS allocation_version, " +
        "o.state AS operation_state, o.owner_token, o.locked_until_ms, o.result_json, o.version AS operation_version " +
        "FROM tickets t JOIN allocations a ON a.ticket_id=t.id JOIN leases l ON l.ticket_id=t.id " +
        "JOIN capacity_claims c ON c.allocation_id=a.id JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE t.id=?",
        [ticketId],
    );
}

it("rolls back the verified delivery when its durable ready event cannot commit", async function testDeliveryRollback(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const { storage, tickets, worker }: LeaseController = controller;
        const acquired: AcquireResult = await tickets.acquire(fixture.consumerId, "delivery-rollback", fixture.request);
        await tickets.refreshSimulatorFixtureObservation();
        expect(await tickets.reserveNext()).toMatchObject({ ticketId: acquired.ticketId });
        await storage.run("CREATE TRIGGER reject_test_ready BEFORE INSERT ON events WHEN NEW.event_type='ticket.ready' BEGIN SELECT RAISE(ABORT, 'forced delivery rollback'); END");

        const batch: Storage["batchTransaction"] = storage.batchTransaction.bind(storage);
        let rollback: boolean = false;
        let observationFailure: unknown;
        storage.batchTransaction = observeDelivery;
        await Promise.allSettled([worker.reconcileBeforeScheduling()]);
        if (observationFailure !== undefined)
        {
            throw observationFailure;
        }
        expect(rollback).toBe(true);
        expect((await storage.get("SELECT 1 FROM events WHERE aggregate_id=? AND event_type='ticket.ready'", [acquired.ticketId]))).toBeUndefined();

        /**
         * Inspects all physical records before the worker can handle the failed handoff.
         * @param statements - Original write batch.
         * @returns The underlying transaction result.
         */
        async function observeDelivery(statements: readonly Statement[]): Promise<unknown[]>
        {
            if (!statements.some(writesReadyEvent))
            {
                return batch(statements);
            }
            try
            {
                const before: Record<string, SqlValue> | undefined = await deliverySnapshot(storage, acquired.ticketId);
                expect(before).toMatchObject({
                    ticket_phase: "provisioning", lease_state: "pending",
                    capacity_state: "reserved", operation_state: "running", manifest_complete: 0n,
                });
                const [result]: [PromiseSettledResult<unknown[]>] = await Promise.allSettled([batch(statements)]);
                expect(result).toMatchObject({ status: "rejected", reason: { code: "STORAGE_CONSTRAINT" } });
                if (result.status === "fulfilled")
                {
                    return result.value;
                }
                expect(await deliverySnapshot(storage, acquired.ticketId)).toEqual(before);
                rollback = true;
                return Promise.reject(result.reason);
            }
            catch (error: unknown)
            {
                observationFailure = error;
                throw error;
            }
        }

    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
});

it.each([
    ["rejects delivery when the Ticket provision deadline passes", "UPDATE tickets SET provision_deadline_ms=? WHERE id=?", true],
    ["rejects delivery when the operation deadline passes", "UPDATE operations SET deadline_ms=? WHERE kind='allocation.provision' AND allocation_id=(SELECT id FROM allocations WHERE ticket_id=?)", true],
    ["rejects delivery when the operation owner lock expires", "UPDATE operations SET locked_until_ms=? WHERE kind='allocation.provision' AND allocation_id=(SELECT id FROM allocations WHERE ticket_id=?)", true],
    ["rejects delivery when the initial Lease expires", null, true],
    ["commits delivery while the initial Lease remains valid", null, false],
] as const)("%s while waiting for the SQLite write lock", async function testDeliveryDeadline(_name: string, setDeadline: string | null, expiresWhileWaiting: boolean): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController({ ...fixture, openStorage: openStorageForWriteLockTest });
        const { storage, tickets, worker }: LeaseController = controller;
        const request: AcquireRequest = setDeadline === null ? {
            ...fixture.request, lease: { requestedSeconds: expiresWhileWaiting ? 1 : 20, maximumLifetimeSeconds: 60 },
        } : fixture.request;
        const acquired: AcquireResult = await tickets.acquire(fixture.consumerId, "delivery-deadline", request);
        await tickets.refreshSimulatorFixtureObservation();
        expect(await tickets.reserveNext()).toMatchObject({ ticketId: acquired.ticketId });

        const batch: Storage["batchTransaction"] = storage.batchTransaction.bind(storage);
        let observedHandoff: boolean = false;
        let observationFailure: unknown;
        storage.batchTransaction = observeDelivery;
        await Promise.allSettled([worker.reconcileBeforeScheduling()]);
        if (observationFailure !== undefined)
        {
            throw observationFailure;
        }
        expect(observedHandoff).toBe(true);
        const readyEvent: Record<string, SqlValue> | undefined = await storage.get("SELECT id FROM events WHERE aggregate_id=? AND event_type='ticket.ready'", [acquired.ticketId]);
        if (expiresWhileWaiting)
        {
            expect(readyEvent).toBeUndefined();
        }
        else
        {
            expect(readyEvent).toBeDefined();
        }

        /**
         * Submits the verified handoff while a separate connection holds the write lock.
         * @param statements - The unchanged batch prepared by the delivery adapter.
         * @returns The original storage result.
         */
        async function observeDelivery(statements: readonly Statement[]): Promise<unknown[]>
        {
            if (!statements.some(writesReadyEvent))
            {
                return batch(statements);
            }
            try
            {
                let deadline: number;
                if (setDeadline === null)
                {
                    const leaseWrite: Statement | undefined = statements.find(writesInitialLease);
                    const expires: SqlValue | undefined = leaseWrite?.kind === "run" ? leaseWrite.params?.[2] : undefined;
                    if (typeof expires !== "number")
                    {
                        throw new Error("Test handoff did not include an initial Lease expiry");
                    }
                    deadline = expires;
                }
                else
                {
                    deadline = Date.now() + 750;
                    expect(await storage.run(setDeadline, [deadline, acquired.ticketId])).toMatchObject({ changes: 1n });
                }
                const before: Record<string, SqlValue> | undefined = await deliverySnapshot(storage, acquired.ticketId);
                expect(before).toMatchObject({
                    ticket_phase: "provisioning", lease_state: "pending",
                    capacity_state: "reserved", operation_state: "running", manifest_complete: 0n,
                });

                const blocker: Awaited<ReturnType<typeof holdSqliteWriteLock>> = await holdSqliteWriteLock(join(fixture.dataDir, "hitchlet.sqlite"));
                let result: PromiseSettledResult<unknown[]>;
                try
                {

                    expect(Date.now()).toBeLessThan(deadline);
                    const pending: Promise<[PromiseSettledResult<unknown[]>]> = Promise.allSettled([batch(statements)]);
                    try
                    {
                        const settledWhileLocked: boolean = await Promise.race([
                            pending.then(batchSettled),
                            delay(expiresWhileWaiting ? Math.max(0, deadline - Date.now() + 20) : 20, false),
                        ]);
                        expect(settledWhileLocked).toBe(false);
                        if (expiresWhileWaiting)
                        {
                            expect(Date.now()).toBeGreaterThanOrEqual(deadline);
                        }
                    }
                    finally
                    {
                        await blocker.close();
                    }
                    [result] = await pending;
                }
                finally
                {
                    await blocker.close();
                }
                if (!expiresWhileWaiting)
                {
                    expect(result.status).toBe("fulfilled");
                    expect(await deliverySnapshot(storage, acquired.ticketId)).toMatchObject({
                        ticket_phase: "ready", lease_state: "active", capacity_state: "committed", operation_state: "succeeded", manifest_complete: 1n,
                    });
                    observedHandoff = true;
                    if (result.status === "rejected")
                    {
                        throw result.reason;
                    }
                    return result.value;
                }
                expect(result).toMatchObject({ status: "rejected", reason: { code: "STORAGE_CAS_FAILED" } });
                if (result.status === "fulfilled")
                {
                    return result.value;
                }
                expect(await deliverySnapshot(storage, acquired.ticketId)).toEqual(before);
                observedHandoff = true;
                return Promise.reject(result.reason);
            }
            catch (error: unknown)
            {
                observationFailure = error;
                throw error;
            }
        }

        /**
         * Distinguishes an early result from reaching the deadline with the writer blocked.
         * @returns Whether SQLite already returned the attempted batch result.
         */
        function batchSettled(): true
        {
            return true;
        }

        /**
         * Finds the original initial Lease write in the delivered handoff.
         * @param statement - Candidate from the delivery transaction.
         * @returns Whether the statement opens the original Lease window.
         */
        function writesInitialLease(statement: Statement): boolean
        {
            return statement.kind === "run" && statement.sql.startsWith("UPDATE leases SET state='active',starts_at_ms=");
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 10_000);

it("records an access receipt only if the original Lease remains usable under the SQLite write lock", async function testAccessReceiptDeadline(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController({ ...fixture, openStorage: openStorageForWriteLockTest });
        const current: LeaseController = controller;
        const { storage, origin }: LeaseController = current;
        const sdk: HitchletClient = new HitchletClient(origin, { auth: { kind: "bearer", token: fixture.token } });
        const acquired: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, { idempotencyKey: "locked-access-fixture" });
        const ticketId: string = acquired.ticket.id;
        await provisionDelegationFixture(current, ticketId);
        const goodKey: string = "original-access-receipt";
        const expiryKey: string = "expired-before-receipt";
        const grant: Awaited<ReturnType<HitchletClient["ticketCapabilities"]["getAccess"]>> = await sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: goodKey });
        expect(await sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: goodKey })).toEqual(grant);
        expect(await readAccessReceipt(goodKey)).toEqual({ response_status: 200n, safe_response_json: JSON.stringify({ ticketId }) });

        const expires: number = Date.now() + 750;
        await storage.run("UPDATE leases SET expires_at_ms=? WHERE ticket_id=?", [expires, ticketId]);
        const batch: Storage["batchTransaction"] = storage.batchTransaction.bind(storage);
        let prevented: boolean = false;
        storage.batchTransaction = blockAccessReceipt;

        await expect(sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: expiryKey })).rejects.toMatchObject({ code: "lease_not_accessible" });
        expect(prevented).toBe(true);
        expect(await readAccessReceipt(expiryKey)).toEqual({ response_status: null, safe_response_json: null });

        /**
         * Reads only the persistable Access receipt from the normal idempotency ledger.
         * @param key - Key used for the original Access command.
         * @returns Status and safe response, whether completed or pending.
         */
        function readAccessReceipt(key: string): Promise<Record<string, SqlValue> | undefined>
        {
            return storage.get("SELECT response_status,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.access' AND idempotency_key=?", [fixture.consumerId, key]);
        }

        /**
         * Holds an independent writer until the originally authorized window has expired.
         * @param statements - Original Access completion batch.
         * @returns The batch result after releasing the independent write lock.
         */
        async function blockAccessReceipt(statements: readonly Statement[]): Promise<unknown[]>
        {
            if (!statements.some(isExpiredAccessReceipt))
            {
                return batch(statements);
            }
            const blocker: Awaited<ReturnType<typeof holdSqliteWriteLock>> = await holdSqliteWriteLock(join(fixture.dataDir, "hitchlet.sqlite"));
            try
            {

                const pending: Promise<[PromiseSettledResult<unknown[]>]> = Promise.allSettled([batch(statements)]);
                try
                {
                    expect(Date.now()).toBeLessThan(expires);
                    await delay(Math.max(0, expires - Date.now() + 20));
                }
                finally
                {
                    await blocker.close();
                }
                const [result]: [PromiseSettledResult<unknown[]>] = await pending;
                if (result.status === "fulfilled")
                {
                    return result.value;
                }
                expect(result.reason).toMatchObject({ code: "STORAGE_CAS_FAILED" });
                prevented = true;
                throw result.reason;
            }
            finally
            {
                await blocker.close();
            }
        }

        /**
         * Identifies the expiry scenario's original command completion.
         * @param statement - Candidate transaction statement.
         * @returns Whether the statement would record successful expiry-key access.
         */
        function isExpiredAccessReceipt(statement: Statement): boolean
        {
            return statement.kind === "run" && statement.sql.startsWith("UPDATE idempotency_keys SET response_status=") && statement.params?.includes(expiryKey) === true;
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 10_000);

it("keeps return atomic when the cleanup owner expires while waiting for the SQLite write lock", async function testCleanupOwnerExpiry(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    let clockOffsetMs: number = 0;
    try
    {
        const running: LeaseController = await openController({ ...fixture, openStorage: openStorageForWriteLockTest }, "none", readClock);
        controller = running;
        const { storage, tickets, worker }: LeaseController = running;
        const sdk: HitchletClient = new HitchletClient(running.origin, { auth: { kind: "bearer", token: fixture.token } });
        const ticketId: string = (await sdk.tickets.acquire(fixture.request, { idempotencyKey: "cleanup-owner-expiry" })).ticket.id;
        await tickets.refreshSimulatorFixtureObservation();
        expect(await tickets.reserveNext()).toMatchObject({ ticketId });
        await worker.reconcileBeforeScheduling();
        await createConsumerTicketLifecycle(storage, running.leases).reconcile();
        expect(await running.leases.reconcilePending()).toBe(1);
        const environmentId: string | null | undefined = (await sdk.tickets.get(ticketId)).environmentId;
        if (!environmentId)
        {
            throw new Error("Ticket did not deliver an Environment");
        }
        await sdk.tickets.end(ticketId, { idempotencyKey: "cleanup-owner-end" });
        await worker.reconcileExpiries();
        expect(await running.contracts.read(ticketId)).toMatchObject({ status: TicketStatus.Recalling, settlement: null });

        const cleanup: Readonly<Record<"id", string>> | undefined = await storage.get(
            "SELECT o.id FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind='allocation.cleanup'",
            [ticketId],
        );
        if (!cleanup)
        {
            throw new Error("Ticket did not record a cleanup operation");
        }
        const batch: Storage["batchTransaction"] = storage.batchTransaction.bind(storage);
        let observedRollback: boolean = false;
        let observationFailure: unknown;
        storage.batchTransaction = observeCleanup;
        try
        {
            await worker.run(cleanup.id);
        }
        finally
        {
            storage.batchTransaction = batch;
        }
        if (observationFailure !== undefined)
        {
            throw observationFailure;
        }
        expect(observedRollback).toBe(true);
        expect(await outstanding(storage, ticketId)).toBe(1n);
        expect(await sdk.environments.get(environmentId)).toMatchObject({ lifecycle: { phase: "reclaiming", returnProgress: "blocked" } });
        expect(await running.contracts.read(ticketId)).toMatchObject({ status: TicketStatus.Recalling, settlement: null });

        clockOffsetMs = 3_000;
        expect(await worker.run(cleanup.id)).toBe(true);
        await worker.reconcileExpiries();
        expect(await sdk.tickets.get(ticketId)).toMatchObject({ status: "closed" });
        expect(await outstanding(storage, ticketId)).toBe(0n);
        expect(await running.contracts.read(ticketId)).toMatchObject({
            status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Recalled },
        });
        expect(await storage.get("SELECT count(*) AS n FROM events WHERE aggregate_id=? AND event_type='ticket.released'", [ticketId]))
            .toEqual({ n: 1n });

        /**
         * Holds the native SQLite write lock past the claimed owner's expiry to force the stale attempt.
         * @param statements - The original cleanup and release transaction.
         * @returns The transaction result passed back to the original worker.
         */
        async function observeCleanup(statements: readonly Statement[]): Promise<unknown[]>
        {
            if (!statements.some(writesReleasedEvent) || !cleanup || !environmentId)
            {
                return batch(statements);
            }
            try
            {
                const expiry: number = Date.now() + 750;
                expect(await storage.run("UPDATE operations SET locked_until_ms=? WHERE id=?", [expiry, cleanup.id])).toMatchObject({ changes: 1n });
                const before: Record<string, SqlValue> | undefined = await returnSnapshot();
                expect(before).toMatchObject({ ticket_phase: "releasing", lease_state: "revoking", capacity_state: "committed", operation_state: "running" });
                expect(await sdk.environments.get(environmentId)).toMatchObject({ lifecycle: { phase: "reclaiming", returnProgress: "running" } });
                const blocker: Awaited<ReturnType<typeof holdSqliteWriteLock>> = await holdSqliteWriteLock(join(fixture.dataDir, "hitchlet.sqlite"));
                let pending: Promise<[PromiseSettledResult<unknown[]>]>;
                try
                {

                    expect(Date.now()).toBeLessThan(expiry);
                    pending = Promise.allSettled([batch(statements)]);
                    const settledWhileLocked: boolean = await Promise.race([
                        pending.then((): true => true),
                        delay(Math.max(0, expiry - Date.now() + 20), false),
                    ]);
                    expect(settledWhileLocked).toBe(false);
                }
                finally
                {
                    await blocker.close();
                }
                const [result]: [PromiseSettledResult<unknown[]>] = await pending;
                expect(result).toMatchObject({ status: "rejected", reason: { code: "STORAGE_CAS_FAILED" } });
                expect(await returnSnapshot()).toEqual(before);
                expect(await sdk.environments.get(environmentId)).toMatchObject({ lifecycle: { phase: "reclaiming", returnProgress: "pending" } });
                expect(await storage.get("SELECT 1 FROM events WHERE aggregate_id=? AND event_type='ticket.released'", [ticketId])).toBeUndefined();
                observedRollback = true;
                return result.status === "fulfilled" ? result.value : Promise.reject(result.reason);
            }
            catch (error: unknown)
            {
                observationFailure = error;
                throw error;
            }
        }

        /**
         * Reads the rows covered by the physical return write before deferral can run.
         * @returns Original operation, Ticket, Lease, allocation and capacity facts.
         */
        function returnSnapshot(): Promise<Record<string, SqlValue> | undefined>
        {
            return storage.get(
                `SELECT t.phase AS ticket_phase,t.version AS ticket_version,l.state AS lease_state,l.version AS lease_version,
                  c.state AS capacity_state,c.version AS capacity_version,a.cleanup_status,a.observed_state,a.version AS allocation_version,
                  o.state AS operation_state,o.version AS operation_version,o.owner_token,o.result_json
                  FROM tickets t JOIN allocations a ON a.ticket_id=t.id JOIN leases l ON l.ticket_id=t.id
                  JOIN capacity_claims c ON c.allocation_id=a.id JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.cleanup'
                  WHERE t.id=?`,
                [ticketId],
            );
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Recognizes the final effect of the original cleanup transaction.
     * @param statement - A statement passed to the storage adapter.
     * @returns Whether the statement records durable Ticket release.
     */
    function writesReleasedEvent(statement: Statement): boolean
    {
        return statement.sql.includes("'ticket.released'");
    }

    /**
     * Advances the worker to the original operation retry window.
     * @returns The time observed by the fixture's operation worker.
     */
    function readClock(): number
    {
        return Date.now() + clockOffsetMs;
    }
}, 10_000);

it("keeps the original Ticket when a direct end caller changes its argument during the journal read", async function testEndIdentitySnapshot(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const first: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "original-end-target", fixture.request, { automaticLease: true });
        const other: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "different-end-target", fixture.request, { automaticLease: true });
        const command: MutableConsumerEndCommand = {
            consumerId: fixture.consumerId,
            ticketId: first.ticketId,
            key: "asynchronous-end",
            body: { desiredState: "closed" },
        };
        const ended: ReturnType<TicketService["requestConsumerEnd"]> = controller.tickets.requestConsumerEnd(command);
        command.ticketId = other.ticketId;
        expect(await ended).toMatchObject({ id: first.ticketId, phase: "released" });
        expect(await controller.tickets.requestConsumerEnd({ ...command, ticketId: first.ticketId }))
            .toMatchObject({ id: first.ticketId, phase: "released" });
        const client: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        expect((await client.tickets.get(other.ticketId)).status).toBe("pending");
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("renews without a consumer command only to the explicit lifetime horizon", async function testAutomaticRenewal(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    let clock: number = Date.now();
    try
    {
        controller = await openController(fixture);
        const request: AcquireRequest = { ...fixture.request, lease: { requestedSeconds: 60, maximumLifetimeSeconds: 150 } };
        const automatic: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "automatic-renewal", request, { automaticLease: true });
        await controller.tickets.refreshSimulatorFixtureObservation();
        expect(await controller.tickets.reserveNext()).toMatchObject({ ticketId: automatic.ticketId });
        await controller.worker.reconcileBeforeScheduling();

        const initial: Readonly<Record<"starts_at_ms" | "expires_at_ms" | "renew_until_ms", bigint>> | undefined = await controller.storage.get(
            "SELECT starts_at_ms,expires_at_ms,renew_until_ms FROM leases WHERE ticket_id=?", [automatic.ticketId],
        );
        if (initial === undefined)
        {
            throw new Error("No bounded automatic lease was provisioned");
        }
        expect(initial.expires_at_ms - initial.starts_at_ms).toBe(60_000n);
        expect(initial.renew_until_ms - initial.starts_at_ms).toBe(150_000n);

        const leases: LeaseService = createLeaseService(controller.storage, readClock);
        const lifecycle: ConsumerTicketLifecycle = createConsumerTicketLifecycle(controller.storage, leases, readClock);
        clock = Number(initial.starts_at_ms);
        await lifecycle.reconcile();
        expect(await leases.reconcilePending()).toBe(1);
        const accepted: HitchletLeaseContract | undefined = await controller.contracts.read(automatic.ticketId);
        expect(accepted).toMatchObject({ status: TicketStatus.Active });

        clock = Number(initial.expires_at_ms) - 30_001;
        await lifecycle.reconcile();
        expect(await leases.reconcilePending()).toBe(0);

        clock = Number(initial.expires_at_ms) - 15_000;
        await lifecycle.reconcile();
        expect(await leases.reconcilePending()).toBe(1);
        const firstRenewedUntil: number = clock + 60_000;
        expect(await controller.storage.get("SELECT expires_at_ms FROM leases WHERE ticket_id=?", [automatic.ticketId]))
            .toEqual({ expires_at_ms: BigInt(firstRenewedUntil) });

        clock = firstRenewedUntil - 10_000;
        await lifecycle.reconcile();
        expect(await leases.reconcilePending()).toBe(1);
        expect(await controller.storage.get("SELECT expires_at_ms FROM leases WHERE ticket_id=?", [automatic.ticketId]))
            .toEqual({ expires_at_ms: initial.renew_until_ms });
        expect(await controller.contracts.read(automatic.ticketId)).toEqual(accepted);

        clock = Number(initial.renew_until_ms) - 1;
        await lifecycle.reconcile();
        expect(await leases.reconcilePending()).toBe(0);
        expect(await controller.storage.get("SELECT count(*) n FROM idempotency_keys WHERE ticket_id=? AND route_scope='tickets.lease_automatic'", [automatic.ticketId]))
            .toEqual({ n: 3n });
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Supplies deterministic lease lane time without sleeping.
     * @returns Unix milliseconds for the current test step.
     */
    function readClock(): number
    {
        return clock;
    }
}, 15_000);

it("records a consumer return when acceptance wins the race with early end", async function testConcurrentEnd(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        const running: LeaseController = await openController(fixture);
        controller = running;
        const sdk: HitchletClient = new HitchletClient(running.origin, { auth: { kind: "bearer", token: fixture.token } });
        const ticketId: string = (await sdk.tickets.acquire(fixture.request, { idempotencyKey: "end-claim-race" })).ticket.id;
        await running.tickets.refreshSimulatorFixtureObservation();
        expect(await running.tickets.reserveNext()).toMatchObject({ ticketId });
        await running.worker.reconcileBeforeScheduling();
        const lifecycle: ConsumerTicketLifecycle = createConsumerTicketLifecycle(running.storage, running.leases);
        await lifecycle.reconcile();
        expect(await sdk.tickets.get(ticketId)).toMatchObject({ status: "pending" });

        const originalGet: Storage["get"] = running.storage.get;
        let acceptedDuringEnd: boolean = false;
        running.storage.get = confirmAfterClosingSnapshot;
        expect(await sdk.tickets.end(ticketId, { idempotencyKey: "end-original" })).toMatchObject({
            status: "closing", reason: "consumer_release",
        });
        running.storage.get = originalGet;
        expect(acceptedDuringEnd).toBe(true);
        expect(await sdk.tickets.end(ticketId, { idempotencyKey: "end-another-key" })).toMatchObject({
            status: "closing", reason: "consumer_release",
        });
        expect(await running.storage.all("SELECT json_extract(o.intent_json,'$.reason') reason FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind='allocation.cleanup'", [ticketId]))
            .toEqual([{ reason: "consumer_release" }]);
        expect(await running.storage.all("SELECT json_extract(payload_json,'$.reason') reason FROM events WHERE aggregate_id=? AND event_type='ticket.terminated'", [ticketId]))
            .toEqual([{ reason: "consumer_release" }]);
        await running.worker.reconcileCleanupLane();
        await running.worker.reconcileExpiries();
        expect(await sdk.tickets.get(ticketId)).toMatchObject({ status: "closed", reason: "consumer_release" });
        expect(await outstanding(running.storage, ticketId)).toBe(0n);

        /**
         * Commits acceptance after early end has read its pre-acceptance snapshot.
         * @param sql - Statement sent to the fixture worker.
         * @param params - Statement parameters.
         * @returns Original read before acceptance.
         */
        async function confirmAfterClosingSnapshot<TRow>(sql: string, params?: Parameters<Storage["get"]>[1]): Promise<TRow | undefined>
        {
            const result: TRow | undefined = await originalGet<TRow>(sql, params);
            if (!acceptedDuringEnd && params?.[0] === ticketId && sql.startsWith("SELECT t.phase,t.version,t.consumer_id,a.generation,") && sql.includes("AS first_use_confirmed"))
            {
                acceptedDuringEnd = true;
                expect(await running.leases.reconcilePending()).toBe(1);
            }
            return result;
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("keeps the original Ticket active when renewal wins after the expiry scan", async function testConcurrentExpiry(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        const running: LeaseController = await openController(fixture);
        controller = running;
        const sdk: HitchletClient = new HitchletClient(running.origin, { auth: { kind: "bearer", token: fixture.token } });
        const { ticketId }: AcquireResult = await running.tickets.acquire(fixture.consumerId, "expiry-renewal-race", fixture.request);
        await running.tickets.refreshSimulatorFixtureObservation();
        expect(await running.tickets.reserveNext()).toMatchObject({ ticketId });
        await running.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(running, fixture.consumerId, ticketId);
        const initial: LeaseRenewalResult = await running.leases.renew(fixture.consumerId, ticketId, "expiry-renewal-first-use", {
            generation: ready.lease.generation, expectedLeaseVersion: ready.lease.version, requestedTtlSec: 600,
        });
        expect(initial.outcome).toBe("pending");
        expect(await running.leases.reconcilePending()).toBe(1);

        const claimed: LeaseVersionExpiryRow | undefined = await running.storage.get<LeaseVersionExpiryRow>(
            "SELECT generation,version,expires_at_ms FROM leases WHERE ticket_id=?", [ticketId],
        );
        if (claimed === undefined)
        {
            throw new Error("Expected an active Lease before the deadline scan");
        }
        const renewal: LeaseRenewalResult = await running.leases.renew(fixture.consumerId, ticketId, "concurrent-expiry-renewal", {
            generation: Number(claimed.generation), expectedLeaseVersion: Number(claimed.version), requestedTtlSec: 900,
        });
        expect(renewal.outcome).toBe("pending");

        const deadline: number = Number(claimed.expires_at_ms);
        const originalAll: Storage["all"] = running.storage.all;
        let renewalWon: boolean = false;
        const scanned: Storage = { ...running.storage, all: renewAfterScan };
        const deadlines: TicketDeadlines = new TicketDeadlines(scanned, () => deadline, randomUUID, undefined);
        expect(await deadlines.expireDue()).toBe(0);
        expect(renewalWon).toBe(true);
        expect(await sdk.tickets.get(ticketId)).toMatchObject({ phase: "ready", lease: { state: "active" } });
        expect(await outstanding(running.storage, ticketId)).toBe(1n);
        expect(await running.storage.get(
            "SELECT id FROM events WHERE aggregate_id=? AND event_type='ticket.terminated'", [ticketId],
        )).toBeUndefined();

        /**
         * Runs the existing confirmation after the deadline sweep has seen the previous Lease window.
         * @param sql - Storage statement read by the expiry pass.
         * @param params - Time and other parameters from the expiry pass.
         * @returns Rows from the original consistent read.
         */
        async function renewAfterScan<TRow>(sql: string, params?: Parameters<Storage["all"]>[1]): Promise<TRow[]>
        {
            const rows: TRow[] = await originalAll<TRow>(sql, params);
            if (!renewalWon && rows.length === 1 && sql.startsWith("SELECT t.id,t.phase,t.version,t.queue_deadline_ms,"))
            {
                renewalWon = true;
                expect(await running.leases.reconcilePending()).toBe(1);
                const renewed: LeaseVersionExpiryRow | undefined = await running.storage.get<LeaseVersionExpiryRow>(
                    "SELECT generation,version,expires_at_ms FROM leases WHERE ticket_id=?", [ticketId],
                );
                expect(Number(renewed?.expires_at_ms)).toBeGreaterThan(deadline);
            }
            return rows;
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("continues reserving queued work when a selected ticket is withdrawn concurrently", async function testQueuedCancellation(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        const running: LeaseController = await openController(fixture);
        controller = running;
        const sdk: HitchletClient = new HitchletClient(running.origin, { auth: { kind: "bearer", token: fixture.token } });
        const first: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, { idempotencyKey: "concurrent-cancel-first" });
        const second: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, { idempotencyKey: "concurrent-cancel-second" });
        const originalGet: Storage["get"] = running.storage.get;
        let cancelledTicketId: string | undefined;
        await running.tickets.refreshSimulatorFixtureObservation();
        running.storage.get = cancelBeforeContractRead;

        const reservation: Awaited<ReturnType<TicketService["reserveNext"]>> = await running.tickets.reserveNext();
        const cancelled: string | undefined = cancelledTicketId;
        if (cancelled === undefined)
        {
            throw new Error("Scheduler never read a fixture contract");
        }
        expect([first.ticket.id, second.ticket.id]).toContain(cancelled);
        const remainingTicketId: string = cancelled === first.ticket.id ? second.ticket.id : first.ticket.id;
        expect(reservation).toMatchObject({ ticketId: remainingTicketId });
        expect(await sdk.tickets.get(cancelled)).toMatchObject({ phase: "released" });
        expect(await running.contracts.read(cancelled)).toMatchObject({
            status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Withdrawn },
        });
        expect(await outstanding(running.storage, cancelled)).toBe(0n);
        expect(await outstanding(running.storage, remainingTicketId)).toBe(1n);

        /**
         * Uses an ordinary cancellation after the scheduler takes its queued snapshot.
         * @param sql - Statement sent to the fixture worker.
         * @param params - Statement bindings.
         * @returns The real read after any intervening cancellation completes.
         */
        async function cancelBeforeContractRead<TRow>(sql: string, params?: Parameters<Storage["get"]>[1]): Promise<TRow | undefined>
        {
            const ticketId: SqlValue | undefined = params?.[0];
            if (cancelledTicketId === undefined && typeof ticketId === "string"
                && sql.startsWith("SELECT revision, snapshot_json FROM foundation_ticket_ledgers"))
            {
                cancelledTicketId = ticketId;
                await sdk.tickets.end(ticketId, { idempotencyKey: "cancel-during-reservation" });
                await running.worker.reconcileExpiries();
            }
            return originalGet<TRow>(sql, params);
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("preserves the original contract and public SDK commands across claim, Logto client rotation and Controller reopen", async function testLifecycle(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const lossy: HitchletClient = new HitchletClient(controller.origin, {
            auth: { kind: "bearer", token: fixture.token },
            fetch: dropAcceptedWrite("/v1/tickets"),
        });
        const acquire: RecoverableTicketCommand = await lostCommand(lossy.tickets.acquire(
            fixture.request, { idempotencyKey: "original-acquire" },
        ));
        if (acquire.kind !== "acquire")
        {
            throw new Error("Expected the original acquire command");
        }
        const original: Readonly<Record<"id", string>> | undefined = await controller.storage.get(
            "SELECT id FROM tickets WHERE consumer_id=?", [fixture.consumerId],
        );
        if (original === undefined)
        {
            throw new Error("Accepted acquire must have created its durable ticket");
        }
        const ticketId: string = original.id;
        expect(await controller.contracts.read(ticketId)).toMatchObject({
            id: ticketId, status: TicketStatus.Offered, revision: 1,
        });
        await controller.close();
        await fixture.logto.writeMachines({
            successor: { consumerId: fixture.consumerId, scopes: roleScopes("consumer") },
        });
        const rotatedToken: () => Promise<string> = () => fixture.logto.token("successor");
        controller = undefined;
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: rotatedToken } });
        expect((await sdk.tickets.acquire(acquire.request, { idempotencyKey: acquire.idempotencyKey })).ticket.id).toBe(ticketId);
        expect(await controller.storage.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [fixture.consumerId]))
            .toEqual({ n: 1n });
        const retired: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        await expect(retired.tickets.acquire(acquire.request, { idempotencyKey: acquire.idempotencyKey })).rejects.toMatchObject({ statusCode: 401 });

        await controller.tickets.refreshSimulatorFixtureObservation();
        const reservation: Awaited<ReturnType<TicketService["reserveNext"]>> = await controller.tickets.reserveNext();
        expect(reservation).toMatchObject({ ticketId });
        const underway: HitchletLeaseContract | undefined = await controller.contracts.read(ticketId);
        expect(underway).toMatchObject({
            status: TicketStatus.Offered, revision: 2,
            fulfillment: { evidence: { kind: LeaseContractEvidenceKind.Provision, allocationId: reservation?.allocationId } },
        });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(controller, fixture.consumerId, ticketId);
        await expect(sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: "before-claim" })).rejects.toMatchObject({
            code: "lease_not_accessible",
        });
        await createConsumerTicketLifecycle(controller.storage, controller.leases).reconcile();
        expect((await sdk.tickets.get(ticketId)).lease).toMatchObject({ claimedAt: null, expiresAt: ready.lease.expiresAt });
        expect(await controller.contracts.read(ticketId)).toEqual(underway);
        expect(await controller.leases.reconcilePending()).toBe(1);
        const confirmed: NonNullable<TicketView["lease"]> = (await sdk.tickets.get(ticketId)).lease!;
        expect(confirmed).toMatchObject({
            id: ready.lease.id, claimedAt: expect.any(String),
        });
        expect(await controller.contracts.read(ticketId)).toMatchObject({
            status: TicketStatus.Active, fulfillerId: underway?.fulfillerId,
        });
        expect(await sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: "after-claim" })).toMatchObject({
            leaseId: confirmed.id, leaseVersion: confirmed.version, access: { expiresAt: confirmed.expiresAt },
        });

        const lostRelease: HitchletClient = new HitchletClient(controller.origin, {
            auth: { kind: "bearer", token: rotatedToken },
            fetch: dropAcceptedWrite(`/v1/tickets/${ticketId}`),
        });
        const release: RecoverableTicketCommand = await lostCommand(lostRelease.tickets.end(
            ticketId, { idempotencyKey: "original-release" },
        ));
        if (release.kind !== "end")
        {
            throw new Error("Expected the prepared release command");
        }
        expect(await outstanding(controller.storage, ticketId)).toBe(1n);
        await controller.close();
        controller = undefined;
        controller = await openController(fixture);
        const reopened: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: rotatedToken } });
        expect(await reopened.tickets.end(release.ticketId, { idempotencyKey: release.idempotencyKey })).toMatchObject({ id: ticketId, phase: "releasing" });
        await controller.worker.reconcileExpiries();
        expect(await controller.contracts.read(ticketId)).toMatchObject({
            status: TicketStatus.Recalling, recall: { confirmation: null }, settlement: null,
        });
        await expect(reopened.ticketCapabilities.getAccess(ticketId, { idempotencyKey: "during-return" })).rejects.toMatchObject({
            code: "lease_not_accessible",
        });
        expect(await outstanding(controller.storage, ticketId)).toBe(1n);
        await controller.worker.reconcileBeforeScheduling();
        await controller.worker.reconcileExpiries();
        expect(await reopened.tickets.get(ticketId)).toMatchObject({
            id: ticketId, cleanupStatus: "complete",
        });
        expect(await outstanding(controller.storage, ticketId)).toBe(0n);
        const [cleanup]: readonly CleanupOperationRow[] = await controller.storage.all(
            `SELECT o.id,o.control_version,o.state FROM operations o JOIN allocations a ON a.id=o.allocation_id
             WHERE a.ticket_id=? AND o.kind='allocation.cleanup'`,
            [ticketId],
        );
        if (cleanup === undefined)
        {
            throw new Error("Missing verified cleanup operation");
        }
        expect(cleanup.state).toBe("succeeded");
        const settled: HitchletLeaseContract | undefined = await controller.contracts.read(ticketId);
        expect(settled).toMatchObject({
            status: TicketStatus.Settled,
            recall: { confirmation: { evidence: {
                kind: LeaseContractEvidenceKind.Cleanup, ticketId, leaseId: confirmed.id,
                allocationId: reservation?.allocationId, operationId: cleanup.id, generation: confirmed.generation,
                controlVersion: Number(cleanup.control_version),
            } } },
            settlement: { kind: TicketSettlementKind.Recalled },
        });
        expect(await reopened.tickets.end(release.ticketId, { idempotencyKey: release.idempotencyKey })).toMatchObject({ id: ticketId, phase: "released" });
        await controller.worker.reconcileExpiries();
        expect(await controller.contracts.read(ticketId)).toEqual(settled);
        expect(await controller.storage.get(
            "SELECT count(*) n FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind='allocation.cleanup'",
            [ticketId],
        )).toEqual({ n: 1n });
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("commits retention once and recovers a partial return without holding exited compute", async function testRetainedReturn(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    const simulator: PersistentSimulator = new PersistentSimulator(fixture.simulatorDir);
    let checkoutId: string | undefined;
    const stopPointId: string = randomUUID();
    const replacementId: string = randomUUID();
    let saveOperationId: string | undefined;
    const storageReturn: StorageReturnPort = { reconcile };
    const configured: LeaseFixture = { ...fixture, storageReturn };
    let controller: LeaseController | undefined;
    let staleProgress: CleanupReturnProgress | undefined;
    let handoffCalls: number = 0;
    let offset: number = 0;
    try
    {
        const running: LeaseController = await openController(configured, "none", readClock);
        controller = running;
        const sdk: HitchletClient = new HitchletClient(running.origin, { auth: { kind: "bearer", token: fixture.token } });
        const { ticket: { id: ticketId } }: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, { idempotencyKey: "retain-acquire" });
        await running.tickets.refreshSimulatorFixtureObservation();
        expect(await running.tickets.reserveNext()).toMatchObject({ ticketId });
        // This legacy Simulator setup starts as a temporary environment. Bind one
        // actual Storage disk set so the retained return exercises current authority.
        const { SQLiteCheckoutStorage }: typeof import("@hitchlet/sqlite/checkout-storage") = await import("@hitchlet/sqlite/checkout-storage");
        const row: RetainedBindingRow | undefined = await running.storage.get<RetainedBindingRow>(
            "SELECT a.id AS allocation_id,l.id AS lease_id,o.id AS provision_id,a.generation,a.control_version,t.image_version_id FROM allocations a JOIN tickets t ON t.id=a.ticket_id JOIN leases l ON l.allocation_id=a.id JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE t.id=?", [ticketId]);
        if (!row)
        {
          throw new Error("Missing original Storage binding authority");
        }
        const storage: SQLiteCheckoutStorageType = new SQLiteCheckoutStorage(running.storage);
        const initial: NewStoragePreparation = storage.prepareNew(fixture.consumerId,ticketId,{imageVersionId:row.image_version_id,platform:{kind:"container",os:"linux",architecture:"amd64"},digests:["sha256:"+"a".repeat(64)],workspaceSeeds:[]});
        const bound: ResolvedCheckout = { consumerId:fixture.consumerId,disks:initial.disks,fence:{operationId:row.provision_id,ticketId,leaseId:row.lease_id,allocationId:row.allocation_id,generation:Number(row.generation),controlVersion:Number(row.control_version)},restoreExecution:"off" };
        await running.storage.batchTransaction([...initial.statements,{kind:"run",sql:"INSERT INTO checkout_storage_ticket_bindings VALUES(?,?,?,?,?,?,?)",params:[ticketId,fixture.consumerId,row.allocation_id,row.lease_id,row.provision_id,JSON.stringify(bound),"fixture-fence"]}]);
        await running.worker.reconcileBeforeScheduling();
        await createConsumerTicketLifecycle(running.storage, running.leases).reconcile();
        expect(await running.leases.reconcilePending()).toBe(1);
        expect(await sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: "retain-before-end" })).toMatchObject({ leaseId: expect.any(String) });
        await running.storage.run("UPDATE capacity_pools SET total_cpu_millis=system_cpu_millis+500,total_memory_mib=system_memory_mib+512");
        const successor: AcquireResult = await running.tickets.acquire(fixture.consumerId, "retain-next", fixture.request);
        expect(await running.tickets.reserveNext()).toBeNull();

        const command: Parameters<TicketService["requestConsumerEnd"]>[0] & Readonly<Record<"body", RetainedEndBody>> = {
            consumerId: fixture.consumerId, ticketId, key: "retain-end",
            body: { desiredState: "closed" as const, retention: { mode: "checkout" } },
        };
        const batch: Storage["batchTransaction"] = running.storage.batchTransaction.bind(running.storage);
        running.storage.batchTransaction = async (statements: readonly Statement[]): Promise<unknown[]> =>
        {
            if (statements.some((statement: Statement): boolean => statement.kind === "run" && statement.sql.includes("INSERT INTO operations") && statement.sql.includes("'allocation.cleanup'")))
            {
                return batch([...statements, { kind: "run", sql: "UPDATE operations SET state=state WHERE id=?", params: ["missing-operation"], expectChanges: 1 }]);
            }
            return batch(statements);
        };
        try
        {
            await expect(running.tickets.requestConsumerEnd(command)).rejects.toThrow("Ticket write version changed");
        }
        finally
        {
            running.storage.batchTransaction = batch;
        }
        expect(await running.queries.get(fixture.consumerId, ticketId)).toMatchObject({ phase: "ready" });
        expect(await running.storage.get("SELECT id FROM operations WHERE kind='allocation.cleanup'")).toBeUndefined();
        expect(await running.storage.get("SELECT response_status,operation_id FROM idempotency_keys WHERE route_scope='tickets.end' AND idempotency_key=?", [command.key]))
            .toEqual({ response_status: null, operation_id: null });

        expect(await running.tickets.requestConsumerEnd(command)).toMatchObject({ phase: "releasing" });
        expect(await running.tickets.requestConsumerEnd(command)).toMatchObject({ phase: "releasing" });
        await expect(running.tickets.requestConsumerEnd({ ...command, body: { ...command.body, retention: { mode: "discard" } } }))
            .rejects.toMatchObject({ code: "idempotency_key_reused" });
        await expect(sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: "retain-before-end" })).rejects.toMatchObject({ code: "lease_not_accessible" });
        const operation: Readonly<Record<"id" | "retention" | "save_id" | "checkout_id", string>> | undefined = await running.storage.get(
            `SELECT id,json_extract(intent_json,'$.retention') AS retention,json_extract(intent_json,'$.saveOperationId') AS save_id,
                json_extract(intent_json,'$.saveCheckoutId') AS checkout_id FROM operations WHERE kind='allocation.cleanup'`,
        );
        if (operation === undefined)
        {
            throw new Error("The terminal transaction did not record the cleanup intent");
        }
        expect(JSON.parse(operation.retention)).toEqual({ mode: "checkout" });
        expect(operation.save_id).toEqual(expect.any(String));
        expect(operation.save_id).not.toBe(operation.id);
        expect(operation.checkout_id).toEqual(expect.any(String));
        checkoutId = operation.checkout_id;
        const acceptance: unknown = await running.storage.get("SELECT response_status,operation_id,safe_response_json FROM idempotency_keys WHERE route_scope='tickets.end' AND idempotency_key=?", [command.key]);
        expect(acceptance).toMatchObject({ response_status: 202n, operation_id: operation.id });
        expect(await running.worker.reconcileCleanupLane()).toBe(1);
        expect(await running.storage.get("SELECT cpu_millis,memory_mib,scratch_mib,state FROM capacity_claims")).toEqual({
            cpu_millis: 0n, memory_mib: 0n, scratch_mib: 1n, state: "committed",
        });
        expect(await running.storage.get(`SELECT json_extract(result_json,'$.diagnostic') AS diagnostic,
            json_extract(result_json,'$.returnHandoff') AS handoff FROM operations WHERE kind='allocation.cleanup'`)).toEqual({
            diagnostic: "return_storage_partial", handoff: null,
        });
        expect(await running.queries.get(fixture.consumerId, ticketId)).toMatchObject({ phase: "releasing", cleanupStatus: "blocked" });
        expect(await running.tickets.reserveNext()).toMatchObject({ ticketId: successor.ticketId });

        // A recovered native binding replaces the cleanup control revision and leaves the original Storage intent durable.
        const recoveredAt: number = readClock();
        await running.storage.batchTransaction([
            { kind: "run", sql: "UPDATE allocations SET control_version=control_version+1 WHERE ticket_id=?", params: [ticketId], expectChanges: 1 },
            { kind: "run", sql: "UPDATE operations SET state='cancelled' WHERE id=?", params: [operation.id], expectChanges: 1 },
            {
                kind: "run",
                sql: `INSERT INTO operations(id,installation_id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,
                    generation,control_version,controller_epoch,kind,step_key,dedup_key,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms)
                    SELECT ?,installation_id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,
                    generation,control_version+1,controller_epoch,kind,step_key,allocation_id||':cleanup:'||generation||':'||(control_version+1),
                    request_hash,json_remove(intent_json,'$.retention','$.retainExecution','$.saveOperationId','$.saveCheckoutId','$.saveControlVersion','$.returnLeaseId'),?,?,? FROM operations WHERE id=?`,
                params: [replacementId, recoveredAt, recoveredAt, recoveredAt, operation.id],
                expectChanges: 1,
            },
        ]);

        await running.close();
        controller = undefined;
        offset = 60_000;
        const reopened: LeaseController = await openController(configured, "none", readClock);
        controller = reopened;
        expect(await reopened.worker.reconcileCleanupLane()).toBe(1);
        expect(handoffCalls).toBe(2);
        expect(await reopened.tickets.requestConsumerEnd(command)).toMatchObject({ phase: "released" });
        expect(await reopened.storage.get("SELECT response_status,operation_id,safe_response_json FROM idempotency_keys WHERE route_scope='tickets.end' AND idempotency_key=?", [command.key]))
            .toEqual(acceptance);
        expect(await reopened.storage.get(`SELECT id,state,json_extract(result_json,'$.returnHandoff.saveReceipt.checkoutId') AS checkout_id
            FROM operations WHERE id=?`, [replacementId])).toEqual({ id: replacementId, state: "succeeded", checkout_id: checkoutId });
        expect(await new SQLiteTicketViewReader(reopened.storage).get(fixture.consumerId, ticketId)).toMatchObject({
            ticket: { phase: "released" },
            storageReturn: { saveOperationId: operation.save_id, saveReceipt: { operationId: operation.save_id, checkoutId } },
        });
        expect(await outstanding(reopened.storage, ticketId)).toBe(0n);
        expect(await reopened.storage.get("SELECT count(*) AS n FROM events WHERE aggregate_id=? AND event_type='ticket.released'", [ticketId])).toEqual({ n: 1n });
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Supplies the same cleanup clock across Controller reopen.
     * @returns Milliseconds for due-work and ownership checks.
     */
    function readClock(): number
    {
        return Date.now() + offset;
    }

    /**
     * Simulates a protected Storage retry after confirming native Simulator compute exit.
     * @param input - Exact original operation and native objects presented to Storage.
     * @returns A held partial handoff, followed by the local checkout after reopening.
     */
    async function reconcile(input: StorageReturnRequest): Promise<StorageReturnProgress>
    {
        handoffCalls++;
        expect(input.retention).toMatchObject({ checkout: true, retainExecution: false });
        expect(input.checkoutId).toBe(checkoutId);
        const authorization: ProvisionPlan["cleanupAuthorization"] = input.plan.cleanupAuthorization;
        if (!authorization || !controller)
        {
            throw new Error("The return has no active cleanup owner");
        }
        if (staleProgress !== undefined)
        {
            expect(authorization.cleanupOperationId).toBe(replacementId);
            expect(authorization.ownerToken).not.toBe(staleProgress.token);
            expect(input.fence.operationId).toBe(saveOperationId);
            expect(input.fence.controlVersion).toBe(staleProgress.controlVersion);
            expect(input.plan.identity.controlVersion).toBe(staleProgress.controlVersion + 1);
            const receipt: StorageReturnReceipt["saveReceipt"] & Readonly<Record<string, unknown>> = {
                operationId: input.fence.operationId, stopPointId, checkoutId, kind: "checkout",
                savedAt: new Date(readClock()).toISOString(), workspaces: [],
                system: { versionId: randomUUID(), receiptId: randomUUID() }, execution: { state: "not_requested" },
            };
            const handoff: StorageReturnReceipt = { saveReceipt: receipt, transferredResources: [] };
            await expect(new SQLiteOperationStore(controller.storage, { simulator: true }).recordCleanupReturnProgress({ ...staleProgress, receipt: handoff }))
                .rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
            await simulator.revokeStop(input.plan);
            return { state: "complete", receipt: handoff };
        }
        saveOperationId = input.fence.operationId;
        const ticket: TicketView | null = await controller.queries.get(fixture.consumerId, input.fence.ticketId);
        if (ticket?.phase !== "releasing")
        {
            throw new Error("The original Ticket did not enter return");
        }
        const current: CleanupReturnProgress = {
            operationId: authorization.cleanupOperationId, operationVersion: authorization.operationVersion,
            token: authorization.ownerToken, allocationId: input.fence.allocationId, ticketId: input.fence.ticketId,
            generation: input.fence.generation, controlVersion: input.fence.controlVersion, now: readClock(),
        };
        expect(input.fence.leaseId).toBe(ticket.lease?.id);
        const lifecycle: TicketLifecycle = new TicketLifecycle({ ticketId: ticket.id, phase: ticket.phase, version: ticket.version });
        await expect(new SQLiteOperationStore(controller.storage, { simulator: true }).finishCleanup(
            { ...current, cleanupEvidence: { verifiedAbsentAtMs: readClock() } }, lifecycle.confirmReturn(),
        )).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
        const compute: OwnedResource | undefined = input.plan.cleanupResources?.find((item: OwnedResource): boolean => item.kind === "container");
        if (compute === undefined)
        {
            throw new Error("Simulator compute was missing from the committed journal");
        }
        await simulator.revokeStop(input.plan);
        await simulator.destroy(input.plan, compute);
        expect(await simulator.inspect(input.plan)).toMatchObject({
            presence: "present", evidence: { objects: expect.not.arrayContaining([expect.objectContaining({ id: compute.id })]) },
        });
        const now: number = readClock();
        const computeExit: NonNullable<CleanupReturnProgress["computeExit"]> = { verifiedAtMs: now, evidenceRef: compute.id };
        staleProgress = { ...current, now, computeExit };
        return { state: "partial", computeExit };
    }
}, 15_000);

it("keeps the discard selection frozen by expiry when a retaining end arrives later", async function testExpiryWinsRetention(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    let expiry: number | undefined;
    try
    {
        const running: LeaseController = await openController(fixture, "none", (): number => expiry ?? Date.now());
        controller = running;
        const { ticketId }: AcquireResult = await running.tickets.acquire(fixture.consumerId, "retain-expiry", fixture.request);
        await running.tickets.refreshSimulatorFixtureObservation();
        expect(await running.tickets.reserveNext()).toMatchObject({ ticketId });
        await running.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(running, fixture.consumerId, ticketId);
        expiry = Date.parse(ready.lease.claimBy);
        expect(await running.worker.expireDue()).toBe(1);
        const body: RetainedEndBody = {
            desiredState: "closed", retention: { mode: "versions", system: true, workspaceSlotIds: [] },
        };
        expect(await running.tickets.requestConsumerEnd({ consumerId: fixture.consumerId, ticketId, key: "retention-after-expiry", body }))
            .toMatchObject({ phase: "releasing", terminalReason: "unclaimed_timeout" });
        expect(await running.storage.all(`SELECT json_extract(intent_json,'$.retention.mode') AS retention,
            json_extract(intent_json,'$.reason') AS reason,json_extract(intent_json,'$.saveOperationId') AS save_id
            FROM operations WHERE kind='allocation.cleanup'`))
            .toEqual([{ retention: "discard", reason: "unclaimed_timeout", save_id: null }]);
        expect(await running.worker.reconcileCleanupLane()).toBe(1);
        expect(await outstanding(running.storage, ticketId)).toBe(0n);
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("withdraws a queued contract and retains the claim when an unclaimed environment expires with unknown cleanup", async function testUnclaimedReturns(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const queued: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, { idempotencyKey: "withdraw-queued" });
        expect(await sdk.tickets.end(queued.ticket.id, { idempotencyKey: "ordinary-cancel" })).toMatchObject({
            phase: "released",
        });
        await controller.worker.reconcileExpiries();
        expect(await controller.contracts.read(queued.ticket.id)).toMatchObject({
            status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Withdrawn },
        });
        expect(await controller.storage.get("SELECT id FROM allocations WHERE ticket_id=?", [queued.ticket.id])).toBeUndefined();

        const { ticketId }: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "turn-back-unclaimed-created", fixture.request);
        await controller.tickets.refreshSimulatorFixtureObservation();
        expect(await controller.tickets.reserveNext()).toMatchObject({ ticketId });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(controller, fixture.consumerId, ticketId);
        expect(ready.lease.claimedAt).toBeNull();
        const claimDeadline: number = Date.parse(ready.lease.claimBy);
        await controller.close();
        controller = undefined;
        controller = await openController(fixture, "wrong_runtime", atClaimDeadline);
        expect(await controller.worker.reconcileExpiries()).toBe(1);
        const reopened: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        expect(await reopened.tickets.get(ticketId)).toMatchObject({ phase: "releasing", terminalReason: "unclaimed_timeout" });
        await controller.worker.reconcileCleanupLane();
        await controller.worker.reconcileExpiries();
        expect(await outstanding(controller.storage, ticketId)).toBe(1n);
        expect(await controller.contracts.read(ticketId)).toMatchObject({
            status: TicketStatus.Recalling,
            fulfillment: { commandId: expect.any(String) },
            recall: { confirmation: null },
            settlement: null,
        });

        /**
         * Moves only the worker clock to the exact first-claim deadline.
         * @returns Millisecond deadline from the public lease view.
         */
        function atClaimDeadline(): number
        {
            return claimDeadline;
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("applies Ticket deadlines after image validation errors without scheduling at startup", async function testIndependentDeadlinePasses(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    let workerNow: number = Date.now();
    try
    {
        controller = await openController(fixture, "none", readWorkerClock);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const queued: ConsumerAcquireReceipt = await sdk.tickets.acquire({ ...fixture.request, lease: { ...fixture.request.lease, queueTimeoutSeconds: 60 } }, { idempotencyKey: "validation-error-ticket-expiry" });
        const deadline: Readonly<Record<"queue_deadline_ms", bigint>> | undefined = await controller.storage.get(
            "SELECT queue_deadline_ms FROM tickets WHERE id=?", [queued.ticket.id],
        );
        if (deadline === undefined)
        {
            throw new Error("No queue deadline in fixture");
        }
        workerNow = Number(deadline.queue_deadline_ms);

        const validationError: Error = new Error("image validation scan interrupted");
        const readRows: Storage["all"] = controller.storage.all.bind(controller.storage);
        controller.storage.all = failImageValidationScan;
        const scheduleWork: MockInstance<OperationWorker["reconcileScheduledWork"]> = vi.spyOn(controller.worker, "reconcileScheduledWork");

        await expect(controller.worker.reconcileBeforeScheduling()).rejects.toBe(validationError);
        expect(scheduleWork).not.toHaveBeenCalled();
        expect(await sdk.tickets.get(queued.ticket.id)).toMatchObject({ phase: "released", terminalReason: "queue_timeout" });
        expect(await controller.contracts.read(queued.ticket.id)).toMatchObject({
            status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Withdrawn },
        });

        /**
         * Breaks the image validation deadline query while leaving the Ticket database available.
         * @param sql - Database query.
         * @param params - Bound query values.
         * @returns Result rows for every unaffected read.
         */
        async function failImageValidationScan<TRow>(sql: string, params?: Parameters<Storage["all"]>[1]): Promise<TRow[]>
        {
            if (sql.startsWith("SELECT id,deadline_ms FROM image_validations WHERE state IN"))
            {
                throw validationError;
            }
            return readRows<TRow>(sql, params);
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Gives the worker deterministic time without changing the database clock.
     * @returns The isolated worker clock in milliseconds.
     */
    function readWorkerClock(): number
    {
        return workerNow;
    }
}, 15_000);

it("reconciles later expired Foundation contracts when an earlier ledger cannot be read", async function testIndependentContractTerminations(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const first: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, { idempotencyKey: "contract-expiry-first" });
        const second: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, { idempotencyKey: "contract-expiry-second" });
        const [blockedId, otherId]: readonly [string, string] = first.ticket.id < second.ticket.id
            ? [first.ticket.id, second.ticket.id]
            : [second.ticket.id, first.ticket.id];
        const now: number = Date.now();
        await controller.storage.run("UPDATE tickets SET queue_deadline_ms=? WHERE id IN (?,?)", [now, blockedId, otherId]);
        const deadlines: TicketDeadlines = new TicketDeadlines(controller.storage, (): number => now, randomUUID, undefined);
        expect(await deadlines.expireDue()).toBe(2);

        const ledger: SQLiteHitchletTicketLedger = new SQLiteHitchletTicketLedger(controller.storage);
        const returnEvidence: SQLiteTicketReturnEvidenceSource = new SQLiteTicketReturnEvidenceSource(controller.storage);
        const reconciler: FoundationTicketReturnReconciler = new FoundationTicketReturnReconciler(ledger, returnEvidence);
        const failure: Error = new Error("earlier Foundation ledger cannot be read");
        const read: SQLiteHitchletTicketLedger["read"] = ledger.read.bind(ledger);
        const ledgerReads: MockInstance<SQLiteHitchletTicketLedger["read"]> = vi.spyOn(ledger, "read").mockImplementation(readLedger);
        await expect(reconciler.reconcileTerminations()).rejects.toBe(failure);
        expect(await read(blockedId)).toMatchObject({ status: TicketStatus.Offered });
        expect(await read(otherId)).toMatchObject({
            status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Withdrawn },
        });
        ledgerReads.mockRestore();
        expect(await reconciler.reconcileTerminations()).toBe(1);
        expect(await ledger.read(blockedId)).toMatchObject({
            status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Withdrawn },
        });

        /**
         * Supplies one persistent read failure while leaving the other ledger available.
         * @param ticketId - Original contract identity.
         * @returns The durable contract if its ledger is readable.
         */
        async function readLedger(ticketId: string): Promise<HitchletLeaseContract | undefined>
        {
            if (ticketId === blockedId)
            {
                throw failure;
            }
            return read(ticketId);
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it.each([
    { mode: "the default tool root", profile: { toolPacksEnabled: true } },
    { mode: "a versioned tool session", profile: { toolSession: { required: [] } } },
])("replays generic mounts for $mode across reopen", async function testSameLeaseToolMount({ profile }): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    const operationIds: string[] = [];
    const genericOperationIds: string[] = [];
    const detachOperationIds: string[] = [];
    const containerId: string = "b".repeat(64);
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture, "none", Date.now, mountRuntime, undefined, detachRuntime);
        const sdk: HitchletClient = new HitchletClient(controller.origin, {auth: {kind: "bearer", token: fixture.token}});
        const acquired: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, {idempotencyKey: "tool-test-acquire"});
        const ticketId: string = acquired.ticket.id;
        await controller.tickets.refreshSimulatorFixtureObservation();
        await controller.tickets.reserveNext();
        await controller.worker.reconcileBeforeScheduling();
        await createConsumerTicketLifecycle(controller.storage, controller.leases).reconcile();
        await controller.leases.reconcilePending();
        const ownLease: TicketView = await sdk.tickets.get(ticketId);
        if (ownLease.lease?.claimedAt === null || !ownLease.lease)
        {
            throw new Error("Expected a confirmed fixture lease");
        }
        const body: ToolPackMountRequest = {leaseId: ownLease.lease.id, generation: ownLease.lease.generation};
        const key: Readonly<Record<"idempotencyKey", string>> = {idempotencyKey: "tool-test-install"};
        // The fixture uses the real HTTP/SQLite path. The native effect is isolated behind the approved Runtime callback.
        await controller.storage.run(`INSERT INTO operations(id,installation_id,allocation_id,runtime_identity_id,connection_revision_id,
                image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,
                next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
            SELECT ?,installation_id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,
                controller_epoch,kind,step_key,?,'succeeded',request_hash,json_set(intent_json,'$.executionMode','docker',
                    '$.runtimeConfig',json(?)),
                next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms
            FROM operations WHERE kind='allocation.provision' AND allocation_id=(SELECT id FROM allocations WHERE ticket_id=?)`,
            [randomUUID(), "controlled-tool-test-native-observation", JSON.stringify({ runtimeProfile: profile }), ticketId]);
        await controller.storage.run(`UPDATE managed_resources SET provider_id=? WHERE kind='container'
            AND allocation_id=(SELECT id FROM allocations WHERE ticket_id=?)`, [containerId, ticketId]);
        const initialClient: HitchletClient = new HitchletClient(controller.origin, {auth: {kind: "bearer", token: fixture.token}});
        await expect(initialClient.ticketCapabilities.mountToolPack(ticketId, "vscode", {...body, generation: body.generation + 1}, key))
            .rejects.toMatchObject({statusCode: 412});
        const retired: Response = await fetch(new URL(`/v1/tickets/${ticketId}/tools/vscode`, controller.origin), {
            method: "POST",
            headers: {Authorization: `Bearer ${fixture.token}`, "Content-Type": "application/json", "Idempotency-Key": key.idempotencyKey},
            body: JSON.stringify(body),
        });
        expect(retired.status).toBe(404);
        expect(initialClient.ticketCapabilities).not.toHaveProperty("mountVsCode");
        const lost: Response = await fetch(new URL(`/v1/tickets/${ticketId}/tool-packs/vscode`, controller.origin), {
            method: "POST",
            headers: {Authorization: `Bearer ${fixture.token}`, "Content-Type": "application/json", "Idempotency-Key": key.idempotencyKey},
            body: JSON.stringify(body),
        });
        expect(lost.status).toBe(503);
        expect(await lost.json()).toMatchObject({error: {code: "tool_pack_mount_unconfirmed", retryable: true}});
        expect(await controller.storage.get("SELECT mounted_at_ms FROM ticket_tool_mounts")).toEqual({mounted_at_ms: null});
        await controller.close();
        controller = undefined;
        controller = await openController(fixture, "none", Date.now, mountRuntime, undefined, detachRuntime);
        const resumed: HitchletClient = new HitchletClient(controller.origin, {auth: {kind: "bearer", token: fixture.token}});
        const publicClient: HitchletClient = new HitchletClient(controller.origin, {auth: {kind: "bearer", token: fixture.token}});
        const [left, right]: Awaited<ReturnType<HitchletClient["ticketCapabilities"]["mountToolPack"]>>[] = await Promise.all([
            publicClient.ticketCapabilities.mountToolPack(ticketId, "vscode", body, key),
            publicClient.ticketCapabilities.mountToolPack(ticketId, "vscode", body, key),
        ]);
        expect(left).toEqual(right);
        expect(left).toEqual({
            ...body, ticketId, toolId: "vscode", operationId: operationIds[0], status: "mounted",
            mountPath: "/opt/hitchlet-tools/vscode", digest: `sha256:${"a".repeat(64)}`,
        });
        expect(operationIds).toEqual([operationIds[0], operationIds[0]]);
        const mounted: Awaited<ReturnType<HitchletClient["ticketCapabilities"]["mountToolPack"]>> =
            await publicClient.ticketCapabilities.mountToolPack(ticketId, "git", body, key);
        expect(mounted).toMatchObject({
            ...body, ticketId, toolId: "git", status: "mounted", mountPath: "/opt/hitchlet-tools/git",
            operationId: genericOperationIds[0], digest: `sha256:${"b".repeat(64)}`,
        });
        expect(mounted.operationId).not.toBe(left?.operationId);
        await expect(publicClient.ticketCapabilities.mountToolPack(ticketId, "unregistered", body, key))
            .rejects.toMatchObject({statusCode: 409});
        expect(genericOperationIds).toEqual([mounted.operationId]);
        expect(await controller.storage.get("SELECT count(*) AS mounts FROM ticket_tool_mounts WHERE mounted_at_ms IS NOT NULL")).toEqual({mounts: 2n});
        expect(await resumed.tickets.get(ticketId)).toEqual(ownLease);
        const removal: ToolPackUnmountRequest = { ...body, mountOperationId: mounted.operationId };
        const unloadKey: Readonly<Record<"idempotencyKey", string>> = { idempotencyKey: "git-unload" };
        const reopenedKey: Readonly<Record<"idempotencyKey", string>> = { idempotencyKey: "git-reopen" };
        await expect(publicClient.ticketCapabilities.unmountToolPack(ticketId, "git", removal, unloadKey))
            .rejects.toMatchObject({ statusCode: 409, code: "tool_busy" });
        const lostDetach: Response = await fetch(new URL(`/v1/tickets/${ticketId}/tool-packs/git`, controller.origin), {
            method: "DELETE",
            headers: { Authorization: `Bearer ${fixture.token}`, "Content-Type": "application/json", "Idempotency-Key": unloadKey.idempotencyKey },
            body: JSON.stringify(removal),
        });
        expect(lostDetach.status).toBe(503);
        expect(await lostDetach.json()).toMatchObject({ error: { code: "tool_pack_unmount_unconfirmed", retryable: true } });
        await expect(publicClient.ticketCapabilities.mountToolPack(ticketId, "git", body, reopenedKey))
            .rejects.toMatchObject({ statusCode: 409, code: "tool_pack_transition_pending" });
        const unmounted: ToolPackUnmountReceipt = await publicClient.ticketCapabilities.unmountToolPack(ticketId, "git", removal, unloadKey);
        expect(unmounted).toMatchObject({ ...removal, ticketId, toolId: "git", status: "unmounted", operationId: detachOperationIds[0] });
        expect(new Set<string>(detachOperationIds).size).toBe(1);
        const reopened: Awaited<ReturnType<HitchletClient["ticketCapabilities"]["mountToolPack"]>> = await publicClient.ticketCapabilities.mountToolPack(ticketId, "git", body, reopenedKey);
        expect(reopened.operationId).not.toBe(mounted.operationId);
        expect(await publicClient.ticketCapabilities.unmountToolPack(ticketId, "git", removal, unloadKey)).toEqual(unmounted);
        expect(await publicClient.ticketCapabilities.mountToolPack(ticketId, "git", body, key)).toEqual(mounted);
        const exactReceipt: Awaited<ReturnType<HitchletClient["ticketCapabilities"]["unmountToolPack"]>> =
            await publicClient.ticketCapabilities.unmountToolPack(ticketId, "git", { ...body, operationId: mounted.operationId });
        expect(exactReceipt).toEqual({ ...body, ticketId, toolId: "git", status: "unmounted", operationId: mounted.operationId });
        expect(await controller.storage.get("SELECT operation_id FROM ticket_tool_mounts WHERE tool_id='git'"))
            .toEqual({ operation_id: reopened.operationId });
        expect(detachOperationIds).toHaveLength(3);
        const removeReopened: Parameters<HitchletClient["ticketCapabilities"]["unmountToolPack"]>[2] = {
            ...body, operationId: reopened.operationId,
        };
        const removedReopened: Awaited<ReturnType<HitchletClient["ticketCapabilities"]["unmountToolPack"]>> =
            await publicClient.ticketCapabilities.unmountToolPack(ticketId, "git", removeReopened);
        expect(removedReopened).toEqual({ ...removeReopened, ticketId, toolId: "git", status: "unmounted" });
        expect(await publicClient.ticketCapabilities.unmountToolPack(ticketId, "git", removeReopened)).toEqual(removedReopened);
        expect(detachOperationIds).toHaveLength(4);
        expect(genericOperationIds).toEqual([mounted.operationId, reopened.operationId]);
        const storage: Storage = controller.storage;
        const originalTransaction: Storage["batchTransaction"] = storage.batchTransaction;
        storage.batchTransaction = returnBeforeConfirmation;
        const racingKey: string = "tool-test-return-race";
        await expect(publicClient.ticketCapabilities.mountToolPack(ticketId, "vscode", body, {idempotencyKey: racingKey})).rejects.toMatchObject({statusCode: 409});
        expect(await resumed.tickets.get(ticketId)).toMatchObject({phase: "releasing"});
        expect(await storage.get("SELECT response_status FROM idempotency_keys WHERE route_scope='tickets.tools.vscode' AND idempotency_key=?", [racingKey]))
            .toEqual({response_status: null});
        await expect(publicClient.ticketCapabilities.mountToolPack(ticketId, "vscode", body, key)).rejects.toMatchObject({statusCode: 409});
        expect(operationIds).toHaveLength(3);

        /**
         * Lets the real Release transaction win after native observation and just before receipt commit.
         * @param statements - SQL queued by the tool operation after the native result.
         * @returns The normal SQLite transaction result.
         */
        async function returnBeforeConfirmation(statements: readonly Statement[]): Promise<unknown[]>
        {
            if (statements.some(touchesToolReceipt))
            {
                storage.batchTransaction = originalTransaction;
                // Drop the synthetic Portainer observation before normal Simulator return builds its cleanup intent.
                await storage.run("DELETE FROM operations WHERE dedup_key=?", ["controlled-tool-test-native-observation"]);
                expect(await resumed.tickets.end(ticketId, {idempotencyKey: "tool-test-release"})).toMatchObject({phase: "releasing"});
            }
            return originalTransaction(statements);
        }

        /**
         * Selects the final tool receipt write, leaving other transactions on the original path.
         * @param statement - SQLite statement proposed by the application.
         * @returns Whether this is the tool receipt transaction.
         */
        function touchesToolReceipt(statement: Statement): boolean
        {
            return statement.sql.includes("UPDATE ticket_tool_mounts");
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Simulates busy, lost reply, and confirmed removal for the same native operation.
     * @param target - Original workload receiving the command.
     * @param operationId - Durable detach identity.
     * @param toolId - Package selected by this scenario.
     */
    async function detachRuntime(target: ToolPackRuntimeTarget, operationId: string, toolId: string): Promise<void>
    {
        expect(target.containerId).toBe(containerId);
        expect(toolId).toBe("git");
        detachOperationIds.push(operationId);
        if (detachOperationIds.length === 1)
        {
            throw conflict("tool_busy");
        }
        if (detachOperationIds.length === 2)
        {
            throw new Error("Detach response lost");
        }
    }

    /**
     * Simulates loss of the first Runtime response, followed by reobservation of the same mount.
     * @param target - The workload derived from the real ready ledger.
     * @param digest - The configured immutable tool package.
     * @param operationId - The durable request shared across Controller reopen.
     * @param toolId - Configured package being mounted.
     */
    async function mountRuntime(target: ToolPackRuntimeTarget, digest: string, operationId: string, toolId: string): Promise<void>
    {
        expect(target.containerId).toBe(containerId);
        if (toolId === "git")
        {
            expect(digest).toBe(`sha256:${"b".repeat(64)}`);
            genericOperationIds.push(operationId);
            return;
        }
        expect(toolId).toBe("vscode");
        expect(digest).toBe(`sha256:${"a".repeat(64)}`);
        operationIds.push(operationId);
        if (operationIds.length === 1)
        {
            throw new Error("Fixture lost the response after mounting");
        }
        await delay(100);
    }
}, 15_000);

it("charges confirmed Docker memory growth to the original claim until reclamation", async function testMemoryClaim(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    const controller: LeaseController = await openController(fixture);
    try
    {
        const sdk: HitchletClient = new HitchletClient(controller.origin, {auth: {kind: "bearer", token: fixture.token}});
        const acquired: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request, {idempotencyKey: "memory-test-acquire"});
        const ticketId: string = acquired.ticket.id;
        await controller.tickets.refreshSimulatorFixtureObservation();
        await controller.tickets.reserveNext();
        await controller.worker.reconcileBeforeScheduling();
        await createConsumerTicketLifecycle(controller.storage, controller.leases).reconcile();
        const ready: ReadyTicketView = await readReady(controller, fixture.consumerId, ticketId);
        await controller.leases.reconcilePending();

        // Present Docker facts on the same real SQLite allocation fixture. Native
        // resource application is exercised separately on the local Docker Engine.
        const db: Storage = controller.storage;
        const initial: number = fixture.request.resources.memoryMiB;
        await db.run("UPDATE allocations SET resource_contract_json=json_set(resource_contract_json,'$.memoryCeilingMiB',?) WHERE ticket_id=?", [initial + 256, ticketId]);
        await db.run("UPDATE nodes SET config_json=json_set(config_json,'$.executionMode','docker'), admission='draining' WHERE id=(SELECT node_id FROM allocations WHERE ticket_id=?)", [ticketId]);
        await db.run("UPDATE capacity_pools SET total_memory_mib=?,system_memory_mib=0 WHERE id=(SELECT pool_id FROM capacity_claims WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?))", [initial + 192, ticketId]);
        const memory: SQLiteLeaseMemory = new SQLiteLeaseMemory(db);
        const cmd: Parameters<SQLiteLeaseMemory["reserve"]>[0] = {
            consumerId: fixture.consumerId, ticketId, leaseId: ready.lease.id,
            generation: ready.lease.generation, memoryMiB: initial + 128,
        };
        await expect(memory.reserve({ ...cmd, memoryMiB: initial + 257 })).rejects.toMatchObject({ code: "memory_ceiling_exceeded" });
        const reserved: Awaited<ReturnType<SQLiteLeaseMemory["reserve"]>> = await memory.reserve(cmd);
        expect(reserved).toMatchObject({ confirmedMiB: initial, pendingMiB: initial + 128 });
        const claimId: string = String((await db.get(
            "SELECT id FROM capacity_claims WHERE allocation_id=? AND state='committed'",
            [reserved.allocation],
        ))?.id);
        expect(await db.get("SELECT memory_mib FROM capacity_claims WHERE id=?", [claimId]))
            .toEqual({ memory_mib: BigInt(initial + 128) });
        expect(await memory.reserve(cmd)).toMatchObject({ allocation: reserved.allocation, pendingMiB: initial + 128 });
        await expect(memory.reserve({ ...cmd, memoryMiB: initial + 129 })).rejects.toMatchObject({ code: "memory_expansion_in_progress" });
        await memory.confirm(cmd, reserved.allocation);
        expect(await memory.read(cmd)).toMatchObject({ confirmedMiB: initial + 128, pendingMiB: null });
        await expect(memory.reserve({ ...cmd, memoryMiB: initial + 256 })).rejects.toMatchObject({ code: "memory_capacity_unavailable" });

        await db.run("UPDATE nodes SET config_json=json_set(config_json,'$.executionMode','simulator') WHERE id=(SELECT node_id FROM allocations WHERE id=?)", [reserved.allocation]);
        await sdk.tickets.end(ticketId, {idempotencyKey: "memory-test-release"});
        expect(await db.get("SELECT state,memory_mib FROM capacity_claims WHERE id=?", [claimId]))
            .toEqual({ state: "committed", memory_mib: BigInt(initial + 128) });
        await controller.worker.reconcileBeforeScheduling();
        expect(await db.get("SELECT state,memory_mib FROM capacity_claims WHERE id=?", [claimId]))
            .toEqual({ state: "released", memory_mib: BigInt(initial + 128) });
    }
    finally
    {
        await controller.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("does not accept a first claim after its deadline passes before the locked SQLite write", async function testLateFirstClaim(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const { ticketId: acquiredId }: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "late-first-claim-acquire", fixture.request);
        await controller.tickets.refreshSimulatorFixtureObservation();
        const reservation: Awaited<ReturnType<TicketService["reserveNext"]>> = await controller.tickets.reserveNext();
        expect(reservation).toMatchObject({ ticketId: acquiredId });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(controller, fixture.consumerId, acquiredId);
        const pending: LeaseRenewalResult = await controller.leases.renew(
            fixture.consumerId,
            acquiredId,
            "late-first-claim-renewal",
            {
                generation: ready.lease.generation,
                expectedLeaseVersion: ready.lease.version,
                requestedTtlSec: 900,
            },
        );
        expect(pending.outcome).toBe("pending");
        if (pending.outcome !== "pending")
        {
            throw new Error("Expected the first claim to be pending");
        }
        const renewalId: string = pending.renewal.id;
        const mismatched: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "late-first-claim-mismatched-ticket", fixture.request);
        const now: number = Date.now();
        const decision: ConfirmLeaseDecision = {
            renewalId,
            ticketId: acquiredId,
            consumerId: fixture.consumerId,
            now,
            claimedAt: now,
            receipt: {
                renewalId,
                ticketId: acquiredId,
                generation: ready.lease.generation,
                leaseId: pending.renewal.leaseId,
                leaseVersion: pending.renewal.proposedVersion,
                claimedAt: new Date(now).toISOString(),
                expiresAt: pending.renewal.proposedExpiresAt,
                renewUntil: ready.lease.renewUntil,
                offlineEnforcement: "not_guaranteed",
                guardAcknowledgementId: null,
            },
        };
        const renewals: SQLiteRenewalStore = new SQLiteRenewalStore(controller.storage);
        await expect(renewals.confirm(decision)).resolves.toBe(false);
        await expect(renewals.confirmFirstUse({ ...decision, ticketId: mismatched.ticketId })).resolves.toBe(false);
        expect(await controller.contracts.read(mismatched.ticketId)).toMatchObject({ status: "offered" });
        expect(await controller.contracts.read(acquiredId)).toMatchObject({ status: "offered" });
        expect(await controller.storage.get("SELECT state FROM lease_renewals WHERE id=?", [renewalId])).toEqual({ state: "pending" });
        expect(await controller.storage.get("SELECT claimed_at_ms FROM leases WHERE ticket_id=?", [acquiredId])).toEqual({ claimed_at_ms: null });

        let resumeCommit: (() => void) | undefined;
        let signalCommitStarted: (() => void) | undefined;
        const commitGate: Promise<void> = new Promise<void>((resolveGate: () => void) =>
        {
            resumeCommit = resolveGate;
        });
        const commitStarted: Promise<void> = new Promise<void>((resolveStarted: () => void) =>
        {
            signalCommitStarted = resolveStarted;
        });
        const decisionDeadline: number = Date.now() + 1_000;
        await controller.storage.run(
            "UPDATE lease_renewals SET decision_deadline_ms=? WHERE id=? AND state='pending'",
            [decisionDeadline, renewalId],
        );
        const originalCommit: Storage["commitFoundationTicket"] = controller.storage.commitFoundationTicket.bind(controller.storage);
        controller.storage.commitFoundationTicket = async function pauseBeforeLockedCommit(
            write: Parameters<Storage["commitFoundationTicket"]>[0],
        ): ReturnType<Storage["commitFoundationTicket"]>
        {
            signalCommitStarted?.();
            await commitGate;
            return originalCommit(write);
        };

        try
        {
            const reconciliation: Promise<number> = controller.leases.reconcilePending();
            const reconciliationFinished: Promise<never> = reconciliation.then(failIfCommitWasSkipped);
            let rejectTimeout: ((reason: unknown) => void) | undefined;
            const timeout: Promise<never> = new Promise<never>((
                _resolveTimeout: (value: never | PromiseLike<never>) => void,
                reject: (reason: unknown) => void,
            ) =>
            {
                rejectTimeout = reject;
            });
            const timeoutHandle: ReturnType<typeof setTimeout> = setTimeout(
                function rejectIfCommitDidNotStart(): void
                {
                    rejectTimeout?.(new Error("First-claim commit did not start"));
                },
                3_000,
            );
            try
            {
                await Promise.race([commitStarted, timeout, reconciliationFinished]);
            }
            finally
            {
                clearTimeout(timeoutHandle);
            }
            await delay(Math.max(0, decisionDeadline - Date.now() + 5));
            resumeCommit?.();
            expect(await reconciliation).toBe(0);
        }
        finally
        {
            resumeCommit?.();
            controller.storage.commitFoundationTicket = originalCommit;
        }

        /**
         * Fails immediately when the worker skips the expected first-claim commit hook.
         */
        function failIfCommitWasSkipped(): never
        {
            throw new Error("First-claim reconciliation completed before its commit hook");
        }

        expect(await controller.storage.get("SELECT state FROM lease_renewals WHERE id=?", [renewalId])).toEqual({ state: "pending" });
        expect(await controller.contracts.read(acquiredId)).toMatchObject({ status: "offered" });
        expect(await controller.storage.get("SELECT claimed_at_ms FROM leases WHERE ticket_id=?", [acquiredId])).toEqual({ claimed_at_ms: null });
        expect(await controller.leases.reconcilePending()).toBe(1);
        expect(await controller.storage.get("SELECT state FROM lease_renewals WHERE id=?", [renewalId])).toEqual({ state: "rejected" });
        expect(await controller.contracts.read(acquiredId)).toMatchObject({ status: "offered" });
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("does not confirm an ordinary renewal after the locked SQLite lease expiry", async function testLateOrdinaryRenewal(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const { ticketId: acquiredId }: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "late-ordinary-renewal-acquire", fixture.request);
        await controller.tickets.refreshSimulatorFixtureObservation();
        const reservation: Awaited<ReturnType<TicketService["reserveNext"]>> = await controller.tickets.reserveNext();
        expect(reservation).toMatchObject({ ticketId: acquiredId });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(controller, fixture.consumerId, acquiredId);
        const claim: LeaseRenewalResult = await controller.leases.renew(
            fixture.consumerId,
            acquiredId,
            "late-ordinary-renewal-first-claim",
            {
                generation: ready.lease.generation,
                expectedLeaseVersion: ready.lease.version,
                requestedTtlSec: 900,
            },
        );
        expect(claim.outcome).toBe("pending");
        expect(await controller.leases.reconcilePending()).toBe(1);

        const claimed: LeaseVersionExpiryRow | undefined = await controller.storage.get<LeaseVersionExpiryRow>(
            "SELECT generation,version,expires_at_ms FROM leases WHERE ticket_id=?",
            [acquiredId],
        );
        if (claimed === undefined)
        {
            throw new Error("Missing claimed lease");
        }
        await controller.storage.run(
            "UPDATE leases SET claim_by_ms=? WHERE ticket_id=?",
            [Date.now() - 1, acquiredId],
        );
        const timelyRenewal: LeaseRenewalResult = await controller.leases.renew(
            fixture.consumerId,
            acquiredId,
            "ordinary-renewal-after-claim-by",
            {
                generation: Number(claimed.generation),
                expectedLeaseVersion: Number(claimed.version),
                requestedTtlSec: 900,
            },
        );
        expect(timelyRenewal.outcome).toBe("pending");
        const timelyRenewalId: string | undefined = timelyRenewal.outcome === "pending" ? timelyRenewal.renewal.id : undefined;
        if (timelyRenewalId === undefined)
        {
            throw new Error("Expected the timely ordinary renewal to be pending");
        }
        expect(await controller.leases.reconcilePending()).toBe(1);
        expect(await controller.storage.get(
            "SELECT state FROM lease_renewals WHERE id=?",
            [timelyRenewalId],
        )).toEqual({ state: "confirmed" });

        const renewed: LeaseVersionExpiryRow | undefined = await controller.storage.get<LeaseVersionExpiryRow>(
            "SELECT generation,version,expires_at_ms FROM leases WHERE ticket_id=?",
            [acquiredId],
        );
        if (renewed === undefined)
        {
            throw new Error("Missing lease after the timely renewal");
        }
        expect(renewed.version).toBe(claimed.version + 1n);

        const lateRenewal: LeaseRenewalResult = await controller.leases.renew(
            fixture.consumerId,
            acquiredId,
            "late-ordinary-renewal-second-claim",
            {
                generation: Number(renewed.generation),
                expectedLeaseVersion: Number(renewed.version),
                requestedTtlSec: 900,
            },
        );
        expect(lateRenewal.outcome).toBe("pending");
        const renewalId: string | undefined = lateRenewal.outcome === "pending" ? lateRenewal.renewal.id : undefined;
        if (renewalId === undefined)
        {
            throw new Error("Expected the delayed ordinary renewal to be pending");
        }

        const lockedDeadline: number = Date.now() + 900;
        await controller.storage.run(
            "UPDATE leases SET expires_at_ms=? WHERE ticket_id=?",
            [lockedDeadline, acquiredId],
        );
        await controller.storage.run(
            "UPDATE lease_renewals SET decision_deadline_ms=? WHERE id=? AND state='pending'",
            [lockedDeadline, renewalId],
        );

        const originalBatch: Storage["batchTransaction"] = controller.storage.batchTransaction.bind(controller.storage);
        let batchStartedAt: number | undefined;
        let batchReachedStorageAt: number | undefined;
        const delayedStorage: Storage = {
            ...controller.storage,
            batchTransaction: async function delayFirstConfirmationBatch(
                statements: Parameters<Storage["batchTransaction"]>[0],
            ): ReturnType<Storage["batchTransaction"]>
            {
                if (batchStartedAt === undefined)
                {
                    batchStartedAt = Date.now();
                    await delay(Math.max(0, lockedDeadline - batchStartedAt + 5));
                    batchReachedStorageAt = Date.now();
                }
                return originalBatch(statements);
            },
        };
        const delayedLeases: LeaseService = createLeaseService(delayedStorage);
        expect(await delayedLeases.reconcilePending()).toBe(0);
        expect(batchStartedAt).toBeDefined();
        expect(batchReachedStorageAt).toBeGreaterThan(lockedDeadline);

        const unchanged: LeaseVersionExpiryRow | undefined = await controller.storage.get<LeaseVersionExpiryRow>(
            "SELECT generation,version,expires_at_ms FROM leases WHERE ticket_id=?",
            [acquiredId],
        );
        expect(unchanged).toEqual({ ...renewed, expires_at_ms: BigInt(lockedDeadline) });
        expect(await controller.storage.get(
            "SELECT state FROM lease_renewals WHERE id=?",
            [renewalId],
        )).toEqual({ state: "pending" });

        expect(await controller.leases.reconcilePending()).toBe(1);
        expect(await controller.storage.get(
            "SELECT state,rejection_json FROM lease_renewals WHERE id=?",
            [renewalId],
        )).toMatchObject({ state: "rejected", rejection_json: expect.stringContaining("decision_deadline_expired") });
        expect(await controller.storage.get(
            "SELECT generation,version,expires_at_ms,state FROM leases WHERE ticket_id=?",
            [acquiredId],
        )).toEqual({ ...renewed, expires_at_ms: BigInt(lockedDeadline), state: "active" });
        expect((await sdk.tickets.get(acquiredId)).phase).toBe("ready");
        expect(await outstanding(controller.storage, acquiredId)).toBe(1n);
        expect(await controller.worker.reconcileCleanupLane()).toBe(0);

        expect(await controller.worker.reconcileExpiries()).toBe(1);
        expect(await sdk.tickets.get(acquiredId)).toMatchObject({
            phase: "releasing",
            terminalReason: "lease_expired",
            lease: { state: "revoking", version: Number(renewed.version) + 1 },
        });
        expect(await outstanding(controller.storage, acquiredId)).toBe(1n);
        expect(await controller.worker.reconcileCleanupLane()).toBe(1);
        await controller.worker.reconcileExpiries();
        expect(await sdk.tickets.get(acquiredId)).toMatchObject({
            phase: "released", terminalReason: "lease_expired", cleanupStatus: "complete",
        });
        expect(await outstanding(controller.storage, acquiredId)).toBe(0n);
        expect(await controller.contracts.read(acquiredId)).toMatchObject({ status: TicketStatus.Settled });
        expect(await controller.leases.get(fixture.consumerId, acquiredId, renewalId)).toMatchObject({
            id: renewalId, state: "rejected", reasonCode: "decision_deadline_expired",
        });
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("replays an ordinary proposal timeout while the same lease and environment remain usable", async function testOrdinaryDecisionTimeout(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const { ticketId }: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "renewal-timeout-acquire", fixture.request);
        await controller.tickets.refreshSimulatorFixtureObservation();
        expect(await controller.tickets.reserveNext()).toMatchObject({ ticketId });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(controller, fixture.consumerId, ticketId);
        const firstUse: RenewRequest = {
            generation: ready.lease.generation,
            expectedLeaseVersion: ready.lease.version,
        };
        const claimKey: string = "renewal-timeout-claim";
        expect(await controller.leases.renew(fixture.consumerId, ticketId, claimKey, firstUse)).toMatchObject({ outcome: "pending" });
        expect(await controller.leases.reconcilePending()).toBe(1);
        const claim: LeaseRenewalResult = await controller.leases.renew(fixture.consumerId, ticketId, claimKey, firstUse);
        if (claim.outcome !== "confirmed")
        {
            throw new Error("Expected a confirmed first use");
        }
        const confirmed: RenewReceipt = claim.receipt;
        const original: TicketView = await sdk.tickets.get(ticketId);
        if (!original.environmentId)
        {
            throw new Error("Expected the claimed environment");
        }
        const environment: EnvironmentView = await sdk.environments.get(original.environmentId);
        const contract: HitchletLeaseContract | undefined = await controller.contracts.read(ticketId);
        const request: RenewRequest = {
            generation: confirmed.generation,
            expectedLeaseVersion: confirmed.leaseVersion,
            requestedTtlSec: 1_200,
        };
        const key: string = "expired-ordinary-proposal";
        const pending: LeaseRenewalResult = await controller.leases.renew(fixture.consumerId, ticketId, key, request);
        if (pending.outcome !== "pending")
        {
            throw new Error("Expected an undecided renewal proposal");
        }
        const decisionAt: number = Date.parse(pending.renewal.decisionDeadline);
        expect(decisionAt).toBeLessThan(Date.parse(confirmed.expiresAt));
        const decisions: LeaseService = createLeaseService(controller.storage, readDecisionClock);
        const recorded: readonly number[] = await Promise.all([
            decisions.reconcilePending(), decisions.reconcilePending(),
        ]);
        expect(recorded).toContain(1);
        expect(recorded).toContain(0);
        expect(await decisions.reconcilePending()).toBe(0);

        const rejected: LeaseRenewalView | null = await controller.leases.get(fixture.consumerId, ticketId, pending.renewal.id);
        expect(rejected).toMatchObject({ id: pending.renewal.id, state: "rejected", reasonCode: "decision_deadline_expired" });
        expect(await controller.storage.get(
            `SELECT o.state, i.response_status, json_extract(o.result_json, '$.code') AS code
             FROM lease_renewals AS r JOIN operations AS o ON o.id=r.operation_id
             JOIN idempotency_keys AS i ON i.renewal_id=r.id WHERE r.id=?`,
            [pending.renewal.id],
        )).toEqual({ state: "failed", response_status: 409n, code: "decision_deadline_expired" });
        expect(await controller.leases.renew(fixture.consumerId, ticketId, key, request)).toEqual({
            outcome: "rejected", reasonCode: "decision_deadline_expired", renewal: rejected,
        });
        expect(await sdk.tickets.get(ticketId)).toMatchObject({
            phase: "ready", environmentId: original.environmentId, version: original.version, lease: original.lease,
        });
        expect(await sdk.environments.get(original.environmentId)).toMatchObject({
            id: environment.id, generation: environment.generation, desiredState: "present", observedState: "running", lease: environment.lease,
        });
        expect(await controller.contracts.read(ticketId)).toEqual(contract);
        expect(await outstanding(controller.storage, ticketId)).toBe(1n);
        expect(await controller.worker.reconcileCleanupLane()).toBe(0);
        expect(await sdk.ticketCapabilities.getAccess(ticketId, { idempotencyKey: "access-after-proposal-timeout" })).toMatchObject({
            leaseId: confirmed.leaseId, leaseVersion: confirmed.leaseVersion, access: { expiresAt: confirmed.expiresAt },
        });

        /**
         * Advances only the isolated decision lane to the proposal deadline.
         * @returns The proposal deadline, before the live lease expiry.
         */
        function readDecisionClock(): number
        {
            return decisionAt;
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);

it("rejects a timed-out first use and returns the original Ticket in one transaction", async function testExpiredFirstUseReturn(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    let deadline: number | undefined;
    try
    {
        controller = await openController(fixture, "none", readClock);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const { ticketId }: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "first-use-timeout-acquire", fixture.request);
        await controller.tickets.refreshSimulatorFixtureObservation();
        expect(await controller.tickets.reserveNext()).toMatchObject({ ticketId });
        const storage: Storage = controller.storage;
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await readReady(controller, fixture.consumerId, ticketId);
        const key: string = "first-use-timeout";
        const request: RenewRequest = { generation: ready.lease.generation, expectedLeaseVersion: ready.lease.version };
        const pending: LeaseRenewalResult = await controller.leases.renew(fixture.consumerId, ticketId, key, request);
        if (pending.outcome !== "pending")
        {
            throw new Error("Expected the first-use proposal to await a decision");
        }
        deadline = Date.parse(pending.renewal.decisionDeadline);
        const decisions: LeaseService = createLeaseService(storage, readClock);
        await storage.run("CREATE TRIGGER reject_test_first_use_return BEFORE INSERT ON events WHEN NEW.event_type='ticket.terminated' BEGIN SELECT RAISE(ABORT, 'forced first-use timeout rollback'); END");
        await expect(decisions.reconcilePending()).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
        expect(await sdk.tickets.get(ticketId)).toMatchObject({ phase: "ready", lease: { claimedAt: null, state: "active" } });
        expect(await controller.leases.get(fixture.consumerId, ticketId, pending.renewal.id)).toMatchObject({ state: "pending" });
        expect(await controller.contracts.read(ticketId)).toMatchObject({ status: TicketStatus.Offered });
        expect(await outstanding(storage, ticketId)).toBe(1n);
        expect(await storage.get("SELECT id FROM operations WHERE kind='allocation.cleanup'")).toBeUndefined();

        await storage.run("DROP TRIGGER reject_test_first_use_return");
        const reconciled: readonly number[] = await Promise.all([
            decisions.reconcilePending(), decisions.reconcilePending(),
        ]);
        expect(reconciled).toContain(1);
        expect(reconciled).toContain(0);
        expect(await decisions.renew(fixture.consumerId, ticketId, key, request)).toMatchObject({
            outcome: "rejected", reasonCode: "decision_deadline_expired", renewal: { id: pending.renewal.id },
        });
        expect(await sdk.tickets.get(ticketId)).toMatchObject({
            phase: "releasing", terminalReason: "lease_expired", lease: { claimedAt: null, state: "revoking" },
        });
        expect(await storage.get(
            `SELECT count(*) AS n,sum(CASE WHEN c.generation=p.generation AND c.controller_epoch=p.controller_epoch THEN 1 ELSE 0 END) AS same_fence
             FROM operations c JOIN allocations a ON a.id=c.allocation_id
             JOIN operations p ON p.allocation_id=a.id AND p.kind='allocation.provision'
             WHERE a.ticket_id=? AND c.kind='allocation.cleanup'`,
            [ticketId],
        )).toEqual({ n: 1n, same_fence: 1n });
        expect(await outstanding(storage, ticketId)).toBe(1n);
        expect(await controller.worker.reconcileCleanupLane()).toBe(1);
        await controller.worker.reconcileExpiries();
        expect(await sdk.tickets.get(ticketId)).toMatchObject({
            phase: "released", terminalReason: "lease_expired", cleanupStatus: "complete",
        });
        expect(await outstanding(storage, ticketId)).toBe(0n);
        expect(await controller.contracts.read(ticketId)).toMatchObject({ status: TicketStatus.Settled });
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Reads the isolated Lease decision and Worker clock.
     * @returns Current test time in Unix milliseconds.
     */
    function readClock(): number
    {
        return deadline ?? Date.now();
    }
}, 15_000);

it.each([false,true])("persists the actual Storage capture plan and recovers a lost native handoff acknowledgement (separate acceptance: %s)", async (separateAcceptance) =>
{
    const { SQLiteCheckoutStorage }: typeof import("@hitchlet/sqlite/checkout-storage") = await import("@hitchlet/sqlite/checkout-storage");
    const { CheckoutReturnCoordinator }: typeof import("../src/workflows/manage-storage/checkout-return.js") = await import("../src/workflows/manage-storage/checkout-return.js");
    const fixture: LeaseFixture = await seedFixture();
    let running: LeaseController | undefined;
    try
    {
        running = await openController(fixture);
        const db: Storage = running.storage;
        const sdk: HitchletClient = new HitchletClient(running.origin,{auth:{kind:"bearer",token:fixture.token}});
        const {ticket:{id:ticketId}}: ConsumerAcquireReceipt = await sdk.tickets.acquire(fixture.request,{idempotencyKey:"real-storage-plan"});
        await running.tickets.refreshSimulatorFixtureObservation();
        expect(await running.tickets.reserveNext()).toMatchObject({ticketId});
        await running.worker.reconcileBeforeScheduling();
        await createConsumerTicketLifecycle(db,running.leases).reconcile();
        expect(await running.leases.reconcilePending()).toBe(1);
        const row: CaptureAllocationRow | undefined = await db.get<CaptureAllocationRow>(
          "SELECT a.*,l.id AS lease_id,o.id AS operation_id,(SELECT installation_id FROM installations WHERE singleton=1) AS installation_id,o.connection_revision_id,n.backend_kind,t.image_version_id,ri.native_id FROM allocations a JOIN runtime_identities ri ON ri.id=a.runtime_identity_id JOIN leases l ON l.allocation_id=a.id JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' JOIN nodes n ON n.id=a.node_id JOIN tickets t ON t.id=a.ticket_id WHERE a.ticket_id=?",[ticketId]);
        if(!row)
        {
          throw new Error("Fixture missing allocation");
        }
        const storage: SQLiteCheckoutStorageType = new SQLiteCheckoutStorage(db);
        const initial: NewStoragePreparation = storage.prepareNew(fixture.consumerId,ticketId,{imageVersionId:row.image_version_id,platform:{kind:"container",os:"linux",architecture:"amd64"},digests:["sha256:"+"a".repeat(64)],workspaceSeeds:[{name:"code",digests:["blank:workspace"]}]});
        const originalFence: CheckoutOperationFence={operationId:row.operation_id,ticketId,leaseId:row.lease_id,allocationId:row.id,generation:Number(row.generation),controlVersion:1};
        const bound: ResolvedCheckout={consumerId:fixture.consumerId,disks:initial.disks,fence:originalFence,restoreExecution:"off"};
        await db.batchTransaction([...initial.statements,{kind:"run",sql:"INSERT INTO checkout_storage_ticket_bindings VALUES(?,?,?,?,?,?,?)",params:[ticketId,fixture.consumerId,row.id,row.lease_id,row.operation_id,JSON.stringify(bound),"fixture-fence"]}]);
        await running.tickets.requestConsumerEnd({consumerId:fixture.consumerId,ticketId,key:"real-storage-end",body:{desiredState:"closed",retention:{mode:"checkout"}}});
        const intent: CaptureCleanupIntentRow | undefined=await db.get<CaptureCleanupIntentRow>("SELECT intent_json,control_version,id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",[row.id]);
        if(!intent)
        {
          throw new Error("Missing cleanup intent");
        }
        const {saveOperationId,saveCheckoutId}: Readonly<Record<"saveOperationId" | "saveCheckoutId", string>>=JSON.parse(intent.intent_json);
        const capture: CapturePlan=await storage.capturePlan(fixture.consumerId,saveOperationId);
        expect(capture.targets).toHaveLength(2);
        expect(capture.checkoutId).toBe(saveCheckoutId);
        expect(await db.get("SELECT count(*) n FROM checkout_storage_pins WHERE owner_id=? AND pin_id=?",[fixture.consumerId,saveOperationId])).toEqual({n:2n});
        const identity: ProvisionPlan["identity"]={installationId:row.installation_id,runtimeIdentityId:row.runtime_identity_id,connectionRevisionId:row.connection_revision_id,allocationId:row.id,generation:Number(row.generation),operationId:row.operation_id,controlVersion:Number(intent.control_version),purpose:"tenant" as const};
        const plan: ProvisionPlan={identity,artifact:{digest:"sha256:"+"a".repeat(64)},resources:{limit:{scratchMiB:128}},resolved:{checkout:bound},cleanupAuthorization:{cleanupOperationId:intent.id,createOperationId:row.operation_id,ownerToken:"fixture",operationVersion:1,liveClaim:{signal:new AbortController().signal,renew:async()=>Date.now()+30_000}}} as unknown as ProvisionPlan;
        const input:StorageReturnRequest={plan,fence:capture.fence,checkoutId:saveCheckoutId,retention:{checkout:true,system:true,workspaceSlotIds:[],retainExecution:false},inspection:{presence:"unknown",reason:"runtime_unreachable"} as StorageReturnRequest["inspection"]};
        const coordinator: CheckoutReturnCoordinatorType = new CheckoutReturnCoordinator(db);
        const stopPointId: string=randomUUID();
        const disks: StoppedCheckoutProof["disks"]=capture.targets.map(target=>({...target,stopPointId,logicalBytes:5,evidenceId:randomUUID()}));
        const proof: StoppedCheckoutProof={fence:capture.fence,stopPointId,disks};
        let nativeCalls: number=0,acceptCalls: number=0;
        const namespace: string=row.native_id;
        const rootLayer: HyperVVhdxLayer={path:"E:\\fixture\\root.vhdx",digest:"sha256:"+"b".repeat(64),dataWriteGuid:randomUUID()};
        const seed: HyperVWorkspaceSeed={guestOs:"linux" as const,logicalBytes:128*1024*1024,layer:{path:"E:\\fixture\\blank.vhdx",digest:"sha256:"+"c".repeat(64),dataWriteGuid:randomUUID()},baseIdentity:{diskId:randomUUID(),partitionId:randomUUID()},initializeFilesystem:"ext4" as const};
        let seedCalls: number=0;
        const nativeSources: Parameters<HyperVCheckoutProvisionResolver>[2]={sealedSystem:rootLayer,prepareBlankWorkspaceSeed:async()=>
        {seedCalls++;return seed;}};
        const initialSource: HyperVCheckoutProvision | undefined=await coordinator.hypervOpen(plan,namespace,nativeSources);
        expect(initialSource?.volumes.system).toMatchObject({source:"template",layers:[rootLayer]});
        expect(initialSource?.volumes.workspaces).toHaveLength(1);
        expect(await coordinator.hypervOpen(plan,namespace,nativeSources)).toEqual(initialSource);
        expect(seedCalls).toBe(1);
        const physical: HyperVLocalCheckoutReplica[]=disks.map(d=>
        {
          const locationRef: string="E:\\fixture\\replica-"+d.replicaId+".vhdx";
          const digest: string="sha256:"+"d".repeat(64);
          const dataWriteGuid: string=randomUUID();
          const parent: HyperVVhdxLayer=d.slot.kind==="workspace"?seed.layer:rootLayer;
          return {replicaId:d.replicaId,locationRef,chargedBytes:5,slotId:d.slot.kind==="workspace"?d.slot.slotId:initial.disks.systemVersionId,digest,sizeBytes:5,dataWriteGuid,parentDigest:parent.digest,parentDataWriteGuid:parent.dataWriteGuid,layers:[parent,{path:locationRef,digest,dataWriteGuid}],...(d.slot.kind==="workspace"&&{workspace:{diskId:initialSource!.volumes.workspaces[0]!.diskId,partitionId:initialSource!.volumes.workspaces[0]!.partitionId}})};
        });
        const exit: FixtureComputeExit={verifiedAtMs:Date.now(),destructionReceipts:[{resourceId:randomUUID(),kind:"vm",runtime:{runtimeIdentityId:identity.runtimeIdentityId,connectionRevisionId:identity.connectionRevisionId},identity,presence:"absent",networkRules:"not_applicable",verifiedAtMs:0}]};
        exit.destructionReceipts[0]!.verifiedAtMs=exit.verifiedAtMs;
        const provider: CaptureHandoffFixture={captureStoppedCheckout:async()=>
        {nativeCalls++;await coordinator.recordCapturedReplicas({identity,proof,replicas:physical},separateAcceptance?namespace:undefined);if(!separateAcceptance&&nativeCalls===1)
        {
          throw new Error("lost handoff ACK");
        }return proof;},
          ...(separateAcceptance && {acceptCheckoutStorage:async()=>
          {acceptCalls++;expect(await coordinator.readCommittedCheckoutAcceptance(capture.fence)).toEqual({operationId:saveOperationId,stopPointId,disks:physical.map(({slotId,digest,sizeBytes})=>({slotId,digest,sizeBytes}))});if(acceptCalls===1)
          {
            throw new Error("lost handoff ACK");
          }return exit.destructionReceipts[0]!;}})};
        coordinator.bindProviders({[row.backend_kind]:provider as unknown as import("@hitchlet/execution-contract").ExecutionPort});
        await expect(coordinator.reconcile(input)).rejects.toThrow("lost handoff ACK");
        const saved: SaveReceipt | null=await storage.getSaveReceipt(fixture.consumerId,saveOperationId);
        expect(saved).toMatchObject({operationId:saveOperationId,stopPointId});
        expect(await db.get("SELECT count(*) n FROM checkout_storage_return_confirmations")).toEqual({n:0n});
        const complete: StorageReturnProgress={state:"complete",receipt:{saveReceipt:saved!,transferredResources:[]},...(separateAcceptance && {computeExit:exit})};
        expect(await coordinator.reconcile(input)).toEqual(complete);
        expect(await coordinator.reconcile(input)).toEqual(complete);
        expect(nativeCalls).toBe(separateAcceptance?1:2);
        expect(acceptCalls).toBe(separateAcceptance?2:0);
        expect(await storage.usage(fixture.consumerId)).toMatchObject({retainedBytes:10,reservedBytes:0});
        if(separateAcceptance)
        {
          const retained: CheckoutView=await storage.getCheckout(fixture.consumerId,saveCheckoutId);
          const restoredPlan: ProvisionPlan={...plan,resolved:{...plan.resolved,checkout:{...bound,disks:{systemVersionId:retained.systemVersionId,workspaces:retained.workspaces}}}};
          const restored: HyperVCheckoutProvision | undefined=await coordinator.hypervOpen(restoredPlan,namespace,nativeSources);
          expect(restored?.volumes.system.source).toBe("version");
          expect(restored?.volumes.system.layers).toEqual(physical[0]!.layers);
          expect(restored?.retainedSystemAccess).toMatchObject({previousAccessRevoked:true,writesFenced:true});
          expect(restored?.volumes.workspaces[0]!.source).toBe("version");
          expect(restored?.volumes.workspaces[0]!.layers).toEqual(physical[1]!.layers);
          expect(seedCalls).toBe(1);
          await expect(coordinator.hypervOpen(restoredPlan,randomUUID(),nativeSources)).rejects.toThrow("no local protected source");
        }

        // Public SDK consumes only owner-visible immutable metadata through the actual HTTP route.
        expect(await sdk.storage.operations.saveReceipt(saveOperationId)).toEqual(saved);
        const checkout: CheckoutView=await sdk.storage.checkouts.get(saveCheckoutId);
        expect(checkout.workspaces).toHaveLength(1);
        const { archive, ...summary }: CheckoutView = checkout;
        expect(archive).toMatchObject({available:false,operation:null});
        expect((await sdk.storage.checkouts.list()).items).toContainEqual(summary);
        expect(await sdk.storage.versions.get(checkout.systemVersionId)).toMatchObject({kind:"system"});
        expect(await sdk.storage.usage()).toMatchObject({retainedBytes:10,reservedBytes:0});
        const foreign: DelegationHolder=await createDelegationHolder(running,fixture,fixture.delegationHolders[0]);
        await expect(foreign.client.storage.checkouts.get(saveCheckoutId)).rejects.toMatchObject({code:"not_found"});
        expect((await foreign.client.storage.checkouts.list()).items).toEqual([]);
        const copy: StorageReferenceView=await sdk.storage.derive({kind:"checkout",checkoutId:saveCheckoutId},{idempotencyKey:"owner-derived"});
        expect(await sdk.storage.references.release(copy.referenceId,{idempotencyKey:"release-derived"})).toMatchObject({state:"completed"});
        expect(await sdk.storage.checkouts.get(saveCheckoutId)).toEqual(checkout);

    } finally
    {await running?.close();await rm(fixture.root,{recursive:true,force:true});}
},15_000);

it("automatically qualifies the first healthy native registration outside the ordinary Ticket lane",async()=>
{
    const {CheckoutQualificationCoordinator}: typeof import("../src/workflows/manage-storage/checkout-qualification.js")=await import("../src/workflows/manage-storage/checkout-qualification.js");
    const fixture: LeaseFixture=await seedFixture();
    let running:LeaseController|undefined;
    try
    {
      running=await openController(fixture);
      await running.tickets.refreshSimulatorFixtureObservation();
      const db: Storage=running.storage;
      const node: QualificationNodeRow | undefined=await db.get<QualificationNodeRow>("SELECT id,backend_kind FROM nodes LIMIT 1");
      if(!node)
      {
        throw new Error("No observed fixture node");
      }
      let finish!:()=>void;
      let entered!:()=>void;
      const started: Promise<void>=new Promise<void>((resolve: (value: void | PromiseLike<void>) => void)=>entered=resolve);
      const held: Promise<void>=new Promise<void>((resolve: (value: void | PromiseLike<void>) => void)=>finish=resolve);
      let calls: number=0;
      const coordinator: CheckoutQualificationCoordinatorType=new CheckoutQualificationCoordinator(db);
      const provider: Pick<ExecutionPort, "verifyCheckoutCapabilities">={verifyCheckoutCapabilities:async(_target:unknown,challenge:import("@hitchlet/inventory").CheckoutProviderVerificationChallenge)=>
      {
        calls++;entered();await held;
        return {source:challenge,completionEvidenceId:randomUUID(),combinations:[]};
      }};
      coordinator.bindProviders({[node.backend_kind]:provider as unknown as import("@hitchlet/execution-contract").ExecutionPort});
      await coordinator.observation();
      await started;
      await coordinator.observation();
      expect(calls).toBe(1);
      // Ordinary Ticket acceptance is independent while the capability proof is running.
      expect(await running.tickets.acquire(fixture.consumerId,"qualify-independent",fixture.request)).toMatchObject({ticketId:expect.any(String)});
      finish();
      for(let i: number=0;i<20;i++)
      {
        if(await db.get("SELECT 1 FROM nodes WHERE id=? AND json_type(capabilities_json,'$.checkoutProviderRegistration')='object'",[node.id]))
        {
          break;
        }
        await delay(10);
      }
      await coordinator.observation();
      expect(await db.get("SELECT json_array_length(json_extract(capabilities_json,'$.checkoutProviderRegistration.capabilities')) n FROM nodes WHERE id=?",[node.id])).toEqual({n:0n});
      expect(calls).toBe(1);
      await coordinator.close();
    }finally
    {await running?.close();await rm(fixture.root,{recursive:true,force:true});}
},10_000);
