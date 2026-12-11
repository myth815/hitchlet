import type { PlugDiscovery, PlugProvider, PlugScanSettingsView, SmartPlug } from "@hitchlet/contracts/admin";

/** Host facts for a dedicated external supply. */
export interface PlugHost
{
    /** Current private network. */
    readonly siteId: string;
    /** Private machine without a parent engine and not being retired. */
    readonly eligible: boolean;
    /** An issued power operation still owns the supply. */
    readonly pending: boolean;
    /** Currently selected peripheral. */
    readonly current: string | null;
}

/**
 * Single rule for both the selection list and a submitted change.
 * @param host - Current membership and outstanding power responsibility.
 * @param plug - Proposed outlet, or null to disconnect.
 * @returns Whether the selection is allowed.
 */
export function canSelectPlug(host: PlugHost, plug: Pick<SmartPlug, "peripheralId" | "siteId" | "machineId"> | null): boolean
{
    if (plug && plug.peripheralId === host.current)
    {
        return true;
    }
    return host.eligible && !host.pending && (!plug || (host.siteId === plug.siteId && plug.machineId === null));
}

/** An authenticated response belongs to a different device or an unsupported model. */
export class PlugMismatch extends Error
{
}

/** A specific model and the supplementary identifier reported by its protocol. */
export interface PlugIdentity<Model extends string | null = string | null>
{
    /** Verified model, or null before the first successful read. */
    readonly model: Model;
    /** Additional stable identifier when the native protocol provides one. */
    readonly fingerprint: string | null;
}

/** One route to an outlet. Only a verified route may be used for a power operation. */
export interface PlugPort
{
    /**
     * Identifies this endpoint before reading or writing the switch.
     * @returns Confirmed model and hardware identity.
     */
    identify(): Promise<PlugIdentity<string>>;
    /**
     * Reads the physical switch.
     * @returns True for a powered outlet.
     */
    state(): Promise<boolean>;
    /**
     * Sends a target state once. The caller owns readback and recovery.
     * @param on - Desired power state.
     */
    set(on: boolean): Promise<void>;
    /**
     * Reads an instantaneous sample when the model provides a meter.
     * @returns Watts, including an actual zero.
     */
    watts?(): Promise<number>;
}

/** Candidates have no authority over provider identity or registration. */
export interface PlugScanResult
{
    /** Number of discovery paths that completed. */
    paths: number;
    /** Native identities deduplicated across interfaces. */
    candidates: Omit<PlugDiscovery["candidates"][number], "provider">[];
}

/** Inputs for a single connection attempt. */
export interface PlugTarget extends Pick<SmartPlug, "deviceId" | "siteId">
{
    /** Candidate address, subject to identity verification. */
    readonly address: string;
    /** Private credential for this adapter, if required. */
    readonly token: string | undefined;
    /** Host whose power and descendants must be independent of this route. */
    readonly exclude: string | null;
}

/** Provider boundary for discovery, enrollment input and independent control routes. */
export interface PlugAdapter
{
    /** Stable identity namespace and registration hints. */
    readonly provider: PlugProvider;
    /**
     * Checks the provider's input before persistence.
     * @param deviceId - Native identifier.
     * @param token - Credential supplied on registration or replacement.
     */
    validate(deviceId: string, token?: string): void;
    /**
     * Lists additional networks available for relayed discovery.
     * @param siteId - Selected private site.
     * @returns Subnets served by online relays for this protocol.
     */
    relaySubnets?(siteId: string): Promise<string[]>;
    /**
     * Discovers native identities without issuing a control command.
     * @param settings - Current site and resolved discovery ranges shared by all adapters.
     * @param address - Optional single endpoint in place of subnet discovery.
     * @param automatic - Whether recovery may reuse a recent scan.
     * @returns Responding candidates and the number of completed paths.
     */
    scan?(settings: PlugScanSettingsView, address?: string, automatic?: boolean): Promise<PlugScanResult>;
    /**
     * Opens candidate routes without using an excluded machine as a relay.
     * @param target - Device identity, site, candidate endpoint and routing constraint.
     * @returns Connections in preferred order.
     */
    clients(target: PlugTarget): Promise<PlugPort[]>;
}

/**
 * Matches native identity regardless of IP, display name or site.
 * @param a - Registered or discovered outlet.
 * @param b - Candidate to compare.
 * @returns True for the same device in the same provider namespace.
 */
export function samePlug(a: Pick<SmartPlug, "provider" | "deviceId">, b: Pick<SmartPlug, "provider" | "deviceId">): boolean
{
    return a.provider === b.provider && a.deviceId === b.deviceId;
}

/**
 * Prevents a changed endpoint from displacing confirmed hardware facts.
 * @param saved - Last verified identity, if known.
 * @param actual - Identity at the candidate address.
 */
export function checkPlugIdentity(saved: PlugIdentity, actual: PlugIdentity<string>): void
{
    if ((saved.model && saved.model !== actual.model) || (saved.fingerprint && saved.fingerprint !== actual.fingerprint))
    {
        throw new PlugMismatch();
    }
}
