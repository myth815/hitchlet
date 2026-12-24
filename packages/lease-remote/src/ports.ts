import type { Duplex } from "node:stream";
import type { DesktopPack, LeaseDesktopProtocol } from "@hitchlet/contracts";

/** One protocol binding for a particular lease generation. */
export interface LeaseRemoteBinding
{
    /** Original lease identity. */
    readonly leaseId: string;
    /** Lease and allocation generation. */
    readonly generation: number;
    /** Service protocol. */
    readonly protocol: LeaseDesktopProtocol;
    /** Original allocation identity. */
    readonly allocationId: string;
    /** Lifecycle state of this binding. */
    readonly state: "opening" | "ready" | "closing" | "unavailable";
    /** Reference to the protected credentials. */
    readonly secretRef: string;
    /** User reported by the native service. */
    readonly username: string | null;
    /** Observed host key fingerprint. */
    readonly fingerprint: string | null;
    /** Reason reported when the service cannot be used. */
    readonly issue: string | null;
    /** Requested desktop pack for VNC. */
    readonly desktop: DesktopPack | null;
}

/** A bounded cleanup scan. The storage adapter alone interprets the cursor. */
export interface LeaseRemoteCleanupPage
{
    /** Bindings awaiting native or credential cleanup. */
    readonly items: readonly (LeaseRemoteBinding & {
        /** Whether the allocation is already confirmed absent. */
        readonly allocationCleaned: boolean;
    })[];
    /** Opaque continuation for this cleanup scan. */
    readonly next?: string;
}

/** Binding commands are fenced by lease, generation, protocol and secret reference. */
export interface LeaseRemoteStore
{
    /**
     * Reads the allocation identified by this lease generation.
     * @param leaseId - Original lease identity.
     * @param generation - Lease and allocation generation.
     * @returns Original allocation, if the lease generation still exists.
     */
    allocation(leaseId: string, generation: number): Promise<string | undefined>;
    /**
     * Reads all service bindings on the original allocation.
     * @param leaseId - Original lease identity.
     * @param generation - Lease and allocation generation.
     * @returns Current bindings on this lease.
     */
    list(leaseId: string, generation: number): Promise<readonly LeaseRemoteBinding[]>;
    /**
     * Inserts an opening binding only if the lease still permits it.
     * @param leaseId - Original lease identity.
     * @param generation - Lease and allocation generation.
     * @param protocol - Service protocol.
     * @param allocationId - Original allocation identity.
     * @param secretRef - Reference to the protected credentials.
     * @param desktop - Requested desktop pack for VNC.
     * @returns Whether a new binding was created.
     */
    add(
        leaseId: string,
        generation: number,
        protocol: LeaseDesktopProtocol,
        allocationId: string,
        secretRef: string,
        desktop: DesktopPack | null,
    ): Promise<boolean>;
    /**
     * Updates only the original binding, preserving identity fields not replaced.
     * @param binding - Original service and credential binding.
     * @param state - Lifecycle state of this binding.
     * @param issue - Reason reported when the service cannot be used.
     * @param username - User reported by the native service.
     * @param fingerprint - Observed host key fingerprint.
     */
    update(
        binding: LeaseRemoteBinding,
        state: LeaseRemoteBinding["state"],
        issue: string | null,
        username?: string | null,
        fingerprint?: string | null,
    ): Promise<void>;
    /**
     * Removes the exact binding after service and credential cleanup.
     * @param binding - Original service and credential binding.
     */
    remove(binding: LeaseRemoteBinding): Promise<void>;
    /**
     * Reads outstanding termination, interrupted opens and retired generations.
     * @param cursor - Continuation from the last cleanup page.
     * @returns One bounded page and its continuation.
     */
    released(cursor?: string): Promise<LeaseRemoteCleanupPage>;
}

/** Runtime effects scoped to a verified tenant workload. */
export interface LeaseRemoteWorkload
{
    /**
     * Reads the desktop packs available to this workload.
     * @returns Available desktop packs.
     */
    desktops(): Promise<readonly DesktopPack[]>;
    /**
     * Installs the selected pack with a final lease check at the write boundary.
     * @param desktop - Requested desktop pack for VNC.
     * @param revalidate - Checks the lease immediately before the native write.
     * @returns Verified mount path when installed.
     */
    attach(desktop: DesktopPack, revalidate: () => Promise<void>): Promise<string | undefined>;
    /**
     * Removes the pack from this workload.
     */
    detach(): Promise<void>;
    /**
     * Starts the native service and returns its observed identity.
     * @param protocol - Service protocol.
     * @param credential - Public key or VNC password for the original binding.
     * @param pack - Verified desktop pack mount.
     * @returns Observed identity or undefined for an unsupported image.
     */
    open(
        protocol: LeaseDesktopProtocol,
        credential: string,
        pack?: string,
    ): Promise<{
        /** User reported by the native service. */
        username: string;
        /** Observed host key fingerprint. */
        fingerprint: string | null;
    } | undefined>;
    /**
     * Stops only the named service.
     * @param protocol - Service protocol.
     */
    close(protocol: LeaseDesktopProtocol): Promise<void>;
    /**
     * Dials the tenant path using the current effective expiry.
     * @param protocol - Service protocol.
     * @param expiresAtMs - Current effective expiry in epoch milliseconds.
     * @param signal - Cancellation of the native connection or probe.
     * @returns The connected stream.
     */
    dial(protocol: LeaseDesktopProtocol, expiresAtMs: number, signal: AbortSignal): Promise<Duplex>;
}

/** Resolves the original allocation and its generation before a native action. */
export interface LeaseRemoteRuntime
{
    /**
     * Cleanup may need a retired connection revision to remove the original binding.
     * @param allocationId - Original allocation identity.
     * @param generation - Lease and allocation generation.
     * @param cleanup - Allow a retired connection for cleanup only.
     * @returns Verified native runtime operations.
     */
    workload(allocationId: string, generation: number, cleanup: boolean): Promise<LeaseRemoteWorkload>;
    /**
     * Checks the banner on this stream without acquiring a new endpoint.
     * @param socket - Already established tenant stream.
     * @param protocol - Service protocol.
     * @param signal - Cancellation of the native connection or probe.
     */
    verifyBanner(socket: Duplex, protocol: LeaseDesktopProtocol, signal: AbortSignal): Promise<void>;
}
