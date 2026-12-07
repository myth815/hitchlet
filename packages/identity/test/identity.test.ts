import { describe, expect, it } from "vitest";
import {
    IdentityAuthenticator,
    IdentityFailure,
    type CredentialRecord,
    type CreatedIdentitySession,
    type IdentityCredentialStore,
    type IdentityRequest,
    type Principal,
} from "../src/index.js";

/** In-memory identity store used to exercise the public authentication port. */
class MemoryIdentityStore implements IdentityCredentialStore
{
    /** Credential or session record returned by lookup. */
    private readonly record: CredentialRecord;
    /** CSRF digest saved for the created session. */
    private sessionHash: string | undefined;

    /**
     * Creates an in-memory store.
     * @param record - Credential row returned for both lookups.
     */
    public constructor(record: CredentialRecord)
    {
        this.record = record;
    }

    /**
     * Resolves the configured bearer record.
     * @param _prefix - Token prefix provided by the authenticator.
     * @param _hash - Token digest provided by the authenticator.
     * @returns The configured bearer credential record.
     */
    public async bearer(
        _prefix: string,
        _hash: string,
    ): Promise<CredentialRecord>
    {
        return this.record;
    }

    /**
     * Resolves the configured browser session after creation.
     * @param _tokenHash - Session digest provided by the authenticator.
     * @returns The configured session credential, or undefined before creation.
     */
    public async session(
        _tokenHash: string,
    ): Promise<CredentialRecord | undefined>
    {
        if (!this.sessionHash)
        {
            return undefined;
        }
        return { ...this.record, csrfTokenHash: this.sessionHash };
    }

    /**
     * Remembers the CSRF digest from the newly created session.
     * @param input - Session identity and digest values to persist.
     */
    public async createSession(
        input: Parameters<IdentityCredentialStore["createSession"]>[0],
    ): Promise<void>
    {
        this.sessionHash = input.csrfHash;
    }

    /**
     * Completes session revocation in the in-memory fixture.
     * @param _tokenHash - Digest of the session to revoke.
     * @param _now - Revocation time supplied by the authenticator.
     */
    public async revokeSession(
        _tokenHash: string,
        _now: number,
    ): Promise<void>
    {
        this.sessionHash = undefined;
    }
}

describe("IdentityAuthenticator", () =>
{
    it("resolves persisted bearer scopes and rejects an unknown role", async () =>
    {
        const record: CredentialRecord = {
            principalId: "principal",
            consumerId: "consumer",
            scopes: ["tickets:read"],
            role: "consumer",
            status: "active",
        };
        const authenticator: IdentityAuthenticator = new IdentityAuthenticator(
            new MemoryIdentityStore(record),
        );
        const principal: Principal = await authenticator.bearerPrincipal(
            "Bearer " + "x".repeat(32),
        );
        expect(principal.scopes).toEqual(["tickets:read"]);
        const invalid: IdentityAuthenticator = new IdentityAuthenticator(
            new MemoryIdentityStore({ ...record, role: "unknown" }),
        );
        await expect(
            invalid.bearerPrincipal("Bearer " + "x".repeat(32)),
        ).rejects.toBeInstanceOf(IdentityFailure);
    });

    it("reports a disabled consumer before invalid bearer scopes", async () =>
    {
        const token: string = "Bearer " + "x".repeat(32);
        const authenticator: IdentityAuthenticator = new IdentityAuthenticator(
            new MemoryIdentityStore({
                principalId: "principal",
                consumerId: "consumer",
                role: "consumer",
                status: "disabled",
            }),
        );
        await expect(authenticator.bearerPrincipal(token)).rejects.toMatchObject({
            code: "forbidden",
        });
        await expect(authenticator.bearerPrincipal(token, true)).rejects.toMatchObject({
            code: "unauthenticated",
        });
    });

    it("keeps browser authorization within the credential grant and requires matching CSRF", async () =>
    {
        const store: MemoryIdentityStore = new MemoryIdentityStore({
            principalId: "principal",
            consumerId: "consumer",
            role: "admin",
            scopes: ["tickets:read"],
            status: "active",
        });
        const authenticator: IdentityAuthenticator = new IdentityAuthenticator(
            store,
        );
        const session: CreatedIdentitySession = await authenticator.createSession(
            "consumer",
            "credential",
        );
        const request: IdentityRequest = {
            cookie: `hitchlet_session=${session.token}; hitchlet_csrf=${session.csrfToken}`,
            csrfToken: session.csrfToken,
        };
        await expect(authenticator.authenticate(request, true)).resolves.toMatchObject({
            source: "session",
            consumerId: "consumer",
            scopes: ["tickets:read"],
        });
        await expect(
            authenticator.authenticate({ ...request, csrfToken: "wrong" }, true),
        ).rejects.toMatchObject({ code: "csrf_failed" });
    });
});
