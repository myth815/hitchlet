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
     * @param _consumerId - Consumer selected by the verified binding.
     * @returns The configured bearer credential record.
     */
    public async bearer(
        _consumerId: string,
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
    it("keeps verified service grants within the current Consumer role", async () =>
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
        const identity: Pick<Principal, "consumerId" | "principalId" | "scopes"> = {
            principalId: "client",
            consumerId: "consumer",
            scopes: ["tickets:read", "tickets:revoke"],
        };
        const principal: Principal = await authenticator.bearerPrincipal(
            identity,
            false,
        );
        expect(principal.scopes).toEqual(["tickets:read"]);
        const invalid: IdentityAuthenticator = new IdentityAuthenticator(
            new MemoryIdentityStore({ ...record, role: "unknown" }),
        );
        await expect(
            invalid.bearerPrincipal(identity, false),
        ).rejects.toBeInstanceOf(IdentityFailure);
    });

    it("preserves explicit disabled-Consumer recovery", async () =>
    {
        const identity: Pick<Principal, "consumerId" | "principalId" | "scopes"> = {
            principalId: "client",
            consumerId: "consumer",
            scopes: ["tickets:read"],
        };
        const authenticator: IdentityAuthenticator = new IdentityAuthenticator(
            new MemoryIdentityStore({
                principalId: "principal",
                consumerId: "consumer",
                role: "consumer",
                status: "disabled",
            }),
        );
        await expect(
            authenticator.bearerPrincipal(identity, false),
        ).rejects.toMatchObject({ code: "forbidden" });
        await expect(
            authenticator.bearerPrincipal(identity, true),
        ).resolves.toMatchObject({ consumerStatus: "disabled" });
    });

    it("establishes a verified human session and requires matching CSRF", async () =>
    {
        const store: MemoryIdentityStore = new MemoryIdentityStore({
            principalId: "principal",
            consumerId: "consumer",
            role: "viewer",
            status: "active",
        });
        const authenticator: IdentityAuthenticator = new IdentityAuthenticator(
            store,
        );
        const session: CreatedIdentitySession = await authenticator.createSession(
            "consumer",
        );
        const request: IdentityRequest = {
            cookie: `hitchlet_session=${session.token}; hitchlet_csrf=${session.csrfToken}`,
            csrfToken: session.csrfToken,
        };
        await expect(authenticator.authenticate(request, true)).resolves.toMatchObject({
            source: "session",
            consumerId: "consumer",
            scopes: ["tickets:read", "images:read", "events:read"],
        });
        await expect(
            authenticator.authenticate({ ...request, csrfToken: "wrong" }, true),
        ).rejects.toMatchObject({ code: "csrf_failed" });
    });
});
