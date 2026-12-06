import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { TicketSettlementKind, TicketStatus } from "@differentiableai/foundation/tickets";
import type { AcquireReceipt, AcquireRequest, ConsumerAcquireReceipt, PreparedTicketCommand, ReadyTicketView, RenewOutcome, RenewReceipt, VsCodeMountRequest } from "@hitchlet/contracts";
import { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import { expect, it } from "vitest";
import { openStorage, type Storage } from "../dist/persistence/index.js";
import { buildApp } from "../src/bootstrap/app.js";
import { createConsumerTicketLifecycle, type ConsumerTicketLifecycle } from "../src/tickets/lifecycle/consumer-ticket-lifecycle.js";
import { TicketLifecycleEvent, TicketLifecycleEvents } from "../src/tickets/events/ticket-lifecycle-events.js";
import { FoundationLeaseContracts, LeaseContractEvidenceKind, type HitchletLeaseContract } from "../src/tickets/contract/foundation-lease-contracts.js";
import type { MountVsCodeAtRuntime, VsCodeRuntimeTarget } from "../src/tooling/activations/foundation-vscode-tools.js";
import { createLeaseService, type LeaseService } from "../src/tickets/lifecycle/leases.js";
import { ManagementService } from "../src/workflows/manage-platform/management.js";
import { OperationWorker } from "../src/execution/operations/operation-worker.js";
import { TicketService, type AcquireResult } from "../src/tickets/lifecycle/tickets.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { PersistentSimulator, type SimulatorFault } from "../src/execution/adapters/simulator.js";
import type { SqlValue, Statement } from "../src/persistence/protocol.js";

/** Disposable Simulator inputs. Both the SQLite file and Provider state survive Controller reopen. */
type LeaseFixture = {
    /** Temporary root owned by the test. */
    readonly root: string;
    /** SQLite directory shared by successive Controller instances. */
    readonly dataDir: string;
    /** Durable simulated Provider directory. */
    readonly simulatorDir: string;
    /** Bearer token for the initial consumer. */
    readonly token: string;
    /** Consumer party that owns the test tickets. */
    readonly consumerId: string;
    /** Operator allowed to rotate the test consumer's credential. */
    readonly adminId: string;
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
    readonly contracts: FoundationLeaseContracts;
    /** Scheduler service bound to this installation. */
    readonly tickets: TicketService;
    /** Lease confirmation service for advancing the test deterministically. */
    readonly leases: LeaseService;
    /** Worker that executes pending Simulator work. */
    readonly worker: OperationWorker;
    /**
     * Closes the instance before the fixture directory can be removed or reopened.
     */
    close(): Promise<void>;
};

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
    body: unknown;
}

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
        return {
            root,
            dataDir,
            simulatorDir: join(root, "simulator"),
            token: seedField(stdout, /Bearer token \(shown once\): (\S+)/),
            consumerId: seedField(stdout, /Consumer ID: (\S+)/),
            adminId: seedField(stdout, /Initial admin ID: (\S+)/),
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
 * @param mountVsCode - Optional controlled runtime call for the web integration fixture.
 * @param consumerTicketsByDefault - Whether the public routes default to the consumer contract.
 * @param ticketEvents - Optional process-local lifecycle source supplied to the routes.
 * @returns Controller components and their disposer.
 */
async function openController(
    fixture: LeaseFixture,
    fault: SimulatorFault = "none",
    now: () => number = Date.now,
    mountVsCode?: MountVsCodeAtRuntime,
    consumerTicketsByDefault: boolean = false,
    ticketEvents?: TicketLifecycleEvents,
): Promise<LeaseController>
{
    const storage: Storage = await openStorage(fixture.dataDir);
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
            COOKIE_SECURE: "false",
            DATA_DIR: fixture.dataDir,
            SIMULATOR_DATA_DIR: fixture.simulatorDir,
            EXECUTION_MODE: "simulator",
            ...(mountVsCode ? { HITCHLET_VSCODE_TOOL_PACK_DIGEST: `sha256:${"a".repeat(64)}` } : {}),
        }), { storage, consumerTicketsByDefault, ...(mountVsCode ? { mountVsCode } : {}), ...(ticketEvents ? { ticketEvents } : {}) });
        application = app;
        const origin: string = await app.listen({ host: "127.0.0.1", port: 0 });
        return {
            origin,
            storage,
            contracts: new FoundationLeaseContracts(storage),
            tickets: new TicketService({ storage, installationId: installation.installation_id }),
            leases: createLeaseService(storage),
            worker: new OperationWorker({
                storage,
                installationId: installation.installation_id,
                execution: new PersistentSimulator(fixture.simulatorDir, fault),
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
        if (request.method === "POST" && new URL(request.url).pathname === target && response.ok)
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
async function lostCommand(request: Promise<unknown>): Promise<PreparedTicketCommand>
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

it("serves the consumer contract by default and recovers only an original legacy application", async function testConsumerContractDefault(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    const controller: LeaseController = await openController(fixture, "none", Date.now, undefined, true);
    try
    {
        const originalKey: string = randomUUID();
        const original: AcquireResult = await controller.tickets.acquire(fixture.consumerId, originalKey, fixture.request);
        const client: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const replay: AcquireReceipt = await client.legacyTickets.acquire(fixture.request, { idempotencyKey: originalKey });
        expect(replay.ticket.id).toBe(original.ticketId);
        await expect(client.legacyTickets.acquire(fixture.request, { idempotencyKey: randomUUID() })).rejects.toMatchObject({ statusCode: 422 });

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
        const legacy: AcquireResult = await controller.tickets.acquire(fixture.consumerId, "manual-consumer", fixture.request);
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
        expect(await controller.contracts.read(legacy.ticketId)).toMatchObject({ status: TicketStatus.Offered });
        expect(await controller.storage.get("SELECT state,expires_at_ms,claimed_at_ms FROM leases WHERE ticket_id=?", [automatic.ticketId]))
            .toEqual({ state: "active", expires_at_ms: before.expires_at_ms, claimed_at_ms: expect.any(BigInt) });
        expect(await controller.storage.get("SELECT state,claimed_at_ms FROM leases WHERE ticket_id=?", [legacy.ticketId]))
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
        controller = await openController(fixture, "none", Date.now, undefined, true, events);
        const client: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const original: ConsumerAcquireReceipt = await client.tickets.acquire(fixture.request, { idempotencyKey: "missing-wake-acquire" });
        const ticketId: string = original.ticket.id;
        const replay: ConsumerAcquireReceipt = await client.tickets.acquire(fixture.request, { idempotencyKey: "missing-wake-acquire" });
        expect(replay.ticket.id).toBe(ticketId);
        expect(queued).toEqual([ticketId]);
        expect((await client.tickets.get(ticketId)).status).toBe("pending");

        await controller.close();
        controller = await openController(fixture, "none", Date.now, undefined, true, events);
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
    }
    finally
    {
        await controller?.close();
        events.dispose();
        await rm(fixture.root, { recursive: true, force: true });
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
            if (!acceptedDuringEnd && params?.[0] === ticketId && sql.startsWith("SELECT t.phase,t.version,t.consumer_id,a.generation FROM tickets"))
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

it("continues reserving queued work when a selected ticket is withdrawn concurrently", async function testQueuedCancellation(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        const running: LeaseController = await openController(fixture);
        controller = running;
        const sdk: HitchletClient = new HitchletClient(running.origin, { auth: { kind: "bearer", token: fixture.token } });
        const first: AcquireReceipt = await sdk.legacyTickets.acquire(fixture.request, { idempotencyKey: "concurrent-cancel-first" });
        const second: AcquireReceipt = await sdk.legacyTickets.acquire(fixture.request, { idempotencyKey: "concurrent-cancel-second" });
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
        expect(await sdk.legacyTickets.get(cancelled)).toMatchObject({ phase: "released" });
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
                await sdk.legacyTickets.cancel(ticketId, {}, { idempotencyKey: "cancel-during-reservation" });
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

it("preserves the original contract and public SDK commands across claim, credential rotation and Controller reopen", async function testLifecycle(): Promise<void>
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
        const acquire: PreparedTicketCommand = await lostCommand(lossy.legacyTickets.acquire(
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
        const rotated: Awaited<ReturnType<ManagementService["issueCredential"]>> = await new ManagementService(
            controller.storage,
        ).issueCredential(fixture.consumerId, fixture.adminId, randomUUID());
        await controller.storage.run(
            "UPDATE consumer_credentials SET revoked_at_ms=? WHERE token_hash=?",
            [Date.now(), createHash("sha256").update(fixture.token).digest("hex")],
        );
        await controller.close();
        controller = undefined;
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: rotated.token } });
        expect((await sdk.legacyTickets.resume(acquire)).ticket.id).toBe(ticketId);
        expect(await controller.storage.get("SELECT count(*) n FROM tickets WHERE consumer_id=?", [fixture.consumerId]))
            .toEqual({ n: 1n });
        const retired: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        await expect(retired.legacyTickets.resume(acquire)).rejects.toMatchObject({ statusCode: 401 });

        await controller.tickets.refreshSimulatorFixtureObservation();
        const reservation: Awaited<ReturnType<TicketService["reserveNext"]>> = await controller.tickets.reserveNext();
        expect(reservation).toMatchObject({ ticketId });
        const underway: HitchletLeaseContract | undefined = await controller.contracts.read(ticketId);
        expect(underway).toMatchObject({
            status: TicketStatus.Offered, revision: 2,
            fulfillment: { evidence: { kind: LeaseContractEvidenceKind.Provision, allocationId: reservation?.allocationId } },
        });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await sdk.legacyTickets.waitUntilReady(ticketId, { timeoutMilliseconds: 2_000 });
        await expect(sdk.legacyTickets.getAccess(ticketId, { idempotencyKey: "before-claim" })).rejects.toMatchObject({
            code: "lease_not_accessible",
        });
        const renewPath: string = `/v1/tickets/${ticketId}/renew`;
        const lostRenewal: HitchletClient = new HitchletClient(controller.origin, {
            auth: { kind: "bearer", token: rotated.token },
            fetch: dropAcceptedWrite(renewPath),
        });
        const claim: PreparedTicketCommand = await lostCommand(lostRenewal.legacyTickets.claim(ticketId, {
            idempotencyKey: "original-claim",
        }));
        if (claim.kind !== "renew")
        {
            throw new Error("Expected the prepared claim renewal");
        }
        expect((await sdk.legacyTickets.get(ticketId)).lease).toMatchObject({ claimedAt: null, expiresAt: ready.lease.expiresAt });
        expect(await controller.contracts.read(ticketId)).toEqual(underway);
        expect(await controller.leases.reconcilePending()).toBe(1);
        const confirmed: RenewReceipt = await sdk.legacyTickets.resume(claim);
        expect(confirmed).toMatchObject({
            leaseId: ready.lease.id, offlineEnforcement: "not_guaranteed", guardAcknowledgementId: null,
        });
        expect(await controller.contracts.read(ticketId)).toMatchObject({
            status: TicketStatus.Active, fulfillerId: underway?.fulfillerId,
        });
        expect(await sdk.legacyTickets.getAccess(ticketId, { idempotencyKey: "after-claim" })).toMatchObject({
            leaseId: confirmed.leaseId, leaseVersion: confirmed.leaseVersion, access: { expiresAt: confirmed.expiresAt },
        });

        const renew: PreparedTicketCommand = await lostCommand(lostRenewal.legacyTickets.renew(
            ticketId, { requestedTtlSec: 600 }, { idempotencyKey: "shorter-confirmed-window" },
        ));
        if (renew.kind !== "renew")
        {
            throw new Error("Expected the prepared shorter renewal");
        }
        expect((await sdk.legacyTickets.get(ticketId)).lease?.expiresAt).toBe(confirmed.expiresAt);
        await controller.leases.reconcilePending();
        const shortened: RenewReceipt = await sdk.legacyTickets.resume(renew);
        expect(shortened.leaseVersion).toBe(confirmed.leaseVersion + 1);
        expect(Date.parse(shortened.expiresAt)).toBeLessThan(Date.parse(confirmed.expiresAt));

        const lostRelease: HitchletClient = new HitchletClient(controller.origin, {
            auth: { kind: "bearer", token: rotated.token },
            fetch: dropAcceptedWrite(`/v1/tickets/${ticketId}/release`),
        });
        const release: PreparedTicketCommand = await lostCommand(lostRelease.legacyTickets.release(
            ticketId, { reclaimable: true }, { idempotencyKey: "original-release" },
        ));
        if (release.kind !== "release")
        {
            throw new Error("Expected the prepared release command");
        }
        expect(await outstanding(controller.storage, ticketId)).toBe(1n);
        await controller.close();
        controller = undefined;
        controller = await openController(fixture);
        const reopened: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: rotated.token } });
        expect(await reopened.legacyTickets.resume(release)).toMatchObject({ id: ticketId, phase: "releasing" });
        await controller.worker.reconcileExpiries();
        expect(await controller.contracts.read(ticketId)).toMatchObject({
            status: TicketStatus.Recalling, recall: { confirmation: null }, settlement: null,
        });
        await expect(reopened.legacyTickets.getAccess(ticketId, { idempotencyKey: "during-return" })).rejects.toMatchObject({
            code: "lease_not_accessible",
        });
        expect(await outstanding(controller.storage, ticketId)).toBe(1n);
        await controller.worker.reconcileBeforeScheduling();
        await controller.worker.reconcileExpiries();
        expect(await reopened.legacyTickets.waitUntilReleased(ticketId, { timeoutMilliseconds: 2_000 })).toMatchObject({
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
                kind: LeaseContractEvidenceKind.Cleanup, ticketId, leaseId: confirmed.leaseId,
                allocationId: reservation?.allocationId, operationId: cleanup.id, generation: confirmed.generation,
                controlVersion: Number(cleanup.control_version),
            } } },
            settlement: { kind: TicketSettlementKind.Recalled },
        });
        expect(await reopened.legacyTickets.resume(release)).toMatchObject({ id: ticketId, phase: "released" });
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

it("withdraws a queued contract and retains the claim when an unclaimed environment expires with unknown cleanup", async function testUnclaimedReturns(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const queued: AcquireReceipt = await sdk.legacyTickets.acquire(fixture.request, { idempotencyKey: "withdraw-queued" });
        expect(await sdk.legacyTickets.cancel(queued.ticket.id, {}, { idempotencyKey: "ordinary-cancel" })).toMatchObject({
            phase: "released",
        });
        await controller.worker.reconcileExpiries();
        expect(await controller.contracts.read(queued.ticket.id)).toMatchObject({
            status: TicketStatus.Settled, settlement: { kind: TicketSettlementKind.Withdrawn },
        });
        expect(await controller.storage.get("SELECT id FROM allocations WHERE ticket_id=?", [queued.ticket.id])).toBeUndefined();

        const created: AcquireReceipt = await sdk.legacyTickets.acquire(fixture.request, { idempotencyKey: "turn-back-unclaimed-created" });
        const ticketId: string = created.ticket.id;
        await controller.tickets.refreshSimulatorFixtureObservation();
        expect(await controller.tickets.reserveNext()).toMatchObject({ ticketId });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await sdk.legacyTickets.waitUntilReady(ticketId, { timeoutMilliseconds: 2_000 });
        expect(ready.lease.claimedAt).toBeNull();
        const claimDeadline: number = Date.parse(ready.lease.claimBy);
        await controller.close();
        controller = undefined;
        controller = await openController(fixture, "wrong_runtime", atClaimDeadline);
        expect(await controller.worker.reconcileExpiries()).toBe(1);
        const reopened: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        expect(await reopened.legacyTickets.get(ticketId)).toMatchObject({ phase: "releasing", terminalReason: "unclaimed_timeout" });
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

it("reconciles a lost IDE mount response against the same confirmed Docker lease", async function testSameLeaseToolMount(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    const operationIds: string[] = [];
    const containerId: string = "b".repeat(64);
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture, "none", Date.now, mountRuntime);
        const sdk: HitchletClient = new HitchletClient(controller.origin, {auth: {kind: "bearer", token: fixture.token}});
        const acquired: AcquireReceipt = await sdk.legacyTickets.acquire(fixture.request, {idempotencyKey: "tool-test-acquire"});
        const ticketId: string = acquired.ticket.id;
        await controller.tickets.refreshSimulatorFixtureObservation();
        await controller.tickets.reserveNext();
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await sdk.legacyTickets.waitUntilReady(ticketId, {timeoutMilliseconds: 2_000});
        const claim: RenewOutcome = await controller.leases.renew(fixture.consumerId, ticketId, "tool-test-claim", {
            generation: ready.lease.generation, expectedLeaseVersion: ready.lease.version,
        });
        expect(claim.outcome).toBe("pending");
        await controller.leases.reconcilePending();
        const ownLease: Awaited<ReturnType<typeof sdk.legacyTickets.get>> = await sdk.legacyTickets.get(ticketId);
        if (ownLease.lease?.claimedAt === null || !ownLease.lease)
        {
            throw new Error("Expected a confirmed fixture lease");
        }
        const body: VsCodeMountRequest = {leaseId: ownLease.lease.id, generation: ownLease.lease.generation};
        const key: Readonly<Record<"idempotencyKey", string>> = {idempotencyKey: "tool-test-install"};
        // The fixture uses the real HTTP/SQLite path. The native effect is isolated behind the approved Runtime callback.
        await controller.storage.run(`INSERT INTO operations(id,installation_id,allocation_id,runtime_identity_id,connection_revision_id,
                image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,
                next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
            SELECT ?,installation_id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,
                controller_epoch,kind,step_key,?,'succeeded',request_hash,json_set(intent_json,'$.executionMode','portainer',
                    '$.runtimeConfig',json('{"runtimeProfile":{"toolPacksEnabled":true}}')),
                next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms
            FROM operations WHERE kind='allocation.provision' AND allocation_id=(SELECT id FROM allocations WHERE ticket_id=?)`,
            [randomUUID(), "controlled-tool-test-native-observation", ticketId]);
        await controller.storage.run(`UPDATE managed_resources SET provider_id=? WHERE kind='container'
            AND allocation_id=(SELECT id FROM allocations WHERE ticket_id=?)`, [containerId, ticketId]);
        await expect(sdk.legacyTickets.mountVsCode(ticketId, {...body, generation: body.generation + 1}, key)).rejects.toMatchObject({statusCode: 412});
        const rejected: Response = await fetch(new URL(`/v1/tickets/${ticketId}/tools/vscode`, controller.origin), {
            method: "POST",
            headers: {Authorization: `Bearer ${fixture.token}`, "Content-Type": "application/json", "Idempotency-Key": key.idempotencyKey},
            body: JSON.stringify(body),
        });
        expect(rejected.status).toBe(503);
        expect(await rejected.json()).toMatchObject({error: {code: "tool_pack_mount_unconfirmed", retryable: true}});
        expect(await controller.storage.get("SELECT mounted_at_ms FROM ticket_vscode_mounts")).toEqual({mounted_at_ms: null});
        await controller.close();
        controller = undefined;
        controller = await openController(fixture, "none", Date.now, mountRuntime);
        const resumed: HitchletClient = new HitchletClient(controller.origin, {auth: {kind: "bearer", token: fixture.token}});
        const [left, right]: Awaited<ReturnType<typeof sdk.legacyTickets.mountVsCode>>[] = await Promise.all([
            resumed.legacyTickets.mountVsCode(ticketId, body, key),
            resumed.legacyTickets.mountVsCode(ticketId, body, key),
        ]);
        expect(left).toEqual(right);
        expect(left).toMatchObject({...body, ticketId, operationId: operationIds[0], executable: "/opt/hitchlet-tools/vscode/bin/code-server"});
        expect(operationIds).toEqual([operationIds[0], operationIds[0]]);
        expect(await resumed.legacyTickets.get(ticketId)).toEqual(ownLease);
        const storage: Storage = controller.storage;
        const originalTransaction: Storage["batchTransaction"] = storage.batchTransaction;
        storage.batchTransaction = returnBeforeConfirmation;
        const racingKey: string = "tool-test-return-race";
        await expect(resumed.legacyTickets.mountVsCode(ticketId, body, {idempotencyKey: racingKey})).rejects.toMatchObject({statusCode: 409});
        expect(await resumed.legacyTickets.get(ticketId)).toMatchObject({phase: "releasing"});
        expect(await storage.get("SELECT response_status FROM idempotency_keys WHERE route_scope='tickets.tools.vscode' AND idempotency_key=?", [racingKey]))
            .toEqual({response_status: null});
        await expect(resumed.legacyTickets.mountVsCode(ticketId, body, key)).rejects.toMatchObject({statusCode: 409});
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
                expect(await resumed.legacyTickets.release(ticketId, {reclaimable: true}, {idempotencyKey: "tool-test-release"})).toMatchObject({phase: "releasing"});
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
            return statement.sql.includes("UPDATE ticket_vscode_mounts");
        }
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }

    /**
     * Simulates loss of the first Runtime response, followed by reobservation of the same mount.
     * @param target - The workload derived from the real ready ledger.
     * @param digest - The configured immutable tool package.
     * @param operationId - The durable request shared across Controller reopen.
     */
    async function mountRuntime(target: VsCodeRuntimeTarget, digest: string, operationId: string): Promise<void>
    {
        expect(target.containerId).toBe(containerId);
        expect(digest).toBe(`sha256:${"a".repeat(64)}`);
        operationIds.push(operationId);
        if (operationIds.length === 1)
        {
            throw new Error("Fixture lost the response after mounting");
        }
        await delay(100);
    }
}, 15_000);

it("does not accept a first claim after its deadline passes before the locked SQLite write", async function testLateFirstClaim(): Promise<void>
{
    const fixture: LeaseFixture = await seedFixture();
    let controller: LeaseController | undefined;
    try
    {
        controller = await openController(fixture);
        const sdk: HitchletClient = new HitchletClient(controller.origin, { auth: { kind: "bearer", token: fixture.token } });
        const acquired: AcquireReceipt = await sdk.legacyTickets.acquire(fixture.request, { idempotencyKey: "late-first-claim-acquire" });
        await controller.tickets.refreshSimulatorFixtureObservation();
        const reservation: Awaited<ReturnType<TicketService["reserveNext"]>> = await controller.tickets.reserveNext();
        expect(reservation).toMatchObject({ ticketId: acquired.ticket.id });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await sdk.legacyTickets.waitUntilReady(acquired.ticket.id, { timeoutMilliseconds: 2_000 });
        const pending: RenewOutcome = await controller.leases.renew(
            fixture.consumerId,
            acquired.ticket.id,
            "late-first-claim-renewal",
            {
                generation: ready.lease.generation,
                expectedLeaseVersion: ready.lease.version,
                requestedTtlSec: 900,
            },
        );
        expect(pending.outcome).toBe("pending");
        const renewalId: string | undefined = pending.outcome === "pending" ? pending.renewal.id : undefined;
        if (renewalId === undefined)
        {
            throw new Error("Expected the first claim to be pending");
        }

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
        expect(await controller.contracts.read(acquired.ticket.id)).toMatchObject({ status: "offered" });
        expect(await controller.storage.get("SELECT claimed_at_ms FROM leases WHERE ticket_id=?", [acquired.ticket.id])).toEqual({ claimed_at_ms: null });
        expect(await controller.leases.reconcilePending()).toBe(1);
        expect(await controller.storage.get("SELECT state FROM lease_renewals WHERE id=?", [renewalId])).toEqual({ state: "rejected" });
        expect(await controller.contracts.read(acquired.ticket.id)).toMatchObject({ status: "offered" });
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
        const acquired: AcquireReceipt = await sdk.legacyTickets.acquire(fixture.request, { idempotencyKey: "late-ordinary-renewal-acquire" });
        await controller.tickets.refreshSimulatorFixtureObservation();
        const reservation: Awaited<ReturnType<TicketService["reserveNext"]>> = await controller.tickets.reserveNext();
        expect(reservation).toMatchObject({ ticketId: acquired.ticket.id });
        await controller.worker.reconcileBeforeScheduling();
        const ready: ReadyTicketView = await sdk.legacyTickets.waitUntilReady(acquired.ticket.id, { timeoutMilliseconds: 2_000 });
        const claim: RenewOutcome = await controller.leases.renew(
            fixture.consumerId,
            acquired.ticket.id,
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
            [acquired.ticket.id],
        );
        if (claimed === undefined)
        {
            throw new Error("Missing claimed lease");
        }
        await controller.storage.run(
            "UPDATE leases SET claim_by_ms=? WHERE ticket_id=?",
            [Date.now() - 1, acquired.ticket.id],
        );
        const timelyRenewal: RenewOutcome = await controller.leases.renew(
            fixture.consumerId,
            acquired.ticket.id,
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
            [acquired.ticket.id],
        );
        if (renewed === undefined)
        {
            throw new Error("Missing lease after the timely renewal");
        }
        expect(renewed.version).toBe(claimed.version + 1n);

        const lateRenewal: RenewOutcome = await controller.leases.renew(
            fixture.consumerId,
            acquired.ticket.id,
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
            [lockedDeadline, acquired.ticket.id],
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
            [acquired.ticket.id],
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
            [acquired.ticket.id],
        )).toEqual({ ...renewed, version: renewed.version + 1n, expires_at_ms: BigInt(lockedDeadline), state: "revoking" });
    }
    finally
    {
        await controller?.close();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 15_000);
