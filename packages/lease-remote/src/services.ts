import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import type { Duplex } from "node:stream";
import { z } from "zod";
import {
    effectiveLeaseAccessExpiry,
    isLeaseAccessAuthorized,
    isLeaseAccessible,
} from "@hitchlet/access";
import { LeaseTiming } from "@hitchlet/leases";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import {
    leaseRemotePorts,
    LeaseRemoteStatusSchema,
    type DesktopPack,
    type LeaseDesktopProtocol,
} from "@hitchlet/contracts";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import type {
    LeaseRemoteBinding,
    LeaseRemoteCleanupPage,
    LeaseRemoteRuntime,
    LeaseRemoteStore,
    LeaseRemoteWorkload,
} from "./ports.js";
import type { RemoteEndpoint } from "./targets.js";

/** Narrow secret operations used for original service credentials. */
export interface LeaseRemoteSecretStore
{
    /**
     * Stores secret material and returns its stable reference.
     * @param value - Secret material to persist.
     * @returns Stable opaque reference for the stored secret.
     */
    put(value: string): Promise<string>;
    /**
     * Reads secret material by its stable reference.
     * @param ref - Stable opaque reference previously returned by put.
     * @returns Stored secret material.
     */
    get(ref: string): Promise<string>;
    /**
     * Removes the exact stored credential reference.
     * @param ref - Stable opaque reference to remove.
     */
    remove(ref: string): Promise<void>;
}

/**
 * Reads the current controller time.
 * @returns Current time in Unix milliseconds.
 */
type ControllerClock = () => number;

/** Explicit dependencies for the managed lease remote service. */
export interface LeaseRemoteServicePorts
{
    /** Original lease binding and cleanup cursor store. */
    readonly store: LeaseRemoteStore;
    /** Owner-scoped Lease and authorization facts. */
    readonly access: LeaseAccessReadPort;
    /** Verified native workload runtime and banner verification. */
    readonly runtime: LeaseRemoteRuntime;
    /** Protected original credential storage. */
    readonly secrets: LeaseRemoteSecretStore;
    /** Controller clock in Unix milliseconds. */
    readonly now?: ControllerClock;
    /** Lease usage policy; defaults to the shared Lease timing. */
    readonly usage?: LeaseUsagePort;
}

/** SSH credential stored for one original service binding. */
interface SshCredential
{
    /** Protocol marker. */
    readonly protocol: "ssh";
    /** Public key installed for the service. */
    readonly publicKey: string;
    /** Private key returned to the authorized owner. */
    readonly privateKey: string;
}

/** VNC credential stored for one original service binding. */
interface VncCredential
{
    /** Protocol marker. */
    readonly protocol: "vnc";
    /** Password installed for the desktop service. */
    readonly password: string;
}

/** Stored credential document for an original service binding. */
type RemoteCredential = SshCredential | VncCredential;

/** Generated SSH key material for a new original service binding. */
interface GeneratedSshKey
{
    /** OpenSSH authorized_keys public key. */
    readonly publicKey: string;
    /** OpenSSH private key presented to the owner. */
    readonly privateKey: string;
}

/** Active original lease generation and allocation. */
interface ActiveLease
{
    /** Original lease identity. */
    readonly id: string;
    /** Lease and allocation generation. */
    readonly generation: number;
    /** Original allocation identity. */
    readonly allocation: string;
    /** Effective authorization expiry in epoch milliseconds. */
    readonly expiresAt: number;
}

const protocols: readonly LeaseDesktopProtocol[] = ["ssh", "vnc"];
const credentialSchema: z.ZodType<RemoteCredential> = z.discriminatedUnion("protocol", [
    z.object({
        protocol: z.literal("ssh"),
        publicKey: z.string(),
        privateKey: z.string(),
    }),
    z.object({ protocol: z.literal("vnc"), password: z.string() }),
]);

/** Ed25519 key object pair before OpenSSH encoding. */
interface Ed25519KeyPair
{
    /** Generated private key object. */
    readonly privateKey: KeyObject;
}

/** Ed25519 JWK fields used to construct the OpenSSH envelope. */
interface Ed25519Jwk
{
    /** Base64url encoded public key bytes. */
    readonly x?: string;
    /** Base64url encoded private seed bytes. */
    readonly d?: string;
}

/** Observed identity reported by an opened native service. */
interface OpenedService
{
    /** User reported by the native service. */
    readonly username: string;
    /** Observed host key fingerprint. */
    readonly fingerprint: string | null;
}

/**
 * Encodes a bounded SSH protocol length prefix.
 * @param value - Unsigned 32-bit field value.
 * @returns Four big-endian bytes.
 */
function sshLength(value: number): Buffer
{
    const bytes: Buffer = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
}

/**
 * Encodes one SSH wire-format string.
 * @param value - UTF-8 text or raw bytes.
 * @returns Length-prefixed SSH string bytes.
 */
function sshString(value: string | Buffer): Buffer
{
    const bytes: Buffer = typeof value === "string" ? Buffer.from(value) : value;
    return Buffer.concat([sshLength(bytes.length), bytes]);
}

/**
 * Generates an Ed25519 key pair encoded as OpenSSH private and public text.
 * @returns OpenSSH encoded public and private key material.
 */
function generateSshKey(): GeneratedSshKey
{
    const pair: Ed25519KeyPair = generateKeyPairSync("ed25519");
    const jwk: Ed25519Jwk = pair.privateKey.export({
        format: "jwk",
    });
    if (!jwk.x || !jwk.d)
    {
        throw new Error("Ed25519 key bytes are missing");
    }
    const publicBytes: Buffer = Buffer.from(jwk.x, "base64url");
    const seed: Buffer = Buffer.from(jwk.d, "base64url");
    if (publicBytes.length !== 32 || seed.length !== 32)
    {
        throw new Error("Ed25519 keys require 32-byte public and seed values");
    }
    const publicBlob: Buffer = Buffer.concat([
        sshString("ssh-ed25519"),
        sshString(publicBytes),
    ]);
    const check: Buffer = randomBytes(4);
    const privateBlock: Buffer = Buffer.concat([
        check,
        check,
        publicBlob,
        sshString(Buffer.concat([seed, publicBytes])),
        sshString("hitchlet"),
    ]);
    const paddingLength: number = 8 - (privateBlock.length % 8);
    const paddingValues: number[] = [];
    for (let index: number = 1; index <= paddingLength; index++)
    {
        paddingValues.push(index);
    }
    const padding: Buffer = Buffer.from(paddingValues);
    const envelope: Buffer = Buffer.concat([
        Buffer.from("openssh-key-v1\0"),
        sshString("none"),
        sshString("none"),
        sshString(""),
        sshLength(1),
        sshString(publicBlob),
        sshString(Buffer.concat([privateBlock, padding])),
    ]);
    const encodedLines: string[] = envelope.toString("base64").match(/.{1,70}/gu) ?? [];
    return {
        privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${encodedLines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
        publicKey: `ssh-ed25519 ${publicBlob.toString("base64")} hitchlet`,
    };
}

/**
 * Creates fresh credentials for one original service binding.
 * @param protocol - Service protocol being enabled.
 * @returns Stored credential document before secret persistence.
 */
function createCredential(protocol: LeaseDesktopProtocol): RemoteCredential
{
    if (protocol === "ssh")
    {
        const keys: GeneratedSshKey = generateSshKey();
        return {
            protocol: "ssh",
            publicKey: keys.publicKey,
            privateKey: keys.privateKey,
        };
    }
    return { protocol: "vnc", password: randomBytes(6).toString("base64url") };
}

/** Coordinates original lease service bindings and their native cleanup. */
export class LeaseRemoteServices
{
    /** In-process serialization keyed by original allocation identity. */
    private readonly operations: Map<string, Promise<unknown>> = new Map<string, Promise<unknown>>();
    /** Opaque continuation for the next cleanup scan page. */
    private cleanupCursor: string | undefined;
    /** Original lease binding store supplied by the application. */
    private readonly store: LeaseRemoteStore;
    /** Owner-scoped Lease facts supplied by the application. */
    private readonly access: LeaseAccessReadPort;
    /** Verified native workload runtime supplied by the application. */
    private readonly runtime: LeaseRemoteRuntime;
    /** Protected original credential storage supplied by the application. */
    private readonly secrets: LeaseRemoteSecretStore;
    /** Controller clock in Unix milliseconds. */
    private readonly now: ControllerClock;
    /** Lease usage policy used by every authorization check. */
    private readonly timing: LeaseUsagePort;

    /**
     * Connects managed remote service orchestration to its supplied ports.
     * @param ports - Store, access, runtime, secret, clock and usage ports.
     */
    public constructor(ports: LeaseRemoteServicePorts)
    {
        this.store = ports.store;
        this.access = ports.access;
        this.runtime = ports.runtime;
        this.secrets = ports.secrets;
        this.now = ports.now ?? Date.now;
        this.timing = ports.usage ?? new LeaseTiming();
    }

    /**
     * Reads the authorized original lease generation and its allocation.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param allowStopped - Allows a stopped workload while authorization remains valid.
     * @returns Original active lease facts, when accessible.
     */
    private async lease(
        owner: string,
        ticket: string,
        allowStopped: boolean = false,
    ): Promise<ActiveLease | undefined>
    {
        const lease: Awaited<ReturnType<LeaseAccessReadPort["readLeaseAccessContext"]>> =
            await this.access.readLeaseAccessContext(ticket, owner);
        const generation: number | null | undefined = lease?.facts.generation;
        const authorized: typeof isLeaseAccessible =
            allowStopped && lease?.facts.observedState === "stopped"
                ? isLeaseAccessAuthorized
                : isLeaseAccessible;
        if (
            !lease ||
            generation == null ||
            lease.executionMode !== "docker" ||
            !authorized(lease.facts, generation, this.now(), this.timing)
        )
        {
            return undefined;
        }
        const allocation: string | undefined = await this.store.allocation(lease.leaseId, generation);
        if (!allocation)
        {
            return undefined;
        }
        return {
            id: lease.leaseId,
            generation,
            allocation,
            expiresAt: effectiveLeaseAccessExpiry(lease.facts),
        };
    }

    /**
     * Reads the current remote service status for one authorized lease.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @returns Validated status entries for each service protocol.
     */
    public async status(owner: string, ticket: string): Promise<z.infer<typeof LeaseRemoteStatusSchema>>
    {
        const lease: ActiveLease | undefined = await this.lease(owner, ticket, true);
        if (!lease)
        {
            throw notFound();
        }
        const rows: readonly LeaseRemoteBinding[] = await this.store.list(lease.id, lease.generation);
        const desktops: readonly DesktopPack[] = await this.desktopOptions(
            lease.allocation,
            lease.generation,
        );
        return LeaseRemoteStatusSchema.parse(
            protocols.map((protocol: LeaseDesktopProtocol) => this.statusEntry(rows, desktops, protocol)),
        );
    }

    /**
     * Projects one status row from the current bindings and available desktop packs.
     * @param rows - Current service bindings on the lease.
     * @param desktops - Desktop packs available to the workload.
     * @param protocol - Service protocol to project.
     * @returns One validated status entry input.
     */
    private statusEntry(
        rows: readonly LeaseRemoteBinding[],
        desktops: readonly DesktopPack[],
        protocol: LeaseDesktopProtocol,
    ): Record<string, unknown>
    {
        const row: LeaseRemoteBinding | undefined = rows.find(
            (item: LeaseRemoteBinding) => item.protocol === protocol,
        );
        return {
            protocol,
            state: row?.state ?? "closed",
            issue: row?.issue ?? null,
            ...(protocol === "vnc"
                ? { desktops, ...(row?.desktop ? { desktop: row.desktop } : {}) }
                : {}),
        };
    }

    /**
     * Reads desktop packs available to the original workload, tolerating unavailable runtimes.
     * @param allocationId - Original allocation identity.
     * @param generation - Lease and allocation generation.
     * @returns Available desktop packs, or an empty list.
     */
    private async desktopOptions(
        allocationId: string,
        generation: number,
    ): Promise<readonly DesktopPack[]>
    {
        try
        {
            const workload: LeaseRemoteWorkload = await this.runtime.workload(
                allocationId,
                generation,
                false,
            );
            return await workload.desktops();
        }
        catch
        {
            return [];
        }
    }

    /**
     * Lists protocols whose original service is ready for the owner.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @returns Ready service protocols.
     */
    public async available(owner: string, ticket: string): Promise<LeaseDesktopProtocol[]>
    {
        const lease: ActiveLease | undefined = await this.lease(owner, ticket);
        if (!lease)
        {
            return [];
        }
        return (await this.store.list(lease.id, lease.generation))
            .filter((row: LeaseRemoteBinding) => row.state === "ready")
            .map((row: LeaseRemoteBinding) => row.protocol);
    }

    /**
     * Enables or disables a service binding on the original lease.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param protocol - Service protocol to change.
     * @param enabled - Whether the service should be enabled.
     * @param desktop - Requested desktop pack for VNC.
     * @param expectedBinding - Original binding that must still be current.
     * @returns Updated service status.
     */
    public async change(
        owner: string,
        ticket: string,
        protocol: LeaseDesktopProtocol,
        enabled: boolean,
        desktop?: DesktopPack,
        expectedBinding?: string,
    ): Promise<z.infer<typeof LeaseRemoteStatusSchema>>
    {
        return this.withLease(
            owner,
            ticket,
            (lease: ActiveLease): Promise<z.infer<typeof LeaseRemoteStatusSchema>> =>
                this.changeLease(owner, ticket, lease, protocol, enabled, desktop, expectedBinding),
            !enabled,
        );
    }

    /**
     * Applies one authorized service change while serialized for its allocation.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param lease - Current authorized lease facts.
     * @param protocol - Service protocol to change.
     * @param enabled - Whether the service should be enabled.
     * @param desktop - Requested desktop pack for VNC.
     * @param expectedBinding - Original binding that must still be current.
     * @returns Updated service status.
     */
    private async changeLease(
        owner: string,
        ticket: string,
        lease: ActiveLease,
        protocol: LeaseDesktopProtocol,
        enabled: boolean,
        desktop: DesktopPack | undefined,
        expectedBinding: string | undefined,
    ): Promise<z.infer<typeof LeaseRemoteStatusSchema>>
    {
        const row: LeaseRemoteBinding | undefined = (await this.store.list(lease.id, lease.generation)).find(
            (item: LeaseRemoteBinding) => item.protocol === protocol,
        );
        if (expectedBinding && row?.secretRef !== expectedBinding)
        {
            throw notFound();
        }
        if (enabled)
        {
            await this.enableService(owner, ticket, lease, protocol, row, desktop);
        }
        else if (row && (!desktop || row.desktop === desktop))
        {
            await this.store.update(row, "closing", null);
            await this.finishClose(row).catch((): undefined => undefined);
        }
        return this.status(owner, ticket);
    }

    /**
     * Opens or reuses a managed service and returns its authorized endpoint.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param protocol - Service protocol to open.
     * @param desktop - Requested desktop pack for VNC.
     * @returns Authorized endpoint with original binding identity.
     */
    public async openManaged(
        owner: string,
        ticket: string,
        protocol: LeaseDesktopProtocol,
        desktop?: DesktopPack,
    ): Promise<RemoteEndpoint>
    {
        return this.withLease(
            owner,
            ticket,
            (lease: ActiveLease): Promise<RemoteEndpoint> =>
                this.openManagedLease(owner, ticket, lease, protocol, desktop),
        );
    }

    /**
     * Enables a missing service and returns its freshly read endpoint.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param lease - Current authorized lease facts.
     * @param protocol - Service protocol to open.
     * @param desktop - Requested desktop pack for VNC.
     * @returns Authorized endpoint with original binding identity.
     */
    private async openManagedLease(
        owner: string,
        ticket: string,
        lease: ActiveLease,
        protocol: LeaseDesktopProtocol,
        desktop: DesktopPack | undefined,
    ): Promise<RemoteEndpoint>
    {
        const row: LeaseRemoteBinding | undefined = (await this.store.list(lease.id, lease.generation)).find(
            (item: LeaseRemoteBinding) => item.protocol === protocol,
        );
        if (
            row?.state !== "ready" ||
            (desktop && row.desktop !== desktop) ||
            (protocol === "ssh" && !(await this.listenerAvailable(row, lease)))
        )
        {
            await this.enableService(owner, ticket, lease, protocol, row, desktop);
        }
        const endpoint: RemoteEndpoint | undefined = await this.endpoint(
            owner,
            ticket,
            protocol,
            desktop,
        );
        if (!endpoint)
        {
            throw conflict("access_material_unavailable");
        }
        return endpoint;
    }

    /**
     * Checks whether the existing service listener still accepts a consumer stream.
     * @param row - Current service binding.
     * @param lease - Current authorized lease facts.
     * @returns Whether the listener accepted a stream.
     */
    private async listenerAvailable(row: LeaseRemoteBinding, lease: ActiveLease): Promise<boolean>
    {
        try
        {
            const socket: Duplex = await this.dial(
                row,
                lease.expiresAt,
                AbortSignal.timeout(5000),
            );
            socket.destroy();
            return true;
        }
        catch
        {
            return false;
        }
    }

    /**
     * Runs an operation serialized for one authorized lease allocation.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param action - Action receiving the revalidated lease.
     * @param allowStopped - Allows a stopped workload while authorization remains valid.
     * @returns The action outcome.
     */
    private async withLease<T>(
        owner: string,
        ticket: string,
        action: (lease: ActiveLease) => Promise<T>,
        allowStopped: boolean = false,
    ): Promise<T>
    {
        const lease: ActiveLease | undefined = await this.lease(owner, ticket, allowStopped);
        if (!lease)
        {
            throw notFound();
        }
        return this.serialize(
            lease.allocation,
            () => this.runWithRequiredLease(owner, ticket, lease, allowStopped, action),
        );
    }

    /**
     * Revalidates the original lease before running a serialized action.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param expected - Lease selected before serialization.
     * @param allowStopped - Allows a stopped workload while authorization remains valid.
     * @param action - Action receiving the current lease.
     * @returns The action outcome.
     */
    private async runWithRequiredLease<T>(
        owner: string,
        ticket: string,
        expected: ActiveLease,
        allowStopped: boolean,
        action: (lease: ActiveLease) => Promise<T>,
    ): Promise<T>
    {
        return action(await this.requireLease(owner, ticket, expected, allowStopped));
    }

    /**
     * Requires the current original lease generation to match the expected identity.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param expected - Lease bound before the protected operation.
     * @param allowStopped - Allows a stopped workload while authorization remains valid.
     * @returns The current matching lease facts.
     */
    private async requireLease(
        owner: string,
        ticket: string,
        expected: ActiveLease,
        allowStopped: boolean = false,
    ): Promise<ActiveLease>
    {
        const current: ActiveLease | undefined = await this.lease(owner, ticket, allowStopped);
        if (
            current?.id !== expected.id ||
            current.generation !== expected.generation ||
            current.allocation !== expected.allocation
        )
        {
            throw notFound();
        }
        return current;
    }

    /**
     * Enables the selected service, replacing an earlier binding when needed.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param lease - Current authorized lease facts.
     * @param protocol - Service protocol to enable.
     * @param row - Current binding for this protocol, if any.
     * @param desktop - Requested desktop pack for VNC.
     * @returns Whether the service became ready.
     */
    private async enableService(
        owner: string,
        ticket: string,
        lease: ActiveLease,
        protocol: LeaseDesktopProtocol,
        row: LeaseRemoteBinding | undefined,
        desktop: DesktopPack | undefined,
    ): Promise<boolean>
    {
        if (row?.state === "closing")
        {
            throw conflict("lease_not_accessible");
        }
        const selected: DesktopPack | null =
            protocol === "vnc" ? (desktop ?? row?.desktop ?? "basic") : null;
        if (!selected || selected === row?.desktop)
        {
            return this.start(owner, ticket, lease, protocol, selected, row);
        }
        if (
            (row || desktop) &&
            !(await this.desktopOptions(lease.allocation, lease.generation)).includes(selected)
        )
        {
            throw conflict("tool_pack_unsupported");
        }
        if (!row)
        {
            return this.start(owner, ticket, lease, protocol, selected);
        }
        await this.store.update(row, "closing", null);
        await this.finishClose(row);
        let started: boolean = false;
        try
        {
            started = await this.start(owner, ticket, lease, protocol, selected);
            return started;
        }
        finally
        {
            if (!started && row.state === "ready" && row.desktop)
            {
                await this.restoreDesktop(owner, ticket, lease, row.desktop).catch(
                    (): undefined => undefined,
                );
            }
        }
    }

    /**
     * Restores the previous desktop once a failed replacement is fully cleaned up.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param lease - Current authorized lease facts.
     * @param desktop - Previous desktop pack to restore.
     */
    private async restoreDesktop(
        owner: string,
        ticket: string,
        lease: ActiveLease,
        desktop: DesktopPack,
    ): Promise<void>
    {
        await this.requireLease(owner, ticket, lease);
        const failed: LeaseRemoteBinding | undefined = (await this.store.list(lease.id, lease.generation)).find(
            (row: LeaseRemoteBinding) => row.protocol === "vnc",
        );
        // Only replace a failed attempt once its mount and service have been cleaned up.
        if (failed && failed.state !== "unavailable")
        {
            return;
        }
        if (failed)
        {
            await this.forget(failed);
        }
        await this.start(owner, ticket, lease, "vnc", desktop);
    }

    /**
     * Starts one service binding for the original workload and verifies its banner.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param lease - Current authorized lease facts.
     * @param protocol - Service protocol to start.
     * @param selected - Selected desktop pack for VNC, or null for SSH.
     * @param row - Existing binding to retry, if any.
     * @returns Whether the service became ready.
     */
    private async start(
        owner: string,
        ticket: string,
        lease: ActiveLease,
        protocol: LeaseDesktopProtocol,
        selected: DesktopPack | null,
        row?: LeaseRemoteBinding,
    ): Promise<boolean>
    {
        if (!row)
        {
            const credentials: RemoteCredential = createCredential(protocol);
            const secret: string = await this.secrets.put(JSON.stringify(credentials));
            try
            {
                if (
                    !(await this.store.add(
                        lease.id,
                        lease.generation,
                        protocol,
                        lease.allocation,
                        secret,
                        selected,
                    ))
                )
                {
                    throw conflict("lease_not_accessible");
                }
            }
            catch (error: unknown)
            {
                await this.secrets.remove(secret);
                throw error;
            }
            row = (await this.store.list(lease.id, lease.generation)).find(
                (item: LeaseRemoteBinding) => item.protocol === protocol,
            );
        }
        if (!row)
        {
            throw notFound();
        }
        await this.store.update(row, "opening", null);
        let issue: string = "device_unavailable";
        let cleanup: (() => Promise<void>) | undefined;
        try
        {
            const workload: LeaseRemoteWorkload = await this.runtime.workload(
                row.allocationId,
                row.generation,
                false,
            );
            const credentials: RemoteCredential = credentialSchema.parse(
                JSON.parse(await this.secrets.get(row.secretRef)),
            );
            if (credentials.protocol !== protocol)
            {
                throw new Error("Remote credential protocol changed");
            }
            let pack: string | undefined;
            if (protocol === "vnc")
            {
                issue = "desktop_tool_unavailable";
                cleanup = () => this.stop(workload, protocol);
                pack = await workload.attach(
                    row.desktop ?? "basic",
                    () => this.revalidateLease(owner, ticket, lease),
                );
                if (!pack)
                {
                    await this.store.update(row, "unavailable", issue);
                    return false;
                }
            }
            issue = "service_unavailable";
            cleanup ??= () => this.stop(workload, protocol);
            const result: OpenedService | undefined =
                await workload.open(
                    protocol,
                    credentials.protocol === "ssh" ? credentials.publicKey : credentials.password,
                    pack,
                );
            if (!result)
            {
                await cleanup?.();
                cleanup = undefined;
                await this.store.update(row, "unavailable", "unsupported_image");
                return false;
            }
            const current: ActiveLease = await this.requireLease(owner, ticket, lease);
            issue = "consumer_path_unavailable";
            const signal: AbortSignal = AbortSignal.timeout(10_000);
            const socket: Duplex = await this.dial(row, current.expiresAt, signal);
            try
            {
                await this.runtime.verifyBanner(socket, protocol, signal);
            }
            finally
            {
                socket.destroy();
            }
            await this.requireLease(owner, ticket, lease);
            await this.store.update(
                row,
                "ready",
                null,
                result.username,
                result.fingerprint,
            );
            return true;
        }
        catch
        {
            if (cleanup)
            {
                try
                {
                    await cleanup();
                }
                catch
                {
                    await this.store.update(row, "closing", issue);
                    return false;
                }
            }
            await this.store.update(row, "unavailable", issue);
        }
        return false;
    }

    /**
     * Reads the current original binding endpoint for one protocol.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param protocol - Service protocol requested.
     * @param desktop - Requested desktop pack for VNC.
     * @returns Authorized endpoint bound to the original secret reference.
     */
    public async endpoint(
        owner: string,
        ticket: string,
        protocol: LeaseDesktopProtocol,
        desktop?: DesktopPack,
    ): Promise<RemoteEndpoint | undefined>
    {
        const lease: ActiveLease | undefined = await this.lease(owner, ticket);
        if (!lease)
        {
            return undefined;
        }
        const row: LeaseRemoteBinding | undefined = (await this.store.list(lease.id, lease.generation)).find(
            (item: LeaseRemoteBinding) => item.protocol === protocol,
        );
        if (
            !row ||
            row.state !== "ready" ||
            !row.username ||
            (desktop && row.desktop !== desktop)
        )
        {
            return undefined;
        }
        const username: string = row.username;
        return {
            host: "localhost",
            port: leaseRemotePorts[protocol],
            binding: row.secretRef,
            generation: lease.generation,
            username,
            ...(row.fingerprint ? { hostKeyFingerprint: row.fingerprint } : {}),
            dial: async (signal: AbortSignal): Promise<Duplex> =>
            {
                const current: ActiveLease | undefined = await this.lease(owner, ticket);
                const active: LeaseRemoteBinding | undefined =
                    current &&
                    (await this.store.list(current.id, current.generation)).find(
                        (item: LeaseRemoteBinding) => item.protocol === protocol,
                    );
                if (
                    !current ||
                    active?.state !== "ready" ||
                    active.secretRef !== row.secretRef
                )
                {
                    throw notFound();
                }
                try
                {
                    return await this.dial(row, current.expiresAt, signal);
                }
                catch (failure: unknown)
                {
                    signal.throwIfAborted();
                    await this.change(
                        owner,
                        ticket,
                        protocol,
                        true,
                        undefined,
                        row.secretRef,
                    );
                    const recoveredLease: ActiveLease | undefined = await this.lease(owner, ticket);
                    const recovered: LeaseRemoteBinding | undefined =
                        recoveredLease &&
                        (await this.store.list(
                            recoveredLease.id,
                            recoveredLease.generation,
                        )).find((item: LeaseRemoteBinding) => item.protocol === protocol);
                    if (
                        !recoveredLease ||
                        recovered?.state !== "ready" ||
                        recovered.secretRef !== row.secretRef ||
                        recovered.fingerprint !== row.fingerprint
                    )
                    {
                        throw failure;
                    }
                    return this.dial(recovered, recoveredLease.expiresAt, signal);
                }
            },
            credentials: async (): Promise<RemoteCredential> =>
            {
                const credentials: RemoteCredential = credentialSchema.parse(
                    JSON.parse(await this.secrets.get(row.secretRef)),
                );
                if (credentials.protocol !== protocol)
                {
                    throw notFound();
                }
                return credentials;
            },
        };
    }

    /**
     * Reconciles outstanding bindings from the store's bounded cleanup scan.
     */
    public async reconcile(): Promise<void>
    {
        const page: LeaseRemoteCleanupPage =
            this.cleanupCursor === undefined
                ? await this.store.released()
                : await this.store.released(this.cleanupCursor);
        this.cleanupCursor = page.next;
        const busy: Set<string> = new Set<string>(this.operations.keys());
        await Promise.all(
            page.items.map((item: LeaseRemoteCleanupPage["items"][number]) =>
                this.reconcileItem(item, busy),
            ),
        );
    }

    /**
     * Reconciles one cleanup candidate unless its allocation has work in flight.
     * @param item - Cleanup candidate from the store scan.
     * @param busy - Allocations with an in-flight operation at scan time.
     */
    private async reconcileItem(
        item: LeaseRemoteCleanupPage["items"][number],
        busy: Set<string>,
    ): Promise<void>
    {
        if (busy.has(item.allocationId))
        {
            return;
        }
        await this.serialize(
            item.allocationId,
            () => this.reconcileBinding(item),
        ).catch((): undefined => undefined);
    }

    /**
     * Closes and forgets one still-current cleanup binding.
     * @param item - Cleanup candidate from the store scan.
     */
    private async reconcileBinding(item: LeaseRemoteCleanupPage["items"][number]): Promise<void>
    {
        const current: LeaseRemoteBinding | undefined = (await this.store.list(
            item.leaseId,
            item.generation,
        )).find((entry: LeaseRemoteBinding) => entry.protocol === item.protocol);
        if (
            !current ||
            current.secretRef !== item.secretRef ||
            current.state !== item.state
        )
        {
            return;
        }
        if (!item.allocationCleaned)
        {
            await this.finishClose(current);
        }
        else
        {
            await this.forget(current);
        }
    }

    /**
     * Serializes work for one original allocation in explicit order.
     * @param allocation - Original allocation identity.
     * @param action - Protected action.
     * @returns The action outcome.
     */
    private async serialize<T>(allocation: string, action: () => Promise<T>): Promise<T>
    {
        const earlier: Promise<unknown> | undefined = this.operations.get(allocation);
        const result: Promise<T> = (earlier?.catch((): undefined => undefined) ?? Promise.resolve()).then(
            action,
        );
        this.operations.set(allocation, result);
        try
        {
            return await result;
        }
        finally
        {
            if (this.operations.get(allocation) === result)
            {
                this.operations.delete(allocation);
            }
        }
    }

    /**
     * Stops the service and removes its desktop mount before forgetting the binding.
     * @param binding - Original service binding being retired.
     */
    private async finishClose(binding: LeaseRemoteBinding): Promise<void>
    {
        const workload: LeaseRemoteWorkload = await this.runtime.workload(
            binding.allocationId,
            binding.generation,
            true,
        );
        await this.stop(workload, binding.protocol);
        await this.forget(binding);
    }

    /**
     * Stops one service and removes its VNC desktop mount.
     * @param workload - Verified workload runtime operations.
     * @param protocol - Service protocol to stop.
     */
    private async stop(workload: LeaseRemoteWorkload, protocol: LeaseDesktopProtocol): Promise<void>
    {
        await workload.close(protocol);
        if (protocol === "vnc")
        {
            await workload.detach();
        }
    }

    /**
     * Removes original credentials and the exact binding record.
     * @param binding - Original binding whose cleanup is verified.
     */
    private async forget(binding: LeaseRemoteBinding): Promise<void>
    {
        await this.secrets.remove(binding.secretRef);
        await this.store.remove(binding);
    }

    /**
     * Revalidates the original lease before a native write boundary.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket requested by the owner.
     * @param lease - Lease bound before the native operation.
     */
    private async revalidateLease(
        owner: string,
        ticket: string,
        lease: ActiveLease,
    ): Promise<void>
    {
        await this.requireLease(owner, ticket, lease);
    }

    /**
     * Dials the current consumer path for an original binding.
     * @param binding - Original service binding.
     * @param expiresAtMs - Current effective authorization expiry.
     * @param signal - Cancellation of the native connection or probe.
     * @returns Connected consumer stream.
     */
    private async dial(
        binding: LeaseRemoteBinding,
        expiresAtMs: number,
        signal: AbortSignal,
    ): Promise<Duplex>
    {
        const workload: LeaseRemoteWorkload = await this.runtime.workload(
            binding.allocationId,
            binding.generation,
            false,
        );
        return workload.dial(binding.protocol, expiresAtMs, signal);
    }
}
