import {
    PublicCloudProviderIdSchema,
    publicCloudProviderDetails,
    type IPublicCloudProvider,
    type PublicCloudCredentialsFor,
    type PublicCloudAccount,
    type PublicCloudAccountsView,
    type PublicCloudProviderId,
    type PublicCloudProviderRegistry,
    type SavePublicCloudAccount,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";

/** Public account metadata and the protected credential reference. */
export interface PublicCloudAccountRecord extends PublicCloudAccount
{
    /** Versioned reference in the Controller's secret store. */
    readonly credentialRef: string;
}

/** Persistence boundary for the account's versioned configuration. */
export interface PublicCloudAccountStore
{
    /**
     * Lists all administrator-visible account metadata.
     * @returns Account summaries without credential references.
     */
    list(): Promise<readonly PublicCloudAccount[]>;

    /**
     * Reads one configuration with its credential reference.
     * @param id - Account identifier.
     * @returns The current record, if present.
     */
    find(id: string): Promise<PublicCloudAccountRecord | undefined>;

    /**
     * Publishes an account if its current version matches the administrator's version.
     * @param record - Metadata and encrypted credential reference to persist.
     * @param expectedVersion - Zero for creation, otherwise the current version.
     * @returns Whether the write committed.
     */
    save(record: PublicCloudAccountRecord, expectedVersion: number): Promise<boolean>;
}

/** Credential storage used by public cloud accounts. */
export interface PublicCloudCredentialStore
{
    /**
     * Writes an encrypted credential version.
     * @param value - The serialized platform credential.
     * @returns Its versioned reference.
     */
    put(value: string): Promise<string>;

    /**
     * Reads a protected credential version.
     * @param reference - The versioned reference.
     * @returns The serialized platform credential.
     */
    get(reference: string): Promise<string>;

    /**
     * Releases an unused credential created by a rejected write.
     * @param reference - The unused version.
     */
    remove(reference: string): Promise<void>;
}

/** Owns account configuration and dispatches cloud-specific checks through adapters. */
export class PublicCloudAccounts
{
    /**
     * Creates the cloud configuration service.
     * @param store - Persistence for account metadata.
     * @param secrets - Protected storage, when enabled.
     * @param adapters - Public cloud platforms installed on the Controller.
     */
    public constructor(
        private readonly store: PublicCloudAccountStore,
        private readonly secrets: PublicCloudCredentialStore | undefined,
        private readonly adapters: PublicCloudProviderRegistry,
    )
    {
    }

    /**
     * Lists the configured accounts and installed adapters.
     * @returns Administrator-visible account configuration.
     */
    public async list(): Promise<PublicCloudAccountsView>
    {
        return {
            accounts: [...await this.store.list()],
            providers: PublicCloudProviderIdSchema.options.map((id: PublicCloudProviderId) => ({
                id,
                ...publicCloudProviderDetails[id],
                available: this.adapters[id] !== undefined,
            })),
            credentialsAvailable: this.secrets !== undefined,
        };
    }

    /**
     * Saves an account or replaces its credentials.
     * @param id - Stable identity generated before the first write.
     * @param input - Account metadata, expected version and any new credentials.
     * @returns The saved public account.
     * @remarks Credential values remain in the encrypted store. Exact retries of a committed version return its receipt.
     */
    public async save(id: string, input: SavePublicCloudAccount): Promise<PublicCloudAccount>
    {
        const secrets: PublicCloudCredentialStore | undefined = this.secrets;
        if (!secrets)
        {
            throw new ApplicationError("environment_unsupported");
        }
        const current: PublicCloudAccountRecord | undefined = await this.store.find(id);
        const credential: string | undefined = input.credentials && JSON.stringify(input.credentials);
        const repeated: PublicCloudAccount | undefined = await this.replay(current, input, credential, secrets);
        if (repeated)
        {
            return repeated;
        }
        if ((current?.version ?? 0) !== input.version || (current && current.provider !== input.provider))
        {
            throw new ApplicationError("conflict");
        }

        if (input.credentials)
        {
            await this.verify(input.provider, input.credentials);
        }

        const account: PublicCloudAccount = {
            id,
            name: input.name,
            provider: input.provider,
            version: input.version + 1,
        };
        const credentialRef: string | undefined = credential === undefined
            ? current?.credentialRef
            : await secrets.put(credential);
        if (!credentialRef)
        {
            throw new ApplicationError("invalid_request");
        }
        if (await this.store.save({ ...account, credentialRef }, input.version))
        {
            return account;
        }
        if (credential !== undefined)
        {
            await secrets.remove(credentialRef);
        }
        const winner: PublicCloudAccount | undefined = await this.replay(
            await this.store.find(id), input, credential, secrets,
        );
        if (winner)
        {
            return winner;
        }
        throw new ApplicationError("conflict");
    }

    /**
     * Verifies the supplied credentials through the matching installed adapter.
     * @param provider - Account platform.
     * @param credentials - Credentials for that platform.
     * @remarks Verification runs only when the platform adapter is installed.
     */
    private async verify<Provider extends PublicCloudProviderId>(
        provider: Provider,
        credentials: PublicCloudCredentialsFor<Provider>,
    ): Promise<void>
    {
        const adapter: IPublicCloudProvider<Provider> | undefined = this.adapters[provider];
        if (adapter)
        {
            try
            {
                await adapter.verifyCredentials(credentials);
            }
            catch
            {
                throw new ApplicationError("invalid_request");
            }
        }
    }

    /**
     * Recovers an exact write after the client lost its response.
     * @param current - The persisted account.
     * @param input - The original administrator request.
     * @param credential - The serialized platform credential, if supplied.
     * @param secrets - The encrypted credential store.
     * @returns The previous receipt when the same account version matches.
     */
    private async replay(
        current: PublicCloudAccountRecord | undefined,
        input: SavePublicCloudAccount,
        credential: string | undefined,
        secrets: PublicCloudCredentialStore,
    ): Promise<PublicCloudAccount | undefined>
    {
        if (!current || current.version !== input.version + 1 ||
            current.name !== input.name || current.provider !== input.provider)
        {
            return undefined;
        }
        if (credential !== undefined && credential !== await secrets.get(current.credentialRef))
        {
            return undefined;
        }
        const { id, name, provider, version }: PublicCloudAccount = current;
        return { id, name, provider, version };
    }
}
