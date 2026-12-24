import type {
    ProfileGrantRevocation,
    ProfileGrantRevokeRequest,
    RevocationImpact,
} from "@hitchlet/contracts/admin";

/** Safe profile projection returned to the administrator view. */
export interface AdminProfileView
{
    /** Profile identity. */
    readonly id: string;
    /** Operator-visible profile name. */
    readonly name: string;
    /** Profile family. */
    readonly kind: "network" | "storage";
    /** Current profile lifecycle state. */
    readonly status: string;
    /** Current immutable revision identity. */
    readonly currentRevisionId: string | null;
    /** Logical profile compare-and-swap version. */
    readonly version: number;
    /** Current immutable revision number. */
    readonly revision: number | null;
    /** Storage protocol, when the profile is a storage profile. */
    readonly protocol: string | null;
    /** Parsed profile policy or configuration. */
    readonly config: Readonly<Record<string, unknown>> | null;
    /** Fixed secret reference for storage profiles. */
    readonly secretVersionRef: string | null;
    /** Creation time in Unix milliseconds. */
    readonly createdAtMs: number | null;
}

/** Receipt returned after creating a profile or appending a revision. */
export interface ProfileWriteReceipt
{
    /** Profile identity. */
    readonly id: string;
    /** New immutable revision identity. */
    readonly revisionId: string;
    /** New immutable revision number. */
    readonly revision: number;
    /** New logical profile version. */
    readonly version: number;
}

/** Immutable profile revision summary. */
export interface ProfileRevisionView
{
    /** Revision identity. */
    readonly id: string;
    /** Owning profile identity. */
    readonly profileId: string;
    /** Monotonic revision number. */
    readonly revision: number;
    /** Whether this is the profile's current revision. */
    readonly isCurrent: boolean;
    /** Revocation time in ISO form, when revoked. */
    readonly revokedAt: string | null;
}

/** Command creating one network or storage profile. */
export interface CreateProfileInput
{
    /** Optional caller-selected profile identity. */
    readonly id?: string | undefined;
    /** Operator-visible profile name. */
    readonly name: string;
    /** Parsed policy or storage configuration. */
    readonly config: unknown;
    /** Storage protocol for a storage profile. */
    readonly protocol?: "local" | "nfs" | "smb" | undefined;
    /** Fixed secret reference for a storage profile. */
    readonly secretVersionRef?: string | null | undefined;
    /** Consumers authorized to use the new profile. */
    readonly authorizedConsumerIds: readonly string[];
}

/** Command appending an immutable revision to an existing profile. */
export interface NewProfileRevisionInput
{
    /** Parsed policy or storage configuration. */
    readonly config: unknown;
    /** Storage protocol for a storage profile. */
    readonly protocol?: "local" | "nfs" | "smb" | undefined;
    /** Fixed secret reference for a storage profile. */
    readonly secretVersionRef?: string | null | undefined;
}

/** Optional idempotency journal target for one revocation request. */
export interface ProfileRevocationJournal
{
    /** Idempotency key identifying the original request. */
    readonly key: string;
    /** Administrator route scope owning the key. */
    readonly path: string;
}

/** Read and write actions for network and storage profiles. */
export interface ProfileStore
{
    /**
     * Lists all profiles of one family in stable name order.
     * @param kind - Network or storage profile family.
     * @returns Safe profile projections.
     */
    listProfiles(kind: "network" | "storage"): Promise<readonly AdminProfileView[]>;

    /**
     * Creates a profile with its first immutable revision.
     * @param kind - Network or storage profile family.
     * @param input - Profile name, configuration, secret and grants.
     * @returns The new profile write receipt.
     */
    createProfile(kind: "network" | "storage", input: CreateProfileInput): Promise<ProfileWriteReceipt>;

    /**
     * Appends an immutable revision while the profile version is current.
     * @param kind - Network or storage profile family.
     * @param id - Profile receiving the revision.
     * @param expectedVersion - Logical profile version observed by the caller.
     * @param input - New configuration and optional secret reference.
     * @returns The new revision receipt.
     */
    newProfileRevision(
        kind: "network" | "storage",
        id: string,
        expectedVersion: number,
        input: NewProfileRevisionInput,
    ): Promise<ProfileWriteReceipt>;
}

/** Profile grant revocation reads and decisions. */
export interface ProfileRevocationStore
{
    /**
     * Lists immutable revisions of one profile with revocation state.
     * @param kind - Network or storage profile family.
     * @param profileId - Profile whose revisions are listed.
     * @returns Revision views in newest-first order.
     */
    revisions(kind: "network" | "storage", profileId: string): Promise<readonly ProfileRevisionView[]>;

    /**
     * Computes revocation impact without locking references.
     * @param input - Frozen profile revision and expected profile version.
     * @returns Current impact and revocability decision.
     */
    preview(input: ProfileGrantRevokeRequest): Promise<RevocationImpact>;

    /**
     * Revokes one immutable profile revision and records its termination intents.
     * @param input - Frozen profile revision and expected profile version.
     * @param actorId - Administrator making the revocation.
     * @param requestId - Request identity recorded in the audit trail.
     * @param journal - Optional idempotency journal target.
     * @returns The durable revocation receipt.
     */
    revoke(
        input: ProfileGrantRevokeRequest,
        actorId: string,
        requestId: string,
        journal?: ProfileRevocationJournal | undefined,
    ): Promise<ProfileGrantRevocation>;
}
