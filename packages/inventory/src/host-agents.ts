import { createHash, randomBytes } from "node:crypto";
import {
    hostPairingReceiptSchema,
    hostEnrollReceiptSchema,
    hostBootReceiptSchema,
    hostHeartbeatReceiptSchema,
    hostSessionViewSchema,
    hostSnapshotViewSchema,
    type HostPairingRequest,
    type HostEnrollRequest,
    type HostBootRequest,
    type HostHeartbeat,
} from "@hitchlet/contracts/internal";

/** Validated receipt returned after pairing a machine. */
type HostPairingReceipt = ReturnType<typeof hostPairingReceiptSchema.parse>;
/** Validated receipt returned after enrolling a Host Agent. */
type HostEnrollReceipt = ReturnType<typeof hostEnrollReceiptSchema.parse>;
/** Validated receipt returned after accepting a Host boot. */
type HostBootReceipt = ReturnType<typeof hostBootReceiptSchema.parse>;
/** Validated receipt returned after accepting a Host heartbeat. */
type HostHeartbeatReceipt = ReturnType<typeof hostHeartbeatReceiptSchema.parse>;
/** Validated view of the current authenticated Host session. */
type HostSessionView = ReturnType<typeof hostSessionViewSchema.parse>;
/** Validated view of the latest machine observation. */
type HostSnapshotView = ReturnType<typeof hostSnapshotViewSchema.parse>;

/**
 * Persistence operations needed by the Host Agent lifecycle service.
 * @remarks The SQLite adapter owns conditional writes, observation ordering and audit transactions.
 */
export interface HostAgentRepository
{
    /**
     * Registers a physical machine pairing and hashed short-lived enrollment token.
     * @param input - Validated machine and Host identity request.
     * @param tokenHash - Hashed one-time enrollment token.
     * @param now - Trusted controller time in epoch milliseconds.
     * @param actorId - Authenticated administrator performing pairing.
     * @param requestId - Request identity used by the audit receipt.
     * @returns Pairing receipt fields without the plaintext token.
     */
    pair(
        input: HostPairingRequest,
        tokenHash: string,
        now: number,
        actorId: string,
        requestId: string,
    ): Promise<Record<string, unknown>>;

    /**
     * Activates an enrolled host with a hashed controller credential.
     * @param input - Validated enrollment proof.
     * @param credentialHash - Hashed host credential.
     * @param now - Trusted controller time in epoch milliseconds.
     * @returns The enrolled agent and current session identity.
     */
    enroll(input: HostEnrollRequest, credentialHash: string, now: number): Promise<Record<string, unknown>>;

    /**
     * Starts a Host boot session if the controller epoch and expected session match.
     * @param agentId - Registered Host Agent identity.
     * @param credentialHash - Hash of the presented bearer credential.
     * @param input - Validated boot identity and expected session.
     * @param now - Trusted controller time in epoch milliseconds.
     * @returns The accepted boot and session epoch.
     */
    start(agentId: string, credentialHash: string, input: HostBootRequest, now: number): Promise<unknown>;

    /**
     * Records an ordered Host heartbeat under the active boot identity.
     * @param agentId - Registered Host Agent identity.
     * @param credentialHash - Hash of the presented bearer credential.
     * @param input - Validated heartbeat and snapshot.
     * @param now - Trusted controller receipt time in epoch milliseconds.
     * @returns The accepted heartbeat receipt.
     */
    heartbeat(agentId: string, credentialHash: string, input: HostHeartbeat, now: number): Promise<unknown>;

    /**
     * Revokes the expected Host session and records the administrator action atomically.
     * @param agentId - Registered Host Agent identity.
     * @param expected - Expected session epoch.
     * @param reason - Operator supplied explanation.
     * @param actorId - Authenticated administrator performing revocation.
     * @param requestId - Request identity used by the audit receipt.
     * @param now - Trusted controller time in epoch milliseconds.
     */
    revoke(agentId: string, expected: number, reason: string, actorId: string, requestId: string, now: number): Promise<void>;

    /**
     * Reads the current authenticated session and installation epoch.
     * @param agentId - Registered Host Agent identity.
     * @param credentialHash - Hash of the presented bearer credential.
     * @returns Current session facts.
     */
    session(agentId: string, credentialHash: string): Promise<unknown>;

    /**
     * Reads the administrator facing Host Agent view.
     * @param agentId - Registered Host Agent identity.
     * @returns The current agent view.
     */
    view(agentId: string): Promise<unknown>;

    /**
     * Reads the latest machine observation and computes freshness at controller time.
     * @param machineId - Physical machine identity.
     * @param now - Trusted controller time in epoch milliseconds.
     * @returns The latest observation view or null when no heartbeat is stored.
     */
    snapshot(machineId: string, now: number): Promise<unknown>;
}

/** Authentication failure that can be translated at the serving boundary. */
export class HostAgentAuthenticationError extends Error
{
    /**
     * Creates an authentication failure for an invalid Host credential.
     */
    public constructor()
    {
        super("Host Agent authentication failed");
        this.name = "HostAgentAuthenticationError";
    }
}

/**
 * Coordinates pairing, enrollment, boot, heartbeat, revocation and observations.
 * @remarks Durable state transitions are delegated to the injected repository.
 */
export class HostAgents
{
    /** Persistence and conditional state transitions. */
    private readonly store: HostAgentRepository;
    /**
     * Trusted clock used for pairing, boot and heartbeat receipt times.
     * @returns Trusted controller time in epoch milliseconds.
     */
    private readonly now: () => number;
    /**
     * Error factory used to preserve the host application's authentication type.
     * @returns Authentication error for an invalid Host credential.
     */
    private readonly unauthorized: () => Error;

    /**
     * Configures Host Agent lifecycle operations.
     * @param store - Host Agent persistence adapter.
     * @param now - Trusted controller clock.
     * @param unauthorized - Host-specific authentication error factory.
     */
    public constructor(
        store: HostAgentRepository,
        now: () => number = Date.now,
        unauthorized: () => Error = () => new HostAgentAuthenticationError(),
    )
    {
        this.store = store;
        this.now = now;
        this.unauthorized = unauthorized;
    }

    /**
     * Creates a short-lived pairing token and returns it once in the validated receipt.
     * @param input - Validated machine and Host pairing request.
     * @param actorId - Authenticated administrator performing pairing.
     * @param requestId - Request identity used by the audit receipt.
     * @returns Pairing receipt with its one-time plaintext token.
     */
    public async pair(input: HostPairingRequest, actorId: string, requestId: string): Promise<HostPairingReceipt>
    {
        const pairingToken: string = `hcp_${randomBytes(32).toString("base64url")}`;
        const receipt: Record<string, unknown> = await this.store.pair(
            input,
            digest(pairingToken),
            this.now(),
            actorId,
            requestId,
        );
        return hostPairingReceiptSchema.parse({ ...receipt, pairingToken });
    }

    /**
     * Creates a Host credential and returns it once in the validated enrollment receipt.
     * @param input - Validated enrollment proof.
     * @returns Enrollment receipt with its one-time plaintext credential.
     */
    public async enroll(input: HostEnrollRequest): Promise<HostEnrollReceipt>
    {
        const credential: string = `hch_${randomBytes(32).toString("base64url")}`;
        const receipt: Record<string, unknown> = await this.store.enroll(
            input,
            digest(credential),
            this.now(),
        );
        return hostEnrollReceiptSchema.parse({ ...receipt, credential });
    }

    /**
     * Starts or replays the authenticated Host boot session.
     * @param agentId - Registered Host Agent identity.
     * @param authorization - Presented bearer credential.
     * @param input - Validated boot identity and expected session.
     * @returns The accepted boot receipt.
     */
    public async start(agentId: string, authorization: string | undefined, input: HostBootRequest): Promise<HostBootReceipt>
    {
        const receipt: unknown = await this.store.start(
            agentId,
            this.credentialHash(authorization),
            input,
            this.now(),
        );
        return hostBootReceiptSchema.parse(receipt);
    }

    /**
     * Records a Host heartbeat through the repository's ordering and CAS rules.
     * @param agentId - Registered Host Agent identity.
     * @param authorization - Presented bearer credential.
     * @param input - Validated heartbeat and machine snapshot.
     * @returns The accepted heartbeat receipt.
     */
    public async heartbeat(agentId: string, authorization: string | undefined, input: HostHeartbeat): Promise<HostHeartbeatReceipt>
    {
        const receipt: unknown = await this.store.heartbeat(
            agentId,
            this.credentialHash(authorization),
            input,
            this.now(),
        );
        return hostHeartbeatReceiptSchema.parse(receipt);
    }

    /**
     * Revokes a Host Agent using its expected session epoch.
     * @param agentId - Registered Host Agent identity.
     * @param expected - Expected session epoch.
     * @param reason - Operator supplied explanation.
     * @param actorId - Authenticated administrator performing revocation.
     * @param requestId - Request identity used by the audit receipt.
     */
    public revoke(agentId: string, expected: number, reason: string, actorId: string, requestId: string): Promise<void>
    {
        return this.store.revoke(agentId, expected, reason, actorId, requestId, this.now());
    }

    /**
     * Reads the current authenticated Host session.
     * @param agentId - Registered Host Agent identity.
     * @param authorization - Presented bearer credential.
     * @returns Validated session identity and controller epoch.
     */
    public async session(agentId: string, authorization: string | undefined): Promise<HostSessionView>
    {
        const view: unknown = await this.store.session(agentId, this.credentialHash(authorization));
        return hostSessionViewSchema.parse(view);
    }

    /**
     * Reads the administrator facing Host Agent view.
     * @param agentId - Registered Host Agent identity.
     * @returns The view supplied by the repository.
     */
    public view(agentId: string): Promise<unknown>
    {
        return this.store.view(agentId);
    }

    /**
     * Reads the latest observation and validates its returned shape.
     * @param machineId - Physical machine identity.
     * @returns The current validated observation or null when none is stored.
     */
    public async snapshot(machineId: string): Promise<HostSnapshotView | null>
    {
        const snapshot: unknown = await this.store.snapshot(machineId, this.now());
        return snapshot === null ? null : hostSnapshotViewSchema.parse(snapshot);
    }

    /**
     * Validates a Host bearer credential and returns its one-way digest.
     * @param authorization - Presented bearer credential.
     * @returns Credential digest for repository comparisons.
     */
    private credentialHash(authorization: string | undefined): string
    {
        if (!authorization || !/^Bearer hch_[A-Za-z0-9_-]{43}$/.test(authorization))
        {
            throw this.unauthorized();
        }
        return digest(authorization.slice(7));
    }
}

/**
 * Hashes a credential before durable storage or comparison.
 * @param value - Plaintext token or credential.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
function digest(value: string): string
{
    return createHash("sha256").update(value).digest("hex");
}
