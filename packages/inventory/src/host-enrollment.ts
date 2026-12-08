import { createHash, createHmac, randomBytes } from "node:crypto";
import {
    HostInventorySnapshotSchema,
    type HostEnrollmentAttachment,
    type HostEnrollmentSsh,
    type HostEnrollmentStart,
    type HostEnrollmentStatus,
    type HostInventorySnapshot,
} from "@hitchlet/contracts/admin";

/** Address used by the Controller for both initial and final SSH access. */
export interface HostEnrollmentDestination
{
    /** Host address as seen from the Controller. */
    readonly host: string;
    /** Listening SSH port. */
    readonly port: number;
}

/** Recoverable failure reported to the administrator. */
export type HostEnrollmentFailure = "bootstrap_failed" | "ssh_unreachable";

/** Durable enrollment record. SSH keys and the invitation value live in the secret provider. */
export interface HostEnrollmentRecord
{
    /** Operation identifier assigned before the first request. */
    readonly id: string;
    /** Administrator responsible for this operation. */
    readonly operatorId: string;
    /** Administrator-provided display name when present. */
    readonly name: string | null;
    /** Lookup digest of the temporary invitation. */
    readonly tokenHash: string;
    /** Invitation deadline in UTC milliseconds. */
    readonly expiresAt: number;
    /** Installed identity claimed by the target. */
    readonly identity: string | null;
    /** SSH facts supplied by the initialized target. */
    readonly attachment: HostEnrollmentAttachment | null;
    /** Explicit Controller-side address for remote bootstrap. */
    readonly destination: HostEnrollmentDestination | null;
    /** Last recoverable failure. */
    readonly error: HostEnrollmentFailure | null;
    /** Published machine after SSH verification. */
    readonly machineId: string | null;
    /** Most recent successful SSH inventory. */
    readonly snapshot: HostInventorySnapshot | null;
    /** Current protected management credential after an explicitly installed replacement. */
    readonly managementSecretRef?: string;
}

/** Storage required by SSH host enrollment. */
export interface HostEnrollmentStore
{
    /**
     * Reads a host enrollment.
     * @param id - Enrollment identifier.
     * @returns Persisted record, when present.
     */
    find(id: string): Promise<HostEnrollmentRecord | undefined>;

    /**
     * Finds an invitation by its lookup digest.
     * @param hash - Digest of the invitation.
     * @returns Persisted record, when present.
     */
    findInvitation(hash: string): Promise<HostEnrollmentRecord | undefined>;

    /**
     * Persists an invitation once.
     * @param input - Initial record.
     */
    create(input: HostEnrollmentRecord): Promise<void>;

    /**
     * Replaces an expired invitation without changing the claimed host or SSH identity.
     * @param id - Enrollment identifier.
     * @param previousExpiry - Deadline read before attempting renewal.
     * @param expiresAt - New deadline.
     * @param hash - Replacement bearer digest.
     */
    renew(id: string, previousExpiry: number, expiresAt: number, hash: string): Promise<void>;

    /**
     * Binds an invitation to a host identity or accepts the original claim.
     * @param id - Enrollment identifier.
     * @param identity - Persistent target identity.
     * @param now - Time of the claim in UTC milliseconds.
     * @returns Whether the claim succeeded.
     */
    claim(id: string, identity: string, now: number): Promise<boolean>;

    /**
     * Stores an explicit Controller-side SSH address for the attempt.
     * @param id - Enrollment identifier.
     * @param host - Reachable host address.
     * @param port - Listening SSH port.
     */
    setDestination(id: string, host: string, port: number): Promise<void>;

    /**
     * Records the initial SSH facts without replacing an observed binding.
     * @param id - Enrollment identifier.
     * @param attachment - Prepared target SSH facts.
     * @returns Whether the attachment was accepted.
     */
    attach(id: string, attachment: HostEnrollmentAttachment): Promise<boolean>;

    /**
     * Records a recoverable failure.
     * @param id - Enrollment identifier.
     * @param error - Observed failure category.
     */
    failure(id: string, error: HostEnrollmentFailure): Promise<void>;

    /**
     * Commits the machine and its first verified snapshot together.
     * @param record - Enrollment whose SSH connection was verified.
     * @param snapshot - Observed hardware and operating system.
     */
    complete(record: HostEnrollmentRecord, snapshot: HostInventorySnapshot): Promise<void>;

    /**
     * Updates the last successful snapshot of an existing machine.
     * @param machineId - Published inventory identity.
     * @param snapshot - New observation.
     */
    refresh(machineId: string, snapshot: HostInventorySnapshot): Promise<void>;
}

/** Encrypted credential storage needed by this use case. */
export interface HostEnrollmentSecrets
{
    /**
     * Reads the enrollment secret.
     * @param ref - Secret version reference.
     * @returns Stored secret value.
     */
    get(ref: string): Promise<string>;

    /**
     * Obtains the existing secret or constructs it once.
     * @param ref - Secret version reference.
     * @param create - Factory for the initial value.
     * @returns Original stored value.
     */
    getOrCreate(ref: string, create: () => string): Promise<string>;
}

/** Controller-side enrollment identity. */
interface EnrollmentMaterial
{
    /** Temporary invitation bearer. */
    readonly token: string;
    /** Key supplied to the target's dedicated administrator account. */
    readonly publicKey: string;
    /** Private credential retained by the Controller. */
    readonly privateKey: string;
}

/**
 * Resolves the protected reference for a host enrollment.
 * @param id - Enrollment identity.
 * @returns Reference to the existing enrollment credential.
 */
export function hostEnrollmentSecretRef(id: string): string
{
    return "secret:" + hash("host-enrollment:" + id).slice(0, 32);
}

/**
 * Reads the dedicated host key material for an authenticated Provider connection.
 * @param serialized - Protected enrollment credential record.
 * @returns Controller private key for this enrollment.
 */
export function enrollmentManagementKey(serialized: string): string
{
    const value: unknown = JSON.parse(serialized);
    if (!value || typeof value !== "object" || !("privateKey" in value) ||
        typeof value.privateKey !== "string" || !value.privateKey)
    {
        throw new Error("Enrollment management credential is unavailable");
    }
    return value.privateKey;
}

/** SSH transport required by the enrollment use case. */
export interface HostEnrollmentConnection
{
    /**
     * Creates a dedicated SSH management identity.
     * @returns Its public and private keys.
     */
    generateKeyPair(): Omit<EnrollmentMaterial, "token">;

    /**
     * Runs the registered bootstrap on an existing administrator connection.
     * @param input - Temporary administrator credentials and pinned target.
     * @param url - Script base URL for this invitation.
     */
    bootstrap(input: HostEnrollmentSsh, url: string): Promise<void>;

    /**
     * Verifies SSH and reads the target hardware.
     * @param input - Expected SSH address and host identity.
     * @param privateKey - Dedicated Controller credential.
     * @returns Verified inventory facts.
     */
    collect(input: HostEnrollmentAttachment, privateKey: string): Promise<HostInventorySnapshot>;
}

/** Conflict or lifecycle failure of an enrollment request. */
export class HostEnrollmentError extends Error
{
    /**
     * Creates a typed request failure.
     * @param code - Stable failure code.
     */
    public constructor(public readonly code: "not_found" | "conflict" | "expired")
    {
        super(code);
    }
}

/** View with the platform-specific installation URLs. */
type EnrollmentInvitation = HostEnrollmentStatus & {
    /** Downloads bound to this operation. */
    scripts: {
        /** Linux and macOS shell script. */
        sh: string;
        /** Windows command file. */
        cmd: string;
    };
};

/** Establishes a dedicated SSH identity and publishes inventory after a verified connection. */
export class HostEnrollment
{
    /** Active remote bootstrap attempts in this process. */
    private readonly running: Set<string> = new Set<string>();

    /** Coalesced verification of the same device. */
    private readonly probes: Map<string, Promise<HostEnrollmentStatus>> = new Map<string, Promise<HostEnrollmentStatus>>();

    /**
     * Configures the enrollment use case.
     * @param store - Durable progress and machine inventory.
     * @param secrets - Encrypted key and invitation storage.
     * @param connection - SSH transport.
     * @param origin - Public HTTPS origin for the target bootstrap.
     * @param now - Controller clock.
     */
    public constructor(
        private readonly store: HostEnrollmentStore,
        private readonly secrets: HostEnrollmentSecrets,
        private readonly connection: HostEnrollmentConnection,
        private readonly origin: string,
        private readonly now: () => number = Date.now,
    )
    {
    }

    /**
     * Creates or reads the original invitation.
     * @param input - Stable operation identity and optional display name.
     * @param operatorId - Responsible administrator.
     * @returns Invitation and current status.
     */
    public async start(input: HostEnrollmentStart, operatorId: string): Promise<EnrollmentInvitation>
    {
        const material: EnrollmentMaterial = JSON.parse(
            await this.secrets.getOrCreate(this.ref(input.id), () => this.createMaterial()),
        ) as EnrollmentMaterial;
        await this.store.create({
            id: input.id, operatorId, name: input.name ?? null, tokenHash: hash(material.token),
            expiresAt: this.now() + 30 * 60 * 1000, identity: null, attachment: null,
            destination: null, machineId: null, snapshot: null, error: null,
        });
        let record: HostEnrollmentRecord = await this.requireRecord(input.id);
        if (record.operatorId !== operatorId || record.name !== (input.name ?? null))
        {
            throw new HostEnrollmentError("conflict");
        }
        if (!record.machineId && record.expiresAt <= this.now())
        {
            const expiresAt: number = this.now() + 30 * 60 * 1000;
            const token: string = renewedToken(material.token, expiresAt);
            await this.store.renew(record.id, record.expiresAt, expiresAt, hash(token));
            record = await this.requireRecord(input.id);
        }
        const base: string = this.invitationUrl(this.currentToken(record, material));
        return {
            ...this.view(record),
            scripts: { sh: base + "/RegisterMachine.sh", cmd: base + "/RegisterMachine.cmd" },
        };
    }

    /**
     * Reads progress without exposing authentication material.
     * @param id - Enrollment identifier.
     * @returns Current status.
     */
    public async status(id: string): Promise<HostEnrollmentStatus>
    {
        return this.view(await this.requireRecord(id));
    }

    /**
     * Checks whether an invitation can download its script.
     * @param token - Temporary invitation.
     * @returns Optional display name included in the script.
     */
    public async download(token: string): Promise<string | null>
    {
        const record: HostEnrollmentRecord = await this.invitation(token);
        this.requireOpen(record);
        return record.name;
    }

    /**
     * Binds the invitation to the target's persistent identity.
     * @param token - Temporary invitation.
     * @param identity - Installation identity generated by the target.
     * @returns Public key for the dedicated management account.
     */
    public async claim(token: string, identity: string): Promise<string>
    {
        const record: HostEnrollmentRecord = await this.invitation(token);
        this.requireOpen(record);
        if (!(await this.store.claim(record.id, identity, this.now())))
        {
            throw new HostEnrollmentError("conflict");
        }
        return (await this.material(record.id)).publicKey;
    }

    /**
     * Schedules bootstrap over the temporary administrator connection.
     * @param id - Enrollment identifier.
     * @param input - Credentials used by this attempt only.
     * @returns Current status after accepting the attempt.
     */
    public async run(id: string, input: HostEnrollmentSsh): Promise<HostEnrollmentStatus>
    {
        const record: HostEnrollmentRecord = await this.requireRecord(id);
        this.requireOpen(record);
        if (this.running.has(id) || record.machineId)
        {
            return this.view(record);
        }
        if (record.attachment)
        {
            return this.verify(id);
        }
        if (record.destination && (input.host !== record.destination.host || input.port !== record.destination.port))
        {
            throw new HostEnrollmentError("conflict");
        }
        this.running.add(id);
        try
        {
            await this.store.setDestination(id, input.host, input.port);
        }
        catch (error)
        {
            this.running.delete(id);
            throw error;
        }
        void this.runBootstrap(id, input).catch(() => undefined);
        return this.status(id);
    }

    /**
     * Reports the provisioned SSH service and starts verification.
     * @param token - Temporary invitation.
     * @param input - Installation identity and SSH facts.
     * @returns Updated status.
     */
    public async ready(token: string, input: HostEnrollmentAttachment): Promise<HostEnrollmentStatus>
    {
        const record: HostEnrollmentRecord = await this.invitation(token);
        this.requireOpen(record);
        if (record.identity !== input.identity)
        {
            throw new HostEnrollmentError("conflict");
        }
        const target: HostEnrollmentAttachment = { ...input, ...record.destination };
        if (!(await this.store.attach(record.id, target)))
        {
            throw new HostEnrollmentError("conflict");
        }
        return this.verify(record.id);
    }

    /**
     * Verifies the dedicated connection and refreshes inventory.
     * @param id - Enrollment identifier.
     * @returns Status after a real SSH observation.
     */
    public async verify(id: string): Promise<HostEnrollmentStatus>
    {
        const active: Promise<HostEnrollmentStatus> | undefined = this.probes.get(id);
        if (active)
        {
            return active;
        }
        const probe: Promise<HostEnrollmentStatus> = this.verifyOnce(id);
        this.probes.set(id, probe);
        try
        {
            return await probe;
        }
        finally
        {
            this.probes.delete(id);
        }
    }

    /**
     * Runs fixed bootstrap and closes the temporary connection.
     * @param id - Enrollment identifier.
     * @param input - Authorized initial SSH access.
     */
    private async runBootstrap(id: string, input: HostEnrollmentSsh): Promise<void>
    {
        try
        {
            const material: EnrollmentMaterial = await this.material(id);
            const record: HostEnrollmentRecord = await this.requireRecord(id);
            await this.connection.bootstrap(input, this.invitationUrl(this.currentToken(record, material)));
        }
        catch
        {
            await this.store.failure(id, "bootstrap_failed");
        }
        finally
        {
            this.running.delete(id);
        }
    }

    /**
     * Records a fresh observation and publishes inventory after first verification.
     * @param id - Enrollment identifier.
     * @returns Durable progress.
     */
    private async verifyOnce(id: string): Promise<HostEnrollmentStatus>
    {
        const record: HostEnrollmentRecord = await this.requireRecord(id);
        if (!record.attachment)
        {
            throw new HostEnrollmentError("conflict");
        }
        let snapshot: HostInventorySnapshot;
        try
        {
            snapshot = HostInventorySnapshotSchema.parse(await this.connection.collect(record.attachment, await this.managementCredential(record)));
        }
        catch
        {
            await this.store.failure(id, "ssh_unreachable");
            return this.status(id);
        }
        const inventory: HostInventorySnapshot = { ...snapshot, name: record.name ?? record.attachment.name };
        if (record.machineId)
        {
            await this.store.refresh(record.machineId, inventory);
        }
        else
        {
            await this.store.complete(record, inventory);
        }
        return this.status(id);
    }

    /**
     * Creates the first secret value for an enrollment.
     * @returns Serialized invitation and dedicated SSH identity.
     */
    private createMaterial(): string
    {
        return JSON.stringify({ ...this.connection.generateKeyPair(), token: randomBytes(32).toString("base64url") });
    }

    /**
     * Reads the protected material.
     * @param id - Enrollment identifier.
     * @returns Existing invitation and keys.
     */
    private async material(id: string): Promise<EnrollmentMaterial>
    {
        return JSON.parse(await this.secrets.get(this.ref(id))) as EnrollmentMaterial;
    }

    /**
     * Resolves the dedicated management key for an internal, scoped provider operation.
     * @param id - Enrollment whose already-published host is being managed.
     * @returns The host's private management identity for SSH transport.
     */
    public async managementKey(id: string): Promise<string>
    {
        const record: HostEnrollmentRecord = await this.requireRecord(id);
        if (!record.machineId || !record.attachment)
        {
            throw new HostEnrollmentError("conflict");
        }
        return this.managementCredential(record);
    }

    /**
     * Reads the authorized current credential without changing the invitation material.
     * @param record - Current enrollment record including its management binding.
     * @returns Private SSH credential used by the enrolled account.
     */
    private async managementCredential(record: HostEnrollmentRecord): Promise<string>
    {
        return enrollmentManagementKey(await this.secrets.get(record.managementSecretRef ?? this.ref(record.id)));
    }

    /**
     * Gives the deterministic secret reference for a recorded operation.
     * @param id - Enrollment identifier.
     * @returns Versioned secret reference.
     */
    private ref(id: string): string
    {
        return hostEnrollmentSecretRef(id);
    }

    /**
     * Reconstructs the current invitation so administrative retries can read back the same command.
     * @param record - Current invitation record.
     * @param material - Protected installation credentials.
     * @returns Current bearer value.
     */
    private currentToken(record: HostEnrollmentRecord, material: EnrollmentMaterial): string
    {
        return record.tokenHash === hash(material.token) ? material.token : renewedToken(material.token, record.expiresAt);
    }

    /**
     * Maps an invitation to its script download URL.
     * @param token - Temporary invitation.
     * @returns Platform-independent script base URL.
     */
    private invitationUrl(token: string): string
    {
        return this.origin + "/join/" + token;
    }

    /**
     * Looks up an enrollment that must already exist.
     * @param id - Enrollment identifier.
     * @returns Persisted enrollment.
     */
    private async requireRecord(id: string): Promise<HostEnrollmentRecord>
    {
        const record: HostEnrollmentRecord | undefined = await this.store.find(id);
        if (!record)
        {
            throw new HostEnrollmentError("not_found");
        }
        return record;
    }

    /**
     * Looks up a valid invitation shape by digest.
     * @param token - Temporary invitation.
     * @returns Matching enrollment.
     */
    private async invitation(token: string): Promise<HostEnrollmentRecord>
    {
        if (!/^[A-Za-z0-9_-]{43}$/.test(token))
        {
            throw new HostEnrollmentError("not_found");
        }
        const record: HostEnrollmentRecord | undefined = await this.store.findInvitation(hash(token));
        if (!record)
        {
            throw new HostEnrollmentError("not_found");
        }
        return record;
    }

    /**
     * Tests the enrollment deadline before invoking the bootstrap.
     * @param record - Current enrollment.
     */
    private requireOpen(record: HostEnrollmentRecord): void
    {
        if (record.expiresAt <= this.now())
        {
            throw new HostEnrollmentError("expired");
        }
    }

    /**
     * Projects the current progress for administrators.
     * @param record - Current enrollment.
     * @returns Public enrollment status.
     */
    private view(record: HostEnrollmentRecord): HostEnrollmentStatus
    {
        return {
            id: record.id,
            stage: record.machineId ? "managed" : record.attachment ? "verifying" : record.identity || record.destination ? "initializing" : "waiting",
            expiresAt: new Date(record.expiresAt).toISOString(),
            bootstrapRunning: this.running.has(record.id),
            error: !record.machineId && record.expiresAt <= this.now() ? "expired" : record.error,
            machineId: record.machineId,
            snapshot: record.snapshot,
        };
    }
}

/**
 * Produces a lookup digest.
 * @param value - Input whose plain value should not be sent to storage.
 * @returns Hexadecimal SHA-256 digest.
 */
function hash(value: string): string
{
    return createHash("sha256").update(value).digest("hex");
}

/**
 * Derives a new bearer from the original secret and the new deadline.
 * @param seed - First protected bearer, retained only in encrypted storage.
 * @param expiresAt - Deadline of the proposed replacement invitation.
 * @returns Replacement bearer.
 */
function renewedToken(seed: string, expiresAt: number): string
{
    return createHmac("sha256", seed).update(String(expiresAt)).digest("base64url");
}
