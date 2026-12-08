import {
    PublicCloudAccountSchema,
    type PublicCloudAccount,
} from "@hitchlet/contracts/admin";
import type {
    PublicCloudAccountRecord,
    PublicCloudAccountStore,
} from "@hitchlet/inventory";
import type { Storage } from "../index.js";

/** SQLite projection for public account configuration. */
interface AccountRow
{
    /** Account identity. */
    readonly id: string;
    /** Configured display name. */
    readonly name: string;
    /** Platform identifier as stored. */
    readonly provider: string;
    /** Configuration version. */
    readonly version: bigint;
    /** Protected credential reference, selected for writes. */
    readonly credential_ref?: string;
}

/** Persists public cloud account metadata and an encrypted credential reference. */
export class SQLitePublicCloudAccountStore implements PublicCloudAccountStore
{
    /**
     * Connects to the existing ledger.
     * @param db - SQLite connection owned by the Controller.
     */
    public constructor(private readonly db: Storage)
    {
    }

    /**
     * Lists metadata without reading credential references.
     * @returns Accounts sorted by name and identifier.
     */
    public async list(): Promise<readonly PublicCloudAccount[]>
    {
        const rows: AccountRow[] = await this.db.all<AccountRow>(
            "SELECT id,name,provider,version FROM public_cloud_accounts ORDER BY name COLLATE NOCASE,id",
        );
        return rows.map((row: AccountRow) => this.mapAccount(row));
    }

    /**
     * Reads the metadata and credential reference for a write.
     * @param id - Account identifier.
     * @returns The current version, if present.
     */
    public async find(id: string): Promise<PublicCloudAccountRecord | undefined>
    {
        const row: AccountRow | undefined = await this.db.get<AccountRow>(
            "SELECT id,name,provider,version,credential_ref FROM public_cloud_accounts WHERE id=?",
            [id],
        );
        return row?.credential_ref === undefined
            ? undefined
            : { ...this.mapAccount(row), credentialRef: row.credential_ref };
    }

    /**
     * Atomically writes an account against its current version.
     * @param account - Target metadata and protected reference.
     * @param expectedVersion - Version checked by the write.
     * @returns Whether the account was written.
     */
    public async save(account: PublicCloudAccountRecord, expectedVersion: number): Promise<boolean>
    {
        const result: Awaited<ReturnType<Storage["run"]>> = expectedVersion === 0
            ? await this.db.run(
                "INSERT INTO public_cloud_accounts(id,name,provider,version,credential_ref) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
                [account.id, account.name, account.provider, account.version, account.credentialRef],
            )
            : await this.db.run(
                "UPDATE public_cloud_accounts SET name=?,version=?,credential_ref=? WHERE id=? AND provider=? AND version=?",
                [account.name, account.version, account.credentialRef, account.id, account.provider, expectedVersion],
            );
        return Number(result.changes) === 1;
    }

    /**
     * Converts a SQLite row into public account metadata.
     * @param row - The selected account row.
     * @returns A validated account summary.
     */
    private mapAccount(row: AccountRow): PublicCloudAccount
    {
        return PublicCloudAccountSchema.parse({
            id: row.id,
            name: row.name,
            provider: row.provider,
            version: Number(row.version),
        });
    }
}
