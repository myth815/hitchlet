import { RecoveryStateSchema } from "@hitchlet/contracts/internal";
import type {
    RestoredAllocationFacts,
} from "./recovery-approval.js";
import type { NodeRuntimeProfile } from "./runtime-profile.js";

/** Validated isolated recovery state delivered by recovery ports. */
export type RecoveryState = ReturnType<typeof RecoveryStateSchema.parse>;

/** Offline backup restore input accepted by the restore adapter. */
export interface RestoreBackupInput
{
    /** Existing verified offline backup file. */
    readonly backupFile: string;
    /** Empty isolated destination directory for the restored ledger. */
    readonly destination: string;
    /** Optional directory containing encrypted secret backup files. */
    readonly encryptedSecretsDir?: string;
    /** Separately injected master key file required with encrypted secrets. */
    readonly masterKeyFile?: string;
    /** Operator assertion that the old controller has stopped. */
    readonly oldControllerStopped: true;
}

/** Minimal secret reader used to verify copied encrypted secret files. */
export interface RestoredSecretReader
{
    /**
     * Reads one secret to verify that the injected key decrypts it.
     * @param reference - Stable secret reference.
     * @returns Decrypted secret material.
     */
    get(reference: string): Promise<string>;
}

/**
 * Opens the injected encrypted secret store for a restored data directory.
 * @param destination - Restored Controller data directory.
 * @param masterKeyFile - Separately injected master key file path.
 * @returns Reader that verifies copied encrypted secret files.
 */
export type OpenRestoreSecrets = (
    destination: string,
    masterKeyFile: string,
) => Promise<RestoredSecretReader>;

/** Result of restoring an isolated ledger and verifying its encrypted secrets. */
export interface RestoreBackupResult
{
    /** Existing local administrator to map in the isolated restore. */
    readonly adminConsumerId: string;
    /** Local consumer classification governing the identity mapping. */
    readonly adminConsumerKind: string;
    /** New durable recovery identity. */
    readonly recoveryId: string;
}

/**
 * Restores a verified offline backup into an isolated directory through injected adapters.
 * @param input - Backup source, empty destination and encrypted secret backup options.
 * @param openSecrets - Injected opener that verifies copied encrypted secrets.
 * @param now - Controller clock used for restore timestamps.
 * @returns New recovery identity and existing administrator Consumer.
 */
export type RestoreLedger = (
    input: RestoreBackupInput,
    openSecrets: OpenRestoreSecrets,
    now: () => number,
) => Promise<RestoreBackupResult>;

/** Current recovery gate and optimistic-concurrency version. */
export interface RecoveryContext
{
    /** Current maintenance row version used by Command CAS fences. */
    readonly version: number;
    /** Parsed isolated recovery state, or null when no recovery is pending. */
    readonly recovery: RecoveryState | null;
}

/** Activated provider credential facts checked against a restored connection revision. */
export interface ActivatedProviderRevision
{
    /** Runtime identity bound to the current connection revision. */
    readonly runtimeIdentityId: string;
    /** Current encrypted secret reference used by the revision. */
    readonly secretVersionRef: string | null;
}

/** Restored allocation facts and row versions needed for approval fencing. */
export interface RecoveryAllocationFacts extends RestoredAllocationFacts
{
    /** Allocation row version used by the approval CAS fence. */
    readonly version: number;
    /** Node row version used by the approval CAS fence. */
    readonly nodeVersion: number;
    /** Ticket row version, when the allocation belongs to a Ticket. */
    readonly ticketVersion: number | null;
    /** Provision operation row version, when present. */
    readonly operationVersion: number | null;
    /** Lease row version, when present. */
    readonly leaseVersion: number | null;
}

/** Verified external Runtime transport binding recorded during control reacquisition. */
export interface RecoveryConnectionTransport
{
    /** Current provider connection revision identity. */
    readonly connectionRevisionId: string;
    /** Rotated Runtime profile installed on the Node. */
    readonly runtimeProfile: NodeRuntimeProfile;
}

/** Map from Runtime identity to its verified reacquired transport binding. */
export type RecoveryTransportMap = Readonly<Record<string, RecoveryConnectionTransport>>;

/** Command accepting verified external control after offline credential revocation. */
export interface RecoveryControlAcceptance
{
    /** Maintenance row version expected by the state transition. */
    readonly expectedVersion: number;
    /** Recovery state read before external verification. */
    readonly expectedState: RecoveryState;
    /** Reconciling state with quarantined Node identities recorded. */
    readonly nextState: RecoveryState;
    /** Verified replacement transports keyed by Runtime identity. */
    readonly transports: RecoveryTransportMap;
    /** Highest controller epoch observed from verified Runtimes. */
    readonly epochFloor: number;
    /** Trusted Controller time for the transition and audit receipt. */
    readonly acceptedAtMs: number;
}

/** Command approving reconciled restored allocations and clearing the recovery gate. */
export interface RecoveryApprovalCommand
{
    /** Maintenance row version expected by the state transition. */
    readonly expectedVersion: number;
    /** Current reconciling recovery state that must still be unchanged. */
    readonly state: RecoveryState;
    /** Active restored allocations and their CAS fence versions. */
    readonly allocations: readonly RecoveryAllocationFacts[];
    /** Authenticated administrator approving recovery. */
    readonly actor: string;
    /** Audit request identity for the approval receipt. */
    readonly requestId: string;
    /** Explicit administrator approval reason. */
    readonly reason: string;
    /** Trusted Controller time for approval audit and fences. */
    readonly approvedAtMs: number;
    /** Current installation epoch used by the recovery fence. */
    readonly controllerEpoch: number | null;
    /** Exclusive latest validity of fresh integrity evidence, when any allocation is time-fenced. */
    readonly validBeforeMs: number | null;
}

/** Persistence and audit commands used by the recovery workflows. */
export interface RecoveryStore
{
    /**
     * Reads the current recovery gate and parsed recovery state.
     * @returns Current maintenance context, or undefined when the row is unavailable.
     */
    context(): Promise<RecoveryContext | undefined>;

    /**
     * Reads the activated provider connection revision facts.
     * @param revisionId - Revision proposed as the activated credential.
     * @param connectionId - Logical provider connection that must own the revision.
     * @returns Activated revision facts when the revision is current for the connection.
     */
    activatedRevision(
        revisionId: string,
        connectionId: string,
    ): Promise<ActivatedProviderRevision | undefined>;

    /**
     * Lists active restored allocations with integrity and admission facts.
     * @returns Incomplete allocations and the versions needed for approval fences.
     */
    activeAllocations(): Promise<readonly RecoveryAllocationFacts[]>;

    /**
     * Reads the current installation controller epoch.
     * @returns Controller epoch, or undefined when no installation is recorded.
     */
    epoch(): Promise<number | undefined>;

    /**
     * Reads current Node admission for a quarantined Node.
     * @param nodeId - Node identity that may still be disabled.
     * @returns Current admission state, or null when the Node no longer exists.
     */
    nodeAdmission(nodeId: string): Promise<string | null>;

    /**
     * Records reacquired external control, raises the epoch floor and updates Node profiles.
     * @param command - Expected state, next state, transports, epoch floor and time.
     * @remarks The write must recheck the expected maintenance version and recovery state.
     */
    acceptControls(command: RecoveryControlAcceptance): Promise<void>;

    /**
     * Approves reconciled allocations, quarantines claims and clears the recovery gate.
     * @param command - Expected state, allocation fences, actor, reason and time fence.
     * @remarks The write must recheck every allocation version fence and the recovery state.
     */
    approve(command: RecoveryApprovalCommand): Promise<void>;
}
