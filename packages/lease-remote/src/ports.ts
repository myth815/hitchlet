import type { Duplex } from "node:stream";
import type { DesktopPack, LeaseDesktopProtocol } from "@hitchlet/contracts";

/** One protocol binding for a particular lease generation. */
export interface LeaseRemoteBinding
{
    readonly leaseId: string;
    readonly generation: number;
    readonly protocol: LeaseDesktopProtocol;
    readonly allocationId: string;
    readonly state: "opening" | "ready" | "closing" | "unavailable";
    readonly secretRef: string;
    readonly username: string | null;
    readonly fingerprint: string | null;
    readonly issue: string | null;
    readonly desktop: DesktopPack | null;
}

/** A bounded cleanup scan. The storage adapter alone interprets the cursor. */
export interface LeaseRemoteCleanupPage
{
    readonly items: readonly (LeaseRemoteBinding & { readonly allocationCleaned: boolean })[];
    readonly next?: string;
}

/** Binding commands are fenced by lease, generation, protocol and secret reference. */
export interface LeaseRemoteStore
{
    /** Reads the allocation identified by this lease generation. */
    allocation(leaseId: string, generation: number): Promise<string | undefined>;
    /** Reads all service bindings on the original allocation. */
    list(leaseId: string, generation: number): Promise<readonly LeaseRemoteBinding[]>;
    /** Inserts an opening binding only if the lease still permits it. */
    add(
        leaseId: string,
        generation: number,
        protocol: LeaseDesktopProtocol,
        allocationId: string,
        secretRef: string,
        desktop: DesktopPack | null,
    ): Promise<boolean>;
    /** Updates only the original binding, preserving identity fields not replaced. */
    update(
        binding: LeaseRemoteBinding,
        state: LeaseRemoteBinding["state"],
        issue: string | null,
        username?: string | null,
        fingerprint?: string | null,
    ): Promise<void>;
    /** Removes the exact binding after service and credential cleanup. */
    remove(binding: LeaseRemoteBinding): Promise<void>;
    /** Reads outstanding termination, interrupted opens and retired generations. */
    released(cursor?: string): Promise<LeaseRemoteCleanupPage>;
}

/** Runtime effects scoped to a verified tenant workload. */
export interface LeaseRemoteWorkload
{
    /** Reads the desktop packs available to this workload. */
    desktops(): Promise<readonly DesktopPack[]>;
    /** Installs the selected pack with a final lease check at the write boundary. */
    attach(desktop: DesktopPack, revalidate: () => Promise<void>): Promise<string | undefined>;
    /** Removes the pack from this workload. */
    detach(): Promise<void>;
    /** Starts the native service and returns its observed identity. */
    open(
        protocol: LeaseDesktopProtocol,
        credential: string,
        pack?: string,
    ): Promise<{ username: string; fingerprint: string | null } | undefined>;
    /** Stops only the named service. */
    close(protocol: LeaseDesktopProtocol): Promise<void>;
    /** Dials the tenant path using the current effective expiry. */
    dial(protocol: LeaseDesktopProtocol, expiresAtMs: number, signal: AbortSignal): Promise<Duplex>;
}

/** Resolves the original allocation and its generation before a native action. */
export interface LeaseRemoteRuntime
{
    /** Cleanup may need a retired connection revision to remove the original binding. */
    workload(allocationId: string, generation: number, cleanup: boolean): Promise<LeaseRemoteWorkload>;
    /** Checks the banner on this stream without acquiring a new endpoint. */
    verifyBanner(socket: Duplex, protocol: LeaseDesktopProtocol, signal: AbortSignal): Promise<void>;
}
