import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { DeviceConnectionInput, DeviceConnectionView, DeviceDialAddress } from "@hitchlet/contracts/admin";

/** Private connection material used only by the target store and transport. */
export interface DeviceDialTarget
{
    /** Installed Device ID. */
    readonly identity: string;
    /** Origin reachable from this Controller. */
    readonly origin: string;
    /** Credential from the installed device. */
    readonly credential: string;
    /** The device certificate verified over SSH, private to this destination. */
    readonly certificate?: string | undefined;
    /** SSH host identity learned during deployment; kept private to this installation. */
    readonly ssh?: { readonly host: string; readonly port: number; readonly fingerprint: string } | undefined;
}

type DialSettings = DeviceConnectionInput & Pick<DeviceDialTarget, "certificate" | "ssh">;
/** The Controller has a single durable set of explicitly configured destinations. */
export interface DeviceTargetStore
{
    /**
     * Read configured destinations before serving requests.
     * @returns Current targets with their private connection material.
     */
    load(): Promise<readonly DeviceDialTarget[]>;

    /**
     * Atomically replace the configuration.
     * @param targets - New target set for the installation.
     */
    save(targets: readonly DeviceDialTarget[]): Promise<void>;
}

/**
 * Start following one reachable endpoint until the returned cancellation is called.
 * @param target - Device ID, origin and private connection material.
 * @returns Cancellation of the live socket or pending dial.
 */
type FollowDevice = (target: DeviceDialTarget) => () => void;

/** Owns the selected Controller targets independently of enrollment and the resource tree. */
export class DeviceConnections
{
    /** Last committed configuration, keyed by stable Device ID. */
    private targets: Map<string, DeviceDialTarget> = new Map<string, DeviceDialTarget>();
    /** One transport lifetime per configured target. */
    private readonly running: Map<string, () => void> = new Map<string, () => void>();
    /** Serialize full-set writes, including simultaneous changes to different devices. */
    private pending: Promise<void> = Promise.resolve();
    /** Prevent a committing request from reopening a connection during shutdown. */
    private closed: boolean = false;

    /**
     * Connect the durable configuration and the actual dialer.
     * @param store - Owner of the private endpoint configuration.
     * @param follow - Start the transport for a configured target.
     */
    public constructor(private readonly store: DeviceTargetStore, private readonly follow: FollowDevice)
    {
    }

    /**
     * Restore one connection lifetime per stored Device ID.
     */
    public async start(): Promise<void>
    {
        const targets: readonly DeviceDialTarget[] = await this.store.load();
        for (const target of targets)
        {
            if (this.targets.has(target.identity))
            {
                throw new Error("Duplicate identity in device targets file");
            }
            this.targets.set(target.identity, target);
        }
        if (!this.closed)
        {
            for (const target of this.targets.values())
            {
                this.running.set(target.identity, this.follow(target));
            }
        }
    }

    /**
     * Stop every dial and wait for outstanding configuration writes.
     */
    public async close(): Promise<void>
    {
        this.closed = true;
        for (const stop of this.running.values())
        {
            stop();
        }
        this.running.clear();
        await this.pending;
    }

    /**
     * Read configured addresses without disclosing credentials or claiming reachability.
     * @returns Saved Controller destinations.
     */
    public list(): DeviceDialAddress[]
    {
        return Array.from(this.targets.values(), addressOf);
    }

    public isManaged(identity: string): boolean
    {
        return this.targets.get(identity)?.certificate !== undefined;
    }

    /** Reuse the deployment binding before releasing SSH login material. */
    public sshFingerprint(host: string, port: number): string | undefined
    {
        for (const { ssh } of this.targets.values())
        {
            if (ssh?.host === host && ssh.port === port) return ssh.fingerprint;
        }
        return undefined;
    }

    /**
     * Allow a first-time inbound binding only with the credential of an explicitly paired destination.
     * @param identity - Device ID in the hello.
     * @param credential - Bearer presented by the device.
     * @param selfEnrollment - Whether this installation offers the ordinary first-time node enrollment path.
     * @returns Whether this hello can create a new credential binding.
     */
    public allowsFirstEnrollment(identity: string, credential: string, selfEnrollment: boolean): boolean
    {
        const target: DeviceDialTarget | undefined = this.targets.get(identity);
        return target === undefined ? selfEnrollment : target.credential === credential;
    }

    /**
     * Stop the observed dial immediately and withdraw its address. Use real syncs to retry failed writes.
     * @param identity - Device ID authenticated by the enrollment ledger.
     * @param reportFailure - Report the first failed withdrawal for this socket.
     * @returns A retry on the next authenticated sync if the address is still current.
     */
    public observedInbound(identity: string, reportFailure: () => void): (() => void) | undefined
    {
        const observed: DeviceDialTarget | undefined = this.targets.get(identity);
        if (this.closed || observed === undefined)
        {
            return undefined;
        }
        this.running.get(identity)?.();
        this.running.delete(identity);
        let submitted: boolean = false;
        let reported: boolean = false;
        const failed: () => void = () =>
        {
            submitted = false;
            if (!reported)
            {
                reported = true;
                reportFailure();
            }
        };
        const reconcile: () => void = () =>
        {
            if (!submitted && !this.closed && this.targets.get(identity) === observed)
            {
                submitted = true;
                void this.queue(() => this.withdrawObserved(observed)).catch(failed);
            }
        };
        reconcile();
        return reconcile;
    }

    /**
     * Apply a node declaration or change its reachable address. Replays keep the current socket.
     * @param identity - Installed Device ID.
     * @param input - Selected connection direction and location.
     * @returns Committed public settings for this device.
     */
    public async apply(identity: string, input: DialSettings): Promise<DeviceConnectionView>
    {
        return this.queue(() => this.commit(identity, input));
    }

    /** Remove only the dial that delivered a terminal retirement, never a newer pairing. */
    public async retired(target: DeviceDialTarget): Promise<void>
    {
        await this.queue(() => this.withdrawObserved(target));
    }

    /**
     * Order updates without poisoning later requests after a write failure.
     * @param action - One mutation of the configuration.
     * @returns Its committed result.
     */
    private queue<T>(action: () => Promise<T>): Promise<T>
    {
        if (this.closed)
        {
            return Promise.reject(new ApplicationError("storage_unavailable"));
        }
        const result: Promise<T> = this.pending.then(action);
        this.pending = result.then(() => undefined, () => undefined);
        return result;
    }

    /**
     * Preserve a target that was updated after this inbound hello was accepted.
     * @param observed - Target observed by the transport.
     */
    private async withdrawObserved(observed: DeviceDialTarget): Promise<void>
    {
        if (this.targets.get(observed.identity) === observed)
        {
            await this.commit(observed.identity, { direction: "device" });
        }
    }

    /**
     * Commit before changing the corresponding transport lifetime.
     * @param identity - Device ID selected for the update.
     * @param input - Validated connection settings.
     * @returns Readback with no credential.
     */
    private async commit(identity: string, input: DialSettings): Promise<DeviceConnectionView>
    {
        const current: DeviceDialTarget | undefined = this.targets.get(identity);
        let target: DeviceDialTarget | undefined;
        let view: DeviceConnectionView;
        if (input.direction === "controller")
        {
            const credential: string | undefined = input.credential ?? current?.credential;
            if (!credential)
            {
                throw new ApplicationError("invalid_request");
            }
            const origin: URL = new URL(input.origin);
            const certificate: string | undefined = input.certificate ?? current?.certificate;
            if (certificate && (origin.protocol !== "https:" ||
                (current && current.credential !== credential) ||
                (!input.certificate && current && new URL(current.origin).hostname !== origin.hostname)))
            {
                throw new ApplicationError("invalid_request");
            }
            const ssh = input.ssh ?? current?.ssh;
            const known = ssh && this.sshFingerprint(ssh.host, ssh.port);
            if (known && known !== ssh?.fingerprint)
            {
                throw new ApplicationError("invalid_request");
            }
            target = { identity, origin: origin.origin, credential, ...(certificate ? { certificate } : {}), ...(ssh ? { ssh } : {}) };
            view = addressOf(target);
            if (current?.origin === target.origin && current.credential === credential && current.certificate === certificate &&
                current.ssh?.host === ssh?.host && current.ssh?.port === ssh?.port && current.ssh?.fingerprint === ssh?.fingerprint)
            {
                if (!this.closed && !this.running.has(identity))
                {
                    // A renewed declaration supersedes the previous inbound socket's pending withdrawal.
                    this.targets.set(identity, target);
                    this.running.set(identity, this.follow(target));
                }
                return view;
            }
        }
        else
        {
            view = { direction: "device", identity };
            if (!current)
            {
                return view;
            }
        }
        const next: Map<string, DeviceDialTarget> = new Map<string, DeviceDialTarget>(this.targets);
        if (target)
        {
            next.set(identity, target);
        }
        else
        {
            next.delete(identity);
        }
        try
        {
            await this.store.save(Array.from(next.values()));
        }
        catch
        {
            throw new ApplicationError("storage_unavailable");
        }
        this.targets = next;
        this.running.get(identity)?.();
        this.running.delete(identity);
        if (target && !this.closed)
        {
            this.running.set(identity, this.follow(target));
        }
        return view;
    }
}

/**
 * Present only the endpoint of a configured destination.
 * @param target - Private target.
 * @returns Public address and stable identity.
 */
function addressOf(target: DeviceDialTarget): DeviceDialAddress
{
    return { direction: "controller", identity: target.identity, origin: target.origin };
}
