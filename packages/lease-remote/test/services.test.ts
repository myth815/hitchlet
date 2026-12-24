import { PassThrough } from "node:stream";
import type { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import {
    leaseRemotePorts,
    type DesktopPack,
    type LeaseDesktopProtocol,
} from "@hitchlet/contracts";
import type {
    LeaseAccessContext,
    LeaseAccessReadPort,
} from "@hitchlet/contracts/lease-access";
import {
    LeaseRemoteServices,
    type LeaseRemoteBinding,
    type LeaseRemoteCleanupPage,
    type LeaseRemoteRuntime,
    type LeaseRemoteSecretStore,
    type LeaseRemoteStore,
    type LeaseRemoteWorkload,
    type RemoteEndpoint,
} from "../src/index.js";

/** Recorded native open request. */
interface OpenedCall
{
    /** Service protocol opened. */
    readonly protocol: LeaseDesktopProtocol;
    /** Credential passed to the native service. */
    readonly credential: string;
    /** Verified desktop pack mount. */
    readonly pack: string | undefined;
}

/** Recorded workload resolution. */
interface WorkloadCall
{
    /** Original allocation identity. */
    readonly allocationId: string;
    /** Lease and allocation generation. */
    readonly generation: number;
    /** Whether retired connection cleanup was requested. */
    readonly cleanup: boolean;
}

/** Observed native service identity. */
interface OpenedIdentity
{
    /** Account name reported by the service. */
    readonly username: string;
    /** Host key fingerprint observed by the service. */
    readonly fingerprint: string | null;
}

/** Decoded stored VNC credential fixture. */
interface StoredVncCredential
{
    /** Stored protocol marker. */
    readonly protocol: string;
    /** Stored VNC password. */
    readonly password?: string;
}

/** Status returned by a service change. */
type RemoteStatus = Awaited<ReturnType<LeaseRemoteServices["change"]>>;

/** Service and observable ports used by one fixture scenario. */
interface Fixture
{
    /** Managed remote service under test. */
    readonly service: LeaseRemoteServices;
    /** Binding store fixture. */
    readonly store: TestStore;
    /** Native runtime fixture. */
    readonly runtime: TestRuntime;
    /** Credential storage fixture. */
    readonly secrets: TestSecrets;
}

/** In-memory binding store with explicit cleanup pages. */
class TestStore implements LeaseRemoteStore
{
    /** Current service bindings. */
    public bindings: LeaseRemoteBinding[] = [];
    /** Queued cleanup scan pages. */
    public cleanupPages: LeaseRemoteCleanupPage[] = [];
    /** Cursors observed on cleanup scans. */
    public releasedCursors: (string | undefined)[] = [];
    /** Bindings removed after verified cleanup. */
    public removed: LeaseRemoteBinding[] = [];

    /**
     * Reads the original allocation for any generation fixture.
     * @returns Original allocation identity.
     */
    public async allocation(): Promise<string>
    {
        return "allocation";
    }

    /**
     * Lists current bindings for one lease generation.
     * @param leaseId - Original lease identity.
     * @param generation - Lease and allocation generation.
     * @returns Matching bindings.
     */
    public async list(
        leaseId: string,
        generation: number,
    ): Promise<readonly LeaseRemoteBinding[]>
    {
        return this.bindings.filter(
            (entry: LeaseRemoteBinding) =>
                entry.leaseId === leaseId && entry.generation === generation,
        );
    }

    /**
     * Adds a new opening binding unless one already exists.
     * @param leaseId - Original lease identity.
     * @param generation - Lease and allocation generation.
     * @param protocol - Service protocol.
     * @param allocationId - Original allocation identity.
     * @param secretRef - Stored credential reference.
     * @param desktop - Selected desktop pack.
     * @returns Whether the binding was added.
     */
    public async add(
        leaseId: string,
        generation: number,
        protocol: LeaseDesktopProtocol,
        allocationId: string,
        secretRef: string,
        desktop: DesktopPack | null,
    ): Promise<boolean>
    {
        if (
            this.bindings.some(
                (entry: LeaseRemoteBinding) =>
                    entry.leaseId === leaseId &&
                    entry.generation === generation &&
                    entry.protocol === protocol,
            )
        )
        {
            return false;
        }
        this.bindings.push({
            leaseId,
            generation,
            protocol,
            allocationId,
            state: "opening",
            secretRef,
            username: null,
            fingerprint: null,
            issue: null,
            desktop,
        });
        return true;
    }

    /**
     * Updates the exact original binding while preserving omitted fields.
     * @param binding - Original binding identity.
     * @param state - New lifecycle state.
     * @param issue - New issue text.
     * @param username - Native account name.
     * @param fingerprint - Native host key fingerprint.
     */
    public async update(
        binding: LeaseRemoteBinding,
        state: LeaseRemoteBinding["state"],
        issue: string | null,
        username?: string | null,
        fingerprint?: string | null,
    ): Promise<void>
    {
        const index: number = this.bindings.findIndex(
            (entry: LeaseRemoteBinding) =>
                entry.leaseId === binding.leaseId &&
                entry.generation === binding.generation &&
                entry.protocol === binding.protocol &&
                entry.secretRef === binding.secretRef,
        );
        if (index < 0)
        {
            return;
        }
        const current: LeaseRemoteBinding = this.bindings[index]!;
        this.bindings[index] = {
            ...current,
            state,
            issue,
            username: username === undefined ? current.username : username,
            fingerprint:
                fingerprint === undefined ? current.fingerprint : fingerprint,
        };
    }

    /**
     * Removes the exact binding after verified cleanup.
     * @param binding - Original binding identity.
     */
    public async remove(binding: LeaseRemoteBinding): Promise<void>
    {
        this.removed.push(binding);
        this.bindings = this.bindings.filter(
            (entry: LeaseRemoteBinding) =>
                entry.leaseId !== binding.leaseId ||
                entry.generation !== binding.generation ||
                entry.protocol !== binding.protocol ||
                entry.secretRef !== binding.secretRef,
        );
    }

    /**
     * Returns the next queued cleanup page and records its cursor.
     * @param cursor - Continuation from the previous page.
     * @returns Bounded cleanup page.
     */
    public async released(cursor?: string): Promise<LeaseRemoteCleanupPage>
    {
        this.releasedCursors.push(cursor);
        return this.cleanupPages.shift() ?? { items: [] };
    }
}

/** In-memory protected credential store. */
class TestSecrets implements LeaseRemoteSecretStore
{
    /** Stored credential documents by reference. */
    public readonly values: Map<string, string> = new Map<string, string>();
    /** Next allocated secret revision. */
    public next: number = 0;
    /** References removed after verified cleanup. */
    public readonly removed: string[] = [];

    /**
     * Stores a new credential document.
     * @param value - Credential JSON.
     * @returns New stable reference.
     */
    public async put(value: string): Promise<string>
    {
        const ref: string = "secret-" + ++this.next;
        this.values.set(ref, value);
        return ref;
    }

    /**
     * Reads a stored credential document.
     * @param ref - Stable credential reference.
     * @returns Stored credential JSON.
     */
    public async get(ref: string): Promise<string>
    {
        const value: string | undefined = this.values.get(ref);
        if (value === undefined)
        {
            throw new Error("Missing secret");
        }
        return value;
    }

    /**
     * Removes a stored credential reference.
     * @param ref - Stable credential reference.
     */
    public async remove(ref: string): Promise<void>
    {
        this.removed.push(ref);
        this.values.delete(ref);
    }
}

/** Programmable native workload runtime double. */
class TestRuntime implements LeaseRemoteRuntime
{
    /** Desktop packs offered by the workload. */
    public desktopsAvailable: DesktopPack[] = ["xfce", "lxqt", "basic"];
    /** Banner returned by the workload connection. */
    public banner: string = "RFB 003.008\n";
    /** Currently mounted desktop pack. */
    public mounted: DesktopPack | undefined;
    /** Native open requests observed. */
    public readonly opens: OpenedCall[] = [];
    /** Workload resolution requests observed. */
    public readonly workloadCalls: WorkloadCall[] = [];
    /** Protocols closed natively. */
    public readonly closed: LeaseDesktopProtocol[] = [];
    /** Number of desktop detach calls. */
    public detached: number = 0;
    /** Dial failures applied in order. */
    public readonly dialFailures: Error[] = [];
    /** Total dial attempts. */
    public dialCalls: number = 0;
    /** Incrementing SSH fingerprint counter. */
    public fingerprints: number = 0;

    /**
     * Resolves a workload double bound to one allocation generation.
     * @param allocationId - Original allocation identity.
     * @param generation - Lease and allocation generation.
     * @param cleanup - Whether cleanup authority was requested.
     * @returns Workload operations bound to this fixture.
     */
    public async workload(
        allocationId: string,
        generation: number,
        cleanup: boolean,
    ): Promise<LeaseRemoteWorkload>
    {
        this.workloadCalls.push({ allocationId, generation, cleanup });
        return {
            desktops: async (): Promise<readonly DesktopPack[]> =>
                this.desktopsAvailable,
            attach: async (
                desktop: DesktopPack,
                revalidate: () => Promise<void>,
            ): Promise<string | undefined> =>
            {
                await revalidate();
                if (desktop === "lxqt")
                {
                    throw new Error("Missing image");
                }
                if (this.mounted !== undefined && this.mounted !== desktop)
                {
                    throw new Error("Desktop already mounted");
                }
                this.mounted = desktop;
                return "/opt/hitchlet-tools/remote-vnc";
            },
            detach: async (): Promise<void> =>
            {
                this.detached++;
                this.mounted = undefined;
            },
            open: async (
                protocol: LeaseDesktopProtocol,
                credential: string,
                pack?: string,
            ): Promise<OpenedIdentity | undefined> =>
            {
                this.opens.push({ protocol, credential, pack });
                return protocol === "ssh"
                    ? {
                          username: "tenant",
                          fingerprint: "SHA256:host" + ++this.fingerprints,
                      }
                    : { username: "ubuntu", fingerprint: null };
            },
            close: async (protocol: LeaseDesktopProtocol): Promise<void> =>
            {
                this.closed.push(protocol);
            },
            dial: async (
                protocol: LeaseDesktopProtocol,
                expiresAtMs: number,
                signal: AbortSignal,
            ): Promise<Duplex> =>
            {
                this.dialCalls++;
                void protocol;
                void expiresAtMs;
                signal.throwIfAborted();
                const failure: Error | undefined = this.dialFailures.shift();
                if (failure)
                {
                    throw failure;
                }
                return new PassThrough();
            },
        };
    }

    /**
     * Verifies the configured banner prefix for the service protocol.
     * @param socket - Established consumer stream.
     * @param protocol - Service protocol expected on the stream.
     * @param signal - Cancellation signal.
     */
    public async verifyBanner(
        socket: Duplex,
        protocol: LeaseDesktopProtocol,
        signal: AbortSignal,
    ): Promise<void>
    {
        void socket;
        void signal;
        const prefix: string = protocol === "ssh" ? "SSH-" : "RFB ";
        if (!this.banner.startsWith(prefix))
        {
            throw new Error("Protocol did not respond");
        }
    }
}

/**
 * Builds one owner-scoped lease access port fixture.
 * @param now - Fixed controller time.
 * @param observedState - Current workload state.
 * @returns Lease access read port.
 */
function leaseAccess(
    now: number,
    observedState: string = "running",
): LeaseAccessReadPort
{
    return {
        readLeaseAccessContext: async (
            ticketId: string,
            consumerId: string,
        ): Promise<LeaseAccessContext> =>
        {
            expect({ ticketId, consumerId }).toEqual({
                ticketId: "ticket",
                consumerId: "owner",
            });
            return {
                leaseId: "lease",
                leaseVersion: 1,
                executionMode: "docker",
                accessSecretRef: null,
                facts: {
                    phase: "ready",
                    leaseState: "active",
                    desiredState: "present",
                    observedState,
                    claimedAtMs: now,
                    generation: 1,
                    expiresAtMs: now + 60_000,
                    networkRevoked: false,
                    storageRevoked: false,
                },
                readAcceptedRequest: (): unknown => null,
                readDeliveryAccess: (): unknown => null,
            };
        },
    };
}

/**
 * Composes a service with fresh test ports.
 * @param now - Fixed controller time.
 * @returns Service and its observable fixture ports.
 */
function fixture(now: number = 10_000): Fixture
{
    const store: TestStore = new TestStore();
    const runtime: TestRuntime = new TestRuntime();
    const secrets: TestSecrets = new TestSecrets();
    const service: LeaseRemoteServices = new LeaseRemoteServices({
        store,
        access: leaseAccess(now),
        runtime,
        secrets,
        now: () => now,
    });
    return { service, store, runtime, secrets };
}

describe("managed lease remote services", () =>
{
    it("opens a managed VNC service with binding identity and reuses it", async () =>
    {
        const { service, store, runtime, secrets }: Fixture = fixture();
        const opened: RemoteEndpoint = await service.openManaged(
            "owner",
            "ticket",
            "vnc",
            "xfce",
        );
        expect(opened).toMatchObject({
            host: "localhost",
            port: leaseRemotePorts.vnc,
            binding: "secret-1",
            generation: 1,
            username: "ubuntu",
        });
        expect(store.bindings).toEqual([
            {
                leaseId: "lease",
                generation: 1,
                protocol: "vnc",
                allocationId: "allocation",
                state: "ready",
                secretRef: "secret-1",
                username: "ubuntu",
                fingerprint: null,
                issue: null,
                desktop: "xfce",
            },
        ]);
        const credential: StoredVncCredential = JSON.parse(
            secrets.values.get("secret-1") ?? "",
        );
        expect(credential.protocol).toBe("vnc");
        expect(runtime.opens).toEqual([
            {
                protocol: "vnc",
                credential: credential.password,
                pack: "/opt/hitchlet-tools/remote-vnc",
            },
        ]);
        expect(await opened.credentials?.()).toEqual({
            protocol: "vnc",
            password: credential.password,
        });
        expect(await service.available("owner", "ticket")).toEqual(["vnc"]);
        const reused: RemoteEndpoint = await service.openManaged(
            "owner",
            "ticket",
            "vnc",
            "xfce",
        );
        expect(reused.binding).toBe("secret-1");
        expect(runtime.opens).toHaveLength(1);
        const status: RemoteStatus = await service.change(
            "owner",
            "ticket",
            "vnc",
            false,
            "xfce",
        );
        expect(
            status.find((entry) => entry.protocol === "vnc")?.state,
        ).toBe("closed");
        expect(runtime.closed).toEqual(["vnc"]);
        expect(runtime.detached).toBe(1);
        expect(runtime.mounted).toBeUndefined();
        expect(store.bindings).toEqual([]);
        expect(secrets.values.size).toBe(0);
    });

    it("restores the previous desktop after a failed desktop switch", async () =>
    {
        const { service, runtime }: Fixture = fixture();
        const original: RemoteEndpoint = await service.openManaged(
            "owner",
            "ticket",
            "vnc",
            "xfce",
        );
        await expect(
            service.openManaged("owner", "ticket", "vnc", "lxqt"),
        ).rejects.toMatchObject({ code: "access_material_unavailable" });
        expect(runtime.mounted).toBe("xfce");
        const restored: RemoteEndpoint | undefined = await service.endpoint(
            "owner",
            "ticket",
            "vnc",
            "xfce",
        );
        expect(restored?.binding).not.toBe(original.binding);
        expect(
            await service.endpoint("owner", "ticket", "vnc", "lxqt"),
        ).toBeUndefined();
    });

    it("cleans a started SSH service when banner verification fails", async () =>
    {
        const { service, store, runtime }: Fixture = fixture();
        runtime.banner = "invalid";
        await expect(
            service.openManaged("owner", "ticket", "ssh"),
        ).rejects.toMatchObject({ code: "access_material_unavailable" });
        expect(runtime.closed).toEqual(["ssh"]);
        expect(store.bindings).toHaveLength(1);
        expect(store.bindings[0]).toMatchObject({
            protocol: "ssh",
            state: "unavailable",
            issue: "consumer_path_unavailable",
        });
        expect(
            await service.endpoint("owner", "ticket", "ssh"),
        ).toBeUndefined();
    });

    it("replaces the original binding and retries when an endpoint dial fails", async () =>
    {
        const now: number = 10_000;
        const { service, store, runtime, secrets }: Fixture = fixture(now);
        const original: LeaseRemoteBinding = {
            leaseId: "lease",
            generation: 1,
            protocol: "vnc",
            allocationId: "allocation",
            state: "ready",
            secretRef: "secret-original",
            username: "ubuntu",
            fingerprint: null,
            issue: null,
            desktop: "xfce",
        };
        store.bindings.push(original);
        secrets.values.set(
            "secret-original",
            JSON.stringify({ protocol: "vnc", password: "p@ssword" }),
        );
        runtime.mounted = "xfce";
        const endpoint: RemoteEndpoint | undefined = await service.endpoint(
            "owner",
            "ticket",
            "vnc",
        );
        expect(endpoint).toBeDefined();
        runtime.dialFailures.push(new Error("listener stopped"));
        const socket: Duplex = await endpoint!.dial!(AbortSignal.timeout(1000));
        expect(socket).toBeInstanceOf(PassThrough);
        expect(runtime.opens).toHaveLength(1);
        expect(runtime.opens[0]?.protocol).toBe("vnc");
        expect(store.bindings[0]).toMatchObject({
            secretRef: "secret-original",
            state: "ready",
            issue: null,
        });
        expect(
            await service.endpoint("owner", "ticket", "vnc"),
        ).toBeDefined();
        await expect(
            service.change(
                "owner",
                "ticket",
                "vnc",
                false,
                "xfce",
                "wrong-binding",
            ),
        ).rejects.toMatchObject({ code: "not_found" });
    });

    it("reconciles cleanup pages with opaque cursors and allocationCleaned", async () =>
    {
        const { service, store, runtime, secrets }: Fixture = fixture();
        const closingBinding: LeaseRemoteBinding = {
            leaseId: "lease",
            generation: 1,
            protocol: "vnc",
            allocationId: "allocation",
            state: "closing",
            secretRef: "secret-closing",
            username: "ubuntu",
            fingerprint: null,
            issue: null,
            desktop: "xfce",
        };
        const cleanedBinding: LeaseRemoteBinding = {
            leaseId: "lease",
            generation: 1,
            protocol: "ssh",
            allocationId: "allocation",
            state: "unavailable",
            secretRef: "secret-cleaned",
            username: null,
            fingerprint: null,
            issue: "consumer_path_unavailable",
            desktop: null,
        };
        store.bindings.push(closingBinding, cleanedBinding);
        secrets.values.set(
            "secret-closing",
            JSON.stringify({ protocol: "vnc", password: "p@ssword" }),
        );
        secrets.values.set(
            "secret-cleaned",
            JSON.stringify({
                protocol: "ssh",
                publicKey: "ssh-ed25519 fixture",
                privateKey: "fixture",
            }),
        );
        runtime.mounted = "xfce";
        store.cleanupPages.push(
            {
                items: [{ ...closingBinding, allocationCleaned: false }],
                next: "page-2",
            },
            { items: [{ ...cleanedBinding, allocationCleaned: true }] },
        );
        await service.reconcile();
        expect(store.releasedCursors).toEqual([undefined]);
        expect(runtime.workloadCalls).toEqual([
            { allocationId: "allocation", generation: 1, cleanup: true },
        ]);
        expect(runtime.closed).toEqual(["vnc"]);
        expect(runtime.detached).toBe(1);
        expect(store.bindings).toEqual([cleanedBinding]);
        await service.reconcile();
        expect(store.releasedCursors).toEqual([undefined, "page-2"]);
        expect(runtime.workloadCalls).toHaveLength(1);
        expect(store.bindings).toEqual([]);
        expect(store.removed.map((entry) => entry.secretRef)).toEqual([
            "secret-closing",
            "secret-cleaned",
        ]);
        expect(secrets.removed).toEqual([
            "secret-closing",
            "secret-cleaned",
        ]);
        await service.reconcile();
        expect(store.releasedCursors).toEqual([
            undefined,
            "page-2",
            undefined,
        ]);
    });

    it("ignores a cleanup snapshot superseded by the current binding", async () =>
    {
        const { service, store, runtime }: Fixture = fixture();
        const current: LeaseRemoteBinding = {
            leaseId: "lease",
            generation: 1,
            protocol: "vnc",
            allocationId: "allocation",
            state: "closing",
            secretRef: "secret-current",
            username: "ubuntu",
            fingerprint: null,
            issue: null,
            desktop: "xfce",
        };
        store.bindings.push(current);
        store.cleanupPages.push({
            items: [
                {
                    ...current,
                    state: "ready",
                    allocationCleaned: false,
                },
            ],
        });
        await service.reconcile();
        expect(runtime.workloadCalls).toEqual([]);
        expect(store.bindings).toEqual([current]);
        expect(store.removed).toEqual([]);
    });
});
