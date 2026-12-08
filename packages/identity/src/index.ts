import { createHash, randomBytes, randomUUID } from "node:crypto";
import { roleScopes, type AccessRole } from "@hitchlet/access";

/** Stable identity failure codes that applications can map to transport errors. */
export type IdentityFailureCode =
  | "unauthenticated"
  | "forbidden"
  | "csrf_failed";

/** Authentication error that an application boundary can translate. */
export class IdentityFailure extends Error
{
    /** The identity failure code. */
    public readonly code: IdentityFailureCode;

    /**
     * Creates an identity failure.
     * @param code - Stable failure code for an unauthenticated, forbidden, or CSRF-failed request.
     */
    public constructor(code: IdentityFailureCode)
    {
        super(code);
        this.name = "IdentityFailure";
        this.code = code;
    }
}

/** Roles supported by Hitchlet principals. */
export type IdentityRole = AccessRole;

/** Candidate bearer credential generated before a fenced persistence write. */
export interface BearerCredentialDraft
{
    /** New credential identity. */
    readonly id: string;
    /** Secret returned to the caller only after the transaction succeeds. */
    readonly token: string;
    /** Public lookup prefix persisted beside the digest. */
    readonly prefix: string;
    /** SHA-256 digest for later authentication. */
    readonly hash: string;
    /** Source authorization narrowed to the current role ceiling. */
    readonly scopes: readonly string[];
}

/**
 * Validates the stored role against the roles accepted by Identity.
 * @param value - The role read from the current consumer record.
 * @returns Whether the role is defined by the shared Access policy.
 */
function isIdentityRole(value: string): value is IdentityRole
{
    return value === "viewer" || value === "consumer" ||
        value === "operator" || value === "admin";
}

/**
 * Applies the same role ceiling to authorization and credential rotation.
 * @param role - The current consumer role.
 * @param scopes - Scopes granted by the persisted credential.
 * @returns Effective scopes without promoting any grant from a previous role.
 */
function boundedCredentialScopes(
    role: IdentityRole,
    scopes: readonly string[],
): readonly string[]
{
    const ceiling: string[] = roleScopes(role);
    return scopes.filter((scope: string): boolean => ceiling.includes(scope));
}

/**
 * Prepares replacement bearer material from a valid source grant.
 * @param role - The active consumer's current role.
 * @param scopes - Decoded source credential scope document.
 * @returns A new credential whose authorization stays within the current role.
 * @remarks The caller must check the original scope document and role in the write transaction.
 */
export function prepareCredentialRotation(role: string, scopes: unknown): BearerCredentialDraft
{
    if (!isIdentityRole(role) || !Array.isArray(scopes) ||
        !scopes.every((scope: unknown): scope is string => typeof scope === "string"))
    {
        throw new TypeError("Invalid credential role or scopes");
    }
    const token: string = randomBytes(32).toString("base64url");
    return {
        id: randomUUID(),
        token,
        prefix: token.slice(0, 12),
        hash: digest(token),
        scopes: boundedCredentialScopes(role, scopes),
    };
}

/** Consumer states returned with an authenticated identity. */
export type CredentialStatus = "active" | "disabled";

/** Clock abstraction used for credential expiry decisions. */
export interface IdentityClock
{
    /**
     * Reads the current epoch time.
     * @returns Current time in milliseconds.
     */
    (): number;
}

/** A successfully authenticated principal and its effective permission set. */
export interface Principal
{
    /** Stable identity record identifier. */
    readonly principalId: string;
    /** Consumer that owns the authenticated credential. */
    readonly consumerId: string;
    /** Current consumer admission state. */
    readonly consumerStatus: CredentialStatus;
    /** Role attached to the consumer. */
    readonly role: IdentityRole;
    /** Effective scopes granted to this credential. */
    readonly scopes: readonly string[];
    /** Credential transport used to authenticate this principal. */
    readonly source: "bearer" | "session";
    /** Hash of the browser CSRF token when this is a session principal. */
    readonly csrfHash?: string;
}

/** HTTP credential fields required by the identity use case. */
export interface IdentityRequest
{
    /** Authorization request header. */
    readonly authorization?: string;
    /** Cookie request header. */
    readonly cookie?: string;
    /** CSRF request header. */
    readonly csrfToken?: string;
}

/** Newly generated browser session material returned to the HTTP adapter. */
export interface CreatedIdentitySession
{
    /** Raw session token, intended for an HTTP-only cookie. */
    readonly token: string;
    /** Raw CSRF token, intended for the matching browser-readable cookie. */
    readonly csrfToken: string;
}

/** Persisted credential and session data required by authentication. */
export interface CredentialRecord
{
    /** Credential or session record identifier. */
    readonly principalId: string;
    /** Consumer record identifier. */
    readonly consumerId: string;
    /** Bearer scopes, omitted for sessions or an invalid credential scope set. */
    readonly scopes?: readonly string[];
    /** Optional persisted CSRF token hash on a browser session. */
    readonly csrfTokenHash?: string;
    /** Consumer role name read from storage. */
    readonly role: string;
    /** Consumer state read from storage. */
    readonly status: string;
}

/** Credential whose state has passed authentication boundary validation. */
export type ValidatedCredentialRecord = Omit<CredentialRecord, "status"> & {
    /** Consumer state accepted by the authenticator. */
    readonly status: CredentialStatus;
};

/** Store port used to resolve persisted credentials and create browser sessions. */
export interface IdentityCredentialStore
{
    /**
     * Resolves an active bearer token by prefix and token digest.
     * @param prefix - The token prefix used to locate candidate credentials.
     * @param hash - The digest of the complete bearer token.
     * @returns The matching credential, or undefined when no active credential matches.
     */
    bearer(prefix: string, hash: string): Promise<CredentialRecord | undefined>;
    /**
     * Resolves an active browser session by session digest.
     * @param tokenHash - The digest of the raw session cookie token.
     * @returns The matching session credential, or undefined when absent.
     */
    session(tokenHash: string): Promise<CredentialRecord | undefined>;
    /**
     * Persists a browser session and its source credential.
     * @param input - Session identity, token digests, and validity timestamps.
     */
    createSession(input: {
        /** Generated stable session identifier. */
        readonly id: string;
        /** Consumer that owns the new session. */
        readonly consumerId: string;
        /** Credential used to authenticate the session. */
        readonly sourceCredentialId: string;
        /** Digest of the raw session token. */
        readonly tokenHash: string;
        /** Digest of the raw CSRF token. */
        readonly csrfHash: string;
        /** Session creation time in epoch milliseconds. */
        readonly now: number;
        /** Session expiration time in epoch milliseconds. */
        readonly expires: number;
    }): Promise<void>;
    /**
     * Revokes a browser session using the current storage time.
     * @param tokenHash - The digest of the raw session cookie token.
     * @param now - Current time in epoch milliseconds.
     */
    revokeSession(tokenHash: string, now: number): Promise<void>;
}

/** Resolves bearer or browser credentials against identity store records. */
export class IdentityAuthenticator
{
    /** Credential persistence port. */
    private readonly store: IdentityCredentialStore;
    /** Clock used for session creation and expiry. */
    private readonly now: IdentityClock;

    /**
     * Creates an authenticator.
     * @param store - Store used to resolve persisted credential records.
     * @param now - Clock used for session timestamps.
     */
    public constructor(
        store: IdentityCredentialStore,
        now: IdentityClock = Date.now,
    )
    {
        this.store = store;
        this.now = now;
    }

    /**
     * Creates a browser session from an authenticated credential.
     * @param consumerId - Owner of the source credential.
     * @param credentialId - Persisted credential identifier.
     * @returns The session cookie token and its CSRF token.
     */
    public async createSession(
        consumerId: string,
        credentialId: string,
    ): Promise<CreatedIdentitySession>
    {
        const token: string = randomBytes(32).toString("base64url");
        const csrfToken: string = randomBytes(24).toString("base64url");
        const now: number = this.now();
        await this.store.createSession({
            id: randomUUID(),
            consumerId,
            sourceCredentialId: credentialId,
            tokenHash: digest(token),
            csrfHash: digest(csrfToken),
            now,
            expires: now + 8 * 60 * 60 * 1000,
        });
        return { token, csrfToken };
    }

    /**
     * Revokes the session token carried by a cookie header.
     * @param cookieHeader - Browser cookie header, if present.
     */
    public async revokeSession(cookieHeader: string | undefined): Promise<void>
    {
        const token: string | undefined = cookieValue(
            cookieHeader,
            "hitchlet_session",
        );
        if (!token)
        {
            throw new IdentityFailure("unauthenticated");
        }
        await this.store.revokeSession(digest(token), this.now());
    }

    /**
     * Authenticates a bearer token, optionally accepting a disabled consumer.
     * @param authorization - Authorization request header.
     * @param allowDisabled - Whether disabled consumers may authenticate for recovery.
     * @returns The authenticated principal.
     */
    public async bearerPrincipal(
        authorization: string | undefined,
        allowDisabled: boolean = false,
    ): Promise<Principal>
    {
        if (!authorization?.startsWith("Bearer "))
        {
            throw new IdentityFailure("unauthenticated");
        }
        return this.bearer(authorization.slice(7), allowDisabled);
    }

    /**
     * Authenticates a bearer or cookie session and enforces CSRF on writes.
     * @param request - Authorization, cookie, and optional CSRF header values.
     * @param write - Whether this request changes state.
     * @param allowDisabled - Whether disabled consumers may authenticate for recovery.
     * @returns The authenticated principal.
     */
    public async authenticate(
        request: IdentityRequest,
        write: boolean,
        allowDisabled: boolean = false,
    ): Promise<Principal>
    {
        if (request.authorization?.startsWith("Bearer "))
        {
            return this.bearer(
                request.authorization.slice(7),
                allowDisabled,
            );
        }
        const token: string | undefined = cookieValue(
            request.cookie,
            "hitchlet_session",
        );
        if (!token)
        {
            throw new IdentityFailure("unauthenticated");
        }
        const row: CredentialRecord | undefined = await this.store.session(
            digest(token),
        );
        const session: ValidatedCredentialRecord =
            requireConsumer(row, allowDisabled);
        if (write)
        {
            const csrfCookie: string | undefined = cookieValue(
                request.cookie,
                "hitchlet_csrf",
            );
            if (
                typeof request.csrfToken !== "string" ||
                !csrfCookie ||
                request.csrfToken !== csrfCookie ||
                digest(request.csrfToken) !== session.csrfTokenHash
            )
            {
                throw new IdentityFailure("csrf_failed");
            }
        }
        return principal(session, "session", String(session.csrfTokenHash));
    }

    /**
     * Resolves and validates a bearer credential.
     * @param token - Raw bearer token.
     * @param allowDisabled - Whether disabled consumers may authenticate for recovery.
     * @returns The authenticated principal.
     */
    private async bearer(
        token: string,
        allowDisabled: boolean,
    ): Promise<Principal>
    {
        if (token.length < 32 || token.length > 4096)
        {
            throw new IdentityFailure("unauthenticated");
        }
        const row: CredentialRecord | undefined = await this.store.bearer(
            token.slice(0, 12),
            digest(token),
        );
        const credential: ValidatedCredentialRecord =
            requireConsumer(row, allowDisabled);
        return principal(credential, "bearer");
    }
}

/**
 * Decodes a named cookie value.
 * @param header - Complete cookie header.
 * @param name - Cookie name to locate.
 * @returns The decoded cookie value, or undefined when absent.
 */
function cookieValue(
    header: string | undefined,
    name: string,
): string | undefined
{
    const cookie: string | undefined = header
        ?.split(";")
        .map((part: string) => part.trim())
        .find((part: string) => part.startsWith(name + "="));
    if (!cookie)
    {
        return undefined;
    }
    try
    {
        return decodeURIComponent(cookie.slice(name.length + 1));
    }
    catch
    {
        throw new IdentityFailure(
            name === "hitchlet_csrf" ? "csrf_failed" : "unauthenticated",
        );
    }
}

/**
 * Rejects missing, invalid, or disallowed disabled consumers.
 * @param row - Credential record returned from the identity store.
 * @param allowDisabled - Whether a disabled consumer is permitted for recovery.
 * @returns The credential with a supported consumer state.
 */
function requireConsumer(
    row: CredentialRecord | undefined,
    allowDisabled: boolean,
): ValidatedCredentialRecord
{
    if (!row)
    {
        throw new IdentityFailure("unauthenticated");
    }
    if (row.status === "active")
    {
        return { ...row, status: "active" };
    }
    if (row.status === "disabled")
    {
        if (allowDisabled)
        {
            return { ...row, status: "disabled" };
        }
        throw new IdentityFailure("forbidden");
    }
    throw new IdentityFailure("unauthenticated");
}

/**
 * Hashes raw credential material before it reaches storage.
 * @param value - Raw secret value.
 * @returns Lowercase SHA-256 digest.
 */
function digest(value: string): string
{
    return createHash("sha256").update(value).digest("hex");
}

/**
 * Maps a validated credential record into an authenticated principal.
 * @param row - Credential record returned from the identity store.
 * @param source - Credential transport that authenticated this principal.
 * @param csrfHash - Optional persisted CSRF hash for a browser session.
 * @returns The principal with validated role and effective scopes.
 */
function principal(
    row: ValidatedCredentialRecord,
    source: "bearer" | "session",
    csrfHash?: string,
): Principal
{
    const role: string = row.role;
    if (!isIdentityRole(role) || row.scopes === undefined)
    {
        throw new IdentityFailure("unauthenticated");
    }
    return {
        principalId: row.principalId,
        consumerId: row.consumerId,
        consumerStatus: row.status,
        role,
        source,
        scopes: boundedCredentialScopes(role, row.scopes),
        ...(csrfHash ? { csrfHash } : {}),
    };
}

export { hitchletPlatformConsumer } from "./hitchlet-consumer.js";
