import {
    resourceNodeStatus,
    type IResourceNode,
    type ResourceNodeStatus,
} from "@hitchlet/contracts";
import type { EngineDeploymentReceipt } from "@hitchlet/contracts/admin";

// The device sends a sync every ten seconds and retries the connection after three missed intervals.
export const deviceSyncTimeoutMs: number = 30_000;

/** Receipt time for the latest authenticated sync from a registered Go device. */
interface DeviceSyncEvidence
{
    /** Current time on the controller. */
    readonly nowMs: number;
    /** Time on the controller when the sync was accepted. */
    readonly lastSeenAtMs: number | null;
}

/**
 * Rejects delayed messages from a boot whose supply was cut. If boot identity
 * is unavailable, require a new connection before accepting periodic reports.
 * @param cutAt - Last confirmed interruption, in controller time.
 * @param cutBoot - Boot running before the interruption.
 * @param lastSeen - Most recent report, including historical inventory.
 * @param now - Receipt time of this report.
 * @param boot - Boot reported by the device.
 * @param hello - Whether this report opens a fresh connection.
 * @returns Whether the report may replace live evidence.
 */
export function acceptsDeviceReport(
    cutAt: number | null,
    cutBoot: string | null,
    lastSeen: number | null,
    now: number,
    boot: string | null,
    hello: boolean,
): boolean
{
    if (lastSeen !== null && now < lastSeen)
    {
        return false;
    }
    if (cutAt === null)
    {
        return true;
    }
    if (now <= cutAt || (cutBoot !== null && boot === cutBoot))
    {
        return false;
    }
    return (cutBoot !== null && boot !== null) || hello || (lastSeen !== null && lastSeen > cutAt);
}

/** Committed power and authenticated presence evidence for the same host. */
export interface HostNodeFacts
{
    /** Phase already recorded by the power lifecycle. */
    readonly powerLifecycle: string;
    /** Last recorded power observation. */
    readonly observedPower: string;
    /** A fresh observation from the verified Hyper-V runtime on this Windows host. */
    readonly localHyperVOnline?: boolean;
    /** The current controller clock and most recent sync accepted for the registered Go device. */
    readonly deviceSync?: DeviceSyncEvidence;
}

/** Host power status owns no admission or workload policy. */
export class HostResourceNode implements IResourceNode
{
    /**
     * Receives the evidence for a single registered host.
     * @param facts - The committed power facts and observation freshness.
     */
    public constructor(private readonly facts: HostNodeFacts)
    {}

    /**
     * Interprets the host's power phase and observed power.
     * @returns The host's current authoritative resource status.
     */
    public status(): ResourceNodeStatus
    {
        const { powerLifecycle, observedPower, deviceSync }: HostNodeFacts = this.facts;
        if (powerLifecycle === "waking")
        {
            return resourceNodeStatus("host", "starting");
        }
        if (powerLifecycle === "draining")
        {
            return resourceNodeStatus("host", "draining");
        }
        if (powerLifecycle === "shutdown_requested")
        {
            return resourceNodeStatus("host", "shutting_down");
        }
        if (powerLifecycle === "off_expected")
        {
            return resourceNodeStatus("host", "shutdown_unconfirmed");
        }
        if (powerLifecycle === "off_confirmed" && observedPower === "off")
        {
            return resourceNodeStatus("host", "powered_off");
        }
        if (deviceSync)
        {
            if (currentDeviceSync(deviceSync))
            {
                return resourceNodeStatus("host", "running");
            }
            return resourceNodeStatus("host", "device_unreachable");
        }
        if (observedPower === "off")
        {
            return resourceNodeStatus("host", "powered_off");
        }
        if (this.facts.localHyperVOnline)
        {
            return resourceNodeStatus("host", "running");
        }
        return resourceNodeStatus("host", "awaiting_confirmation");
    }
}

/** Running evidence scoped to one proven engine and its owning OS. */
export interface EngineNodeFacts
{
    /** Whether the connection is bound to the registered engine identity. */
    readonly connectionVerified: boolean;
    /** Observation normalized for freshness by Inventory. */
    readonly health: "healthy" | "degraded" | "unknown" | "lost";
    /** Authenticated device observation for the exact native engine. */
    readonly nativeRunning?: boolean;
    /** Current status of the OS on which this engine runs. */
    readonly owner: ResourceNodeStatus | undefined;
}

/** Interprets observations common to native virtual machine and Docker engines. */
abstract class EngineResourceNode implements IResourceNode
{
    /**
     * Captures the facts shared by both engine domains.
     * @param kind - The type of native engine.
     * @param facts - The binding, health, and OS evidence for this engine.
     */
    protected constructor(
        private readonly kind: "vm_engine" | "docker_engine",
        private readonly facts: EngineNodeFacts,
    )
    {}

    /**
     * Applies owning OS and binding facts to one engine.
     * @returns Authoritative status for the selected engine.
     */
    public status(): ResourceNodeStatus
    {
        const owner: ResourceNodeStatus["phase"] | undefined = this.facts.owner?.phase;
        if (owner === "released")
        {
            return resourceNodeStatus(this.kind, "owner_released");
        }
        if (owner === "stopped" || owner === "powered_off" || owner === "sleeping")
        {
            return resourceNodeStatus(this.kind, "owner_stopped");
        }
        if (owner === "draining")
        {
            return resourceNodeStatus(this.kind, "owner_draining");
        }
        if (owner === "return_pending" || owner === "reclaiming" || owner === "cleanup_blocked")
        {
            return resourceNodeStatus(this.kind, "owner_reclaiming");
        }
        const deployment: ResourceNodeStatus | undefined = this.deploymentStatus();
        if (deployment)
        {
            return deployment;
        }
        if (this.facts.connectionVerified && this.facts.nativeRunning)
        {
            return resourceNodeStatus(this.kind, "running");
        }
        if (this.facts.health === "lost" || this.facts.health === "degraded")
        {
            // Existing probes use degraded for transport as well as configuration failures.
            return resourceNodeStatus(this.kind, "awaiting_confirmation");
        }
        if (!this.facts.connectionVerified)
        {
            return resourceNodeStatus(this.kind, "verifying_connection");
        }
        if (this.facts.health === "healthy")
        {
            return resourceNodeStatus(this.kind, "running");
        }
        return resourceNodeStatus(this.kind, "awaiting_confirmation");
    }

    /**
     * Interprets any deployment evidence delegated to the engine subtype.
     * @returns A definite deployment phase, when applicable.
     */
    protected abstract deploymentStatus(): ResourceNodeStatus | undefined;
}

/** VM engines currently use discovery and observation for their native lifecycle. */
export class VirtualMachineEngineResourceNode extends EngineResourceNode
{
    /**
     * Captures the VM engine binding and observations.
     * @param facts - Inventory evidence for the VM engine.
     */
    public constructor(facts: EngineNodeFacts)
    {
        super("vm_engine", facts);
    }

    /**
     * Leaves status to existing discovery and native observation.
     * @returns Undefined because VM engines lack a deployment receipt.
     */
    protected deploymentStatus(): undefined
    {
        return undefined;
    }
}

/** Docker Engine additionally interprets its durable install receipt. */
export class DockerEngineResourceNode extends EngineResourceNode
{
    /**
     * Captures the Docker binding and the receipt for this engine.
     * @param facts - Inventory evidence for the Docker Engine.
     * @param deployment - Current durable deployment phase, when it applies.
     */
    public constructor(
        facts: EngineNodeFacts,
        private readonly deployment?: EngineDeploymentReceipt["phase"],
    )
    {
        super("docker_engine", facts);
    }

    /**
     * Uses the recorded deployment before interpreting observations.
     * @returns The install, verification or failure phase when recorded.
     */
    protected deploymentStatus(): ResourceNodeStatus | undefined
    {
        switch (this.deployment)
        {
            case "running":
                return resourceNodeStatus("docker_engine", "deploying");
            case "awaiting_connection":
                return resourceNodeStatus("docker_engine", "verifying_connection");
            case "failed":
                return resourceNodeStatus("docker_engine", "failed");
            default:
                return undefined;
        }
    }
}

/**
 * Checks the validity of a device report on the controller clock.
 * @param evidence - Last authenticated report.
 * @returns Whether the device report can be used now.
 */
export function currentDeviceSync(evidence: DeviceSyncEvidence): boolean
{
    const { lastSeenAtMs, nowMs }: DeviceSyncEvidence = evidence;
    return lastSeenAtMs !== null && lastSeenAtMs <= nowMs && nowMs - lastSeenAtMs < deviceSyncTimeoutMs;
}

/**
 * Interprets power at the delivery boundary. Static inventory has its own live engine probe.
 * @param lifecycle - Current machine phase.
 * @param observation - Physical power observation.
 * @param seen - Device receipt time, or null for independent inventory.
 * @param now - Current controller time.
 * @returns Whether power alone permits delivery.
 */
export function hostPowerPermitsDelivery(lifecycle: string, observation: string, seen: number | null, now: number): boolean
{
    const host: HostResourceNode = new HostResourceNode({
        powerLifecycle: lifecycle,
        observedPower: observation,
        ...(seen === null ? {} : { deviceSync: { lastSeenAtMs: seen, nowMs: now } }),
    });
    const phase: ResourceNodeStatus["phase"] = host.status().phase;
    // Independent runtimes prove delivery through the target engine. A persisted
    // power intent can permit delivery without proving that the OS is online.
    return phase === "running" || (seen === null && phase === "awaiting_confirmation" && observation === "on");
}

/**
 * Projects login evidence independently of admission, usage mode and Profile.
 * @param seen - Last authenticated service report.
 * @param presence - OS login observation.
 * @param now - Current controller time.
 * @returns Current login evidence or unknown after loss of contact.
 */
export function devicePresence(seen: number | null, presence: string, now: number): "present" | "absent" | "unknown"
{
    if (!currentDeviceSync({ lastSeenAtMs: seen, nowMs: now }) || (presence !== "present" && presence !== "absent"))
    {
        return "unknown";
    }
    return presence;
}

/**
 * Checks every OS affected by an interruption, including the selected OS.
 * @param affected - Only the target and affected descendants.
 * @returns The blocking condition, if any.
 */
export function loginProtection(affected: readonly {
    /** Configured usage mode. */
    mode: string;
    /** Most recent login verdict. */
    presence: string;
}[]): "occupied" | "unknown" | null
{
    let unknown: boolean = false;
    for (const host of affected)
    {
        if (host.mode === "shared")
        {
            if (host.presence === "present")
            {
                return "occupied";
            }
            unknown ||= host.presence !== "absent";
        }
    }
    return unknown ? "unknown" : null;
}
