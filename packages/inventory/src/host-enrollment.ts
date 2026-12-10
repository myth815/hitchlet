import { createHash } from "node:crypto";
import {
    HostInventorySnapshotSchema,
    type HostEnrollmentAttachment,
    type HostEnrollmentResult,
    type HostSshInventoryRefresh,
    type HostInventorySnapshot,
} from "@hitchlet/contracts/admin";

/** Durable enrollment record. The dedicated SSH keys live in the secret provider. */
export interface HostEnrollmentRecord
{
    /** Controller-side record key for SSH setup and retries. */
    readonly id: string;
    /** SSH facts supplied by the initialized target. */
    readonly attachment: HostEnrollmentAttachment | null;
    /** This identity belongs to the installed device service. */
    readonly deviceService?: boolean;
    /** Published machine after verification. */
    readonly machineId: string | null;
    /** Most recent successful SSH inventory. */
    readonly snapshot: HostInventorySnapshot | null;
    /** A recorded retirement prevents new registration attempts for the old binding. */
    readonly retirement?: "draining" | "retired";
    /** Current protected management credential after an explicitly installed replacement. */
    readonly managementSecretRef?: string;
}

/** Storage required by SSH host enrollment. */
export interface HostEnrollmentStore
{
    /**
     * Reads a host enrollment.
     * @param id - Enrollment, machine, or installed identity.
     * @param kind - Identity used to locate the record.
     * @returns Persisted record, when present.
     */
    find(id: string, kind?: "enrollment" | "machine" | "device"): Promise<HostEnrollmentRecord | undefined>;

    /**
     * Starts enrollment or accepts a retry from the same installed identity.
     * @param identity - Persistent target identity.
     * @returns Controller-side record key, including for existing devices.
     */
    claim(identity: string): Promise<string>;

    /**
     * Commits the machine and its first verified snapshot together.
     * @param record - Enrollment whose SSH connection was verified.
     * @param attachment - SSH binding verified by the collection.
     * @param snapshot - Observed hardware and operating system.
     * @param displayName - User label, falling back to the observed hostname.
     */
    complete(record: HostEnrollmentRecord, attachment: HostEnrollmentAttachment, snapshot: HostInventorySnapshot, displayName: string): Promise<void>;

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
    generateKeyPair(): EnrollmentMaterial;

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
    public constructor(public readonly code: "not_found" | "conflict")
    {
        super(code);
    }
}

/** A shared, in-flight SSH request for the same verified binding. */
interface EnrollmentProbe
{
    /** Binding submitted by a target, when the probe originated from a ready request. */
    readonly attachment: HostEnrollmentAttachment | undefined;
    /** Final result of the request. */
    readonly result: Promise<HostEnrollmentResult>;
}

/** Establishes a dedicated SSH identity and publishes inventory after a verified connection. */
export class HostEnrollment
{
    /** Coalesced verification of the same device. */
    private readonly probes: Map<string, EnrollmentProbe> = new Map<string, EnrollmentProbe>();

    /**
     * Configures the enrollment use case.
     * @param store - SSH registration bindings and machine inventory.
     * @param secrets - Encrypted SSH key storage.
     * @param connection - SSH transport.
     */
    public constructor(
        private readonly store: HostEnrollmentStore,
        private readonly secrets: HostEnrollmentSecrets,
        private readonly connection: HostEnrollmentConnection,
    )
    {
    }

    /**
     * Reads the last verified hardware inventory of a registered machine.
     * @param machineId - Published machine identifier.
     * @returns Verified hardware inventory.
     */
    public async readInventory(machineId: string): Promise<HostInventorySnapshot>
    {
        const record: HostEnrollmentRecord | undefined = await this.store.find(machineId, "machine");
        if (!record?.snapshot)
        {
            throw new HostEnrollmentError("not_found");
        }
        return record.snapshot;
    }

    /**
     * Starts or resumes registration when the target runs the command.
     * @param identity - Installation identity generated by the target.
     * @returns Public key for the dedicated management account.
     */
    public async claim(identity: string): Promise<string>
    {
        const id: string = await this.store.claim(identity);
        const record: HostEnrollmentRecord = await this.requireRecord(id);
        if (record.retirement || record.deviceService)
        {
            throw new HostEnrollmentError("conflict");
        }
        const value: unknown = JSON.parse(await this.secrets.getOrCreate(
            hostEnrollmentSecretRef(id),
            () => JSON.stringify(this.connection.generateKeyPair()),
        ));
        if (!value || typeof value !== "object" || !("publicKey" in value) ||
            typeof value.publicKey !== "string" || !value.publicKey)
        {
            throw new Error("Enrollment public key is unavailable");
        }
        return value.publicKey;
    }

    /**
     * Reports the provisioned SSH service and starts verification.
     * @param input - Installation identity and SSH facts.
     * @returns Final result of this registration attempt.
     */
    public async ready(input: HostEnrollmentAttachment): Promise<HostEnrollmentResult>
    {
        const record: HostEnrollmentRecord | undefined = await this.store.find(input.identity, "device");
        if (!record)
        {
            throw new HostEnrollmentError("not_found");
        }
        if (record.retirement || record.deviceService || (record.machineId && (!record.attachment || !sameSshBinding(record.attachment, input))))
        {
            throw new HostEnrollmentError("conflict");
        }
        return this.verifyEnrollment(record.id, input);
    }

    /**
     * Verifies the dedicated connection and refreshes inventory.
     * @param machineId - Published machine identifier.
     * @returns Latest verified inventory and the outcome of the refresh.
     */
    public async refreshInventory(machineId: string): Promise<HostSshInventoryRefresh>
    {
        const record: HostEnrollmentRecord | undefined = await this.store.find(machineId, "machine");
        if (!record)
        {
            throw new HostEnrollmentError("not_found");
        }
        const result: HostEnrollmentResult = await this.verifyEnrollment(record.id);
        return { snapshot: await this.readInventory(machineId), error: result.error };
    }

    /**
     * Coalesces verification using the internal record key.
     * @param id - Internal SSH registration binding.
     * @param attachment - Candidate binding for a target registration request.
     * @returns Final outcome of the shared SSH attempt.
     */
    private async verifyEnrollment(id: string, attachment?: HostEnrollmentAttachment): Promise<HostEnrollmentResult>
    {
        const active: EnrollmentProbe | undefined = this.probes.get(id);
        if (active)
        {
            if (attachment && active.attachment && !sameSshBinding(attachment, active.attachment))
            {
                throw new HostEnrollmentError("conflict");
            }
            return active.result;
        }
        const result: Promise<HostEnrollmentResult> = this.verifyOnce(id, attachment);
        this.probes.set(id, { attachment, result });
        try
        {
            return await result;
        }
        finally
        {
            this.probes.delete(id);
        }
    }

    /**
     * Records a fresh observation and publishes inventory after first verification.
     * @param id - Enrollment identifier.
     * @param candidate - Target-provided SSH binding for first registration.
     * @returns SSH verification outcome and the published machine identity when available.
     */
    private async verifyOnce(id: string, candidate: HostEnrollmentAttachment | undefined): Promise<HostEnrollmentResult>
    {
        const record: HostEnrollmentRecord = await this.requireRecord(id);
        const attachment: HostEnrollmentAttachment | null | undefined = record.machineId ? record.attachment : candidate;
        if (!attachment || (candidate && !sameSshBinding(attachment, candidate)))
        {
            throw new HostEnrollmentError("conflict");
        }
        let snapshot: HostInventorySnapshot;
        try
        {
            snapshot = HostInventorySnapshotSchema.parse(await this.connection.collect(attachment, await this.managementCredential(record)));
        }
        catch
        {
            return { machineId: record.machineId, error: "ssh_unreachable" };
        }
        if (record.machineId)
        {
            await this.store.refresh(record.machineId, snapshot);
        }
        else
        {
            await this.store.complete(record, attachment, snapshot, attachment.name ?? snapshot.name);
        }
        return { machineId: record.machineId ?? (await this.requireRecord(id)).machineId, error: null };
    }

    /**
     * Resolves the dedicated management key for an internal, scoped provider operation.
     * @param id - Enrollment whose already-published host is being managed.
     * @returns The host's private management identity for SSH transport.
     */
    public async managementKey(id: string): Promise<string>
    {
        const record: HostEnrollmentRecord = await this.requireRecord(id);
        if (!record.machineId || !record.attachment || record.retirement === "retired")
        {
            throw new HostEnrollmentError("conflict");
        }
        return this.managementCredential(record);
    }

    /**
     * Reads the current credential for the registered SSH account.
     * @param record - Current enrollment record including its management binding.
     * @returns Private SSH credential used by the enrolled account.
     */
    private async managementCredential(record: HostEnrollmentRecord): Promise<string>
    {
        return enrollmentManagementKey(await this.secrets.get(record.managementSecretRef ?? hostEnrollmentSecretRef(record.id)));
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
}

/**
 * Compares the authenticated device endpoint, independently of its display name.
 * @param first - Previously accepted or in-flight binding.
 * @param second - Newly submitted binding.
 * @returns Whether the two bindings identify the same SSH endpoint.
 */
function sameSshBinding(first: HostEnrollmentAttachment, second: HostEnrollmentAttachment): boolean
{
    return first.identity === second.identity && first.host === second.host &&
        first.port === second.port && first.hostKey === second.hostKey &&
        (first.account?.username ?? "hitchlet") === (second.account?.username ?? "hitchlet") &&
        (!first.account || (first.account.principal === second.account?.principal && first.account.marker === second.account.marker));
}

/**
 * Produces a stable secret-reference digest.
 * @param value - Input whose plain value should not be sent to storage.
 * @returns Hexadecimal SHA-256 digest.
 */
function hash(value: string): string
{
    return createHash("sha256").update(value).digest("hex");
}
