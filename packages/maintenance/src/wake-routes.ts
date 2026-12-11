import type { PowerSettings, WolInterface, WolOption, WolRoute } from "@hitchlet/contracts/admin";

/**
 * Derives the subnet broadcast using the reported prefix, including non-/24 networks.
 * @param nic - Address and prefix observed together.
 * @returns Dotted decimal destination.
 */
export function broadcast(nic: Pick<WolInterface, "address" | "prefix">): string
{
    const address: number = nic.address.split(".").reduce((n: number, segment: string) => n * 256 + Number(segment), 0);
    const last: number = address | (0xffffffff >>> nic.prefix);
    return [24, 16, 8, 0].map((shift: number) => (last >>> shift) & 255).join(".");
}

/**
 * Prefer explicit S5 evidence, then Ethernet, the active control path and magic packet support.
 * Unknown driver state is not a veto. A known disabled driver is never selected automatically.
 * @param nic - Device facts only, independent of address enumeration order.
 * @returns Negative for explicitly disabled adapters.
 */
function priority(nic: WolInterface): number
{
    if (nic.shutdown === false || (nic.shutdown === undefined && nic.magic === false))
    {
        return -1;
    }
    return (nic.shutdown ? 8 : 0) + (nic.wireless ? 0 : 4) + (nic.controlPath ? 2 : 0) + (nic.magic ? 1 : 0);
}

/** Configured intent and the concrete destination remain distinct. */
interface WakePlan
{
    /** Choices for the inspector in preference order. */
    readonly options: WolOption[];
    /** One dispatch may need to reach multiple broadcast domains. */
    readonly routes: WolRoute[];
}

/**
 * Makes the same choice for the inspector, energy policy, scheduler and packet sender.
 * @param setting - Off, automatic, or an explicit route supplied by the administrator.
 * @param interfaces - Most recent authenticated hello, retained while powered off.
 * @returns Ranked choices and one destination per distinct MAC and broadcast address.
 */
export function planWakeRoutes(setting: PowerSettings["wol"], interfaces: readonly WolInterface[]): WakePlan
{
    const ordered: WolInterface[] = [...interfaces].sort((a: WolInterface, b: WolInterface) =>
        priority(b) - priority(a) || a.macAddress.localeCompare(b.macAddress) ||
        a.address.localeCompare(b.address) || a.prefix - b.prefix || a.name.localeCompare(b.name));
    // An outbound control socket does not prove reverse UDP reachability.
    // A successful local send gives us no receipt on which to base a retry.
    const seen: Set<string> = new Set<string>();
    const routes: WolRoute[] = [];
    const options: WolOption[] = [];
    for (const nic of ordered)
    {
        const broadcastAddress: string = broadcast(nic);
        const key: string = nic.macAddress + "/" + broadcastAddress;
        const automatic: boolean = priority(nic) >= 0 && !seen.has(key);
        options.push({ ...nic, broadcastAddress, automatic });
        if (automatic)
        {
            seen.add(key);
            if (setting && "mode" in setting)
            {
                routes.push({ macAddress: nic.macAddress, broadcastAddress });
            }
        }
    }
    if (setting && !("mode" in setting) && !setting.disabled)
    {
        routes.push(setting);
    }
    return { options, routes };
}

/** A connected device can send independently of its own receiving capabilities. */
export interface WakePeer
{
    /** Stable resource identity used for deterministic choices. */
    readonly machineId: string;
    /** Current management channel identity. */
    readonly enrollmentId: string;
    /** Only used to present the expected sender. */
    readonly name: string;
    /** Prefer machines that are not subject to automatic power-off. */
    readonly energySaving: boolean;
    /** Current local network addresses, without filtering on receive settings. */
    readonly interfaces: readonly WolInterface[];
}

/** A matching interface on a single sender. */
interface WakeRelay
{
    /** The connected service. */
    readonly peer: WakePeer;
    /** Bind to this IPv4 subnet on the sender. */
    readonly nic: WolInterface;
}

/**
 * Match both prefix and broadcast. Equal broadcast addresses alone can represent overlapping networks.
 * @param route - Target endpoint, possibly pinned to a Controller interface.
 * @param options - Target interfaces from its last authenticated connection.
 * @param peers - Live services for other machines at the same site.
 * @returns One candidate per sender in a stable order. No match retains local dispatch.
 */
export function wakeRelays(route: WolRoute, options: readonly WolOption[], peers: readonly WakePeer[]): WakeRelay[]
{
    const target: WolOption | undefined = options.find((item: WolOption) =>
        item.macAddress === route.macAddress && item.broadcastAddress === route.broadcastAddress);
    if (route.interfaceAddress || !target)
    {
        return [];
    }
    const choices: WakeRelay[] = [];
    for (const peer of peers)
    {
        const matches: WolInterface[] = peer.interfaces.filter((nic: WolInterface) =>
            nic.prefix === target.prefix && broadcast(nic) === route.broadcastAddress);
        const nic: WolInterface | undefined = matches.sort((a: WolInterface, b: WolInterface) =>
            Number(!!a.wireless) - Number(!!b.wireless) || a.address.localeCompare(b.address))[0];
        if (nic)
        {
            choices.push({ peer, nic });
        }
    }
    return choices.sort((a: WakeRelay, b: WakeRelay) =>
        Number(a.peer.energySaving) - Number(b.peer.energySaving) ||
        Number(!!a.nic.wireless) - Number(!!b.nic.wireless) ||
        a.peer.machineId.localeCompare(b.peer.machineId));
}
