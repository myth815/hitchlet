import { z } from "zod";

/** Cloud platforms managed through the account configuration contract. */
export const PublicCloudProviderIdSchema = z.enum([
  "aws",
  "alibaba",
  "tencent",
  "huawei",
  "azure",
  "google",
  "cloudflare",
]);

/** Stable identifier for a cloud platform. */
export type PublicCloudProviderId = z.infer<typeof PublicCloudProviderIdSchema>;

const credentialKind = z.enum([
  "access-key",
  "azure-service-principal",
  "google-service-account",
  "cloudflare-api-token",
]);

/** Identifies the form and authentication protocol used by a cloud platform. */
export type PublicCloudCredentialKind = z.infer<typeof credentialKind>;

const providerDetails = z.object({
  resourceKind: z.enum(["compute", "edge"]),
  credentialKind,
});

/** Platform classification and credential kind, independent of installed adapters. */
export const publicCloudProviderDetails: Readonly<
  Record<PublicCloudProviderId, z.infer<typeof providerDetails>>
> = {
  aws: { resourceKind: "compute", credentialKind: "access-key" },
  alibaba: { resourceKind: "compute", credentialKind: "access-key" },
  tencent: { resourceKind: "compute", credentialKind: "access-key" },
  huawei: { resourceKind: "compute", credentialKind: "access-key" },
  azure: { resourceKind: "compute", credentialKind: "azure-service-principal" },
  google: { resourceKind: "compute", credentialKind: "google-service-account" },
  cloudflare: { resourceKind: "edge", credentialKind: "cloudflare-api-token" },
};

const text = z.string().trim().min(1).max(120);
const key = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .regex(/^[^\s\x00-\x1f\x7f]+$/);
const guid = z.string().trim().pipe(z.guid());

const accessKey = z.object({ accessKeyId: key, secretAccessKey: key }).strict();

const azurePrincipal = z
  .object({
    subscriptionId: guid,
    tenantId: guid,
    clientId: guid,
    clientSecret: key,
  })
  .strict();

// Accept the downloaded JSON document and project it to the key material that
// an adapter needs. Endpoint fields in an imported file have no authority.
const googleKey = z.object({
  type: z.literal("service_account"),
  client_email: z.email().max(320),
  private_key_id: key.max(256).optional(),
  private_key: z
    .string()
    .max(8192)
    .regex(
      /^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PRIVATE KEY-----\r?\n?$/,
    ),
});

const googleServiceAccount = z
  .object({
    projectId: z
      .string()
      .trim()
      .max(128)
      .regex(/^[a-z0-9][a-z0-9.:-]*$/),
    serviceAccountKey: googleKey,
  })
  .strict();

const cloudflareToken = z
  .object({
    accountId: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{32}$/),
    apiToken: key,
  })
  .strict();

const save = z.object({
  name: text,
  version: z.number().int().nonnegative().safe(),
});

/** Version zero creates an account. An update may retain the platform's existing credentials. */
export const SavePublicCloudAccountSchema = z
  .discriminatedUnion("provider", [
    save
      .extend({ provider: z.literal("aws"), credentials: accessKey.optional() })
      .strict(),
    save
      .extend({
        provider: z.literal("alibaba"),
        credentials: accessKey.optional(),
      })
      .strict(),
    save
      .extend({
        provider: z.literal("tencent"),
        credentials: accessKey.optional(),
      })
      .strict(),
    save
      .extend({
        provider: z.literal("huawei"),
        credentials: accessKey.optional(),
      })
      .strict(),
    save
      .extend({
        provider: z.literal("azure"),
        credentials: azurePrincipal.optional(),
      })
      .strict(),
    save
      .extend({
        provider: z.literal("google"),
        credentials: googleServiceAccount.optional(),
      })
      .strict(),
    save
      .extend({
        provider: z.literal("cloudflare"),
        credentials: cloudflareToken.optional(),
      })
      .strict(),
  ])
  .refine((input) => input.version > 0 || input.credentials !== undefined);

/** Administrator input for creating or updating a platform account. */
export type SavePublicCloudAccount = z.infer<
  typeof SavePublicCloudAccountSchema
>;

/** Credential shape received by a platform's Controller adapter. */
export type PublicCloudCredentialsFor<Provider extends PublicCloudProviderId> =
  NonNullable<
    Extract<SavePublicCloudAccount, { provider: Provider }>["credentials"]
  >;

/** Account verification boundary for a platform adapter. */
export interface IPublicCloudProvider<Provider extends PublicCloudProviderId> {
  /** Platform handled by this adapter. */
  readonly id: Provider;

  /**
   * Confirms the supplied identity using a read-only account API.
   * @param credentials - Authentication and resource scope for this platform.
   * @returns A promise resolved once the account has been verified.
   */
  verifyCredentials(
    credentials: PublicCloudCredentialsFor<Provider>,
  ): Promise<void>;
}

/** Adapters installed on the Controller, each bound to its platform's credential shape. */
export type PublicCloudProviderRegistry = {
  readonly [Provider in PublicCloudProviderId]?: IPublicCloudProvider<Provider>;
};

/** Configuration visible to administrators. */
export const PublicCloudAccountSchema = z
  .object({
    id: z.uuid(),
    name: text,
    provider: PublicCloudProviderIdSchema,
    version: z.number().int().positive(),
  })
  .strict();

/** The administrator's view of a cloud account. */
export type PublicCloudAccount = z.infer<typeof PublicCloudAccountSchema>;

/** Cloud configuration and currently installed provider adapters. */
export const PublicCloudAccountsViewSchema = z
  .object({
    accounts: PublicCloudAccountSchema.array(),
    providers: providerDetails
      .extend({ id: PublicCloudProviderIdSchema, available: z.boolean() })
      .strict()
      .array(),
    credentialsAvailable: z.boolean(),
  })
  .strict();

/** The account list shown in the cloud management tab. */
export type PublicCloudAccountsView = z.infer<
  typeof PublicCloudAccountsViewSchema
>;
