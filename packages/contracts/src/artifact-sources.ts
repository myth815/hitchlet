import { z } from "zod";
import { ToolPackActivationSchema } from "./tool-pack-activation.js";

export {
  ToolPackActivationSchema,
  type ToolPackActivation,
} from "./tool-pack-activation.js";

/** Identifier of the controller's single configurable release registry. */
export const defaultArtifactSourceId = "registry";
export const ghcrOrigin = "https://ghcr.io";

/** Supported OCI publishing and registration categories. */
export const ArtifactKindSchema = z.enum([
  "docker-image",
  "tool-pack",
  "vm-template",
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

/** A registry address without embedded credentials or repository paths. */
const RegistryOriginSchema = z
  .url()
  .refine((value: string): boolean => {
    const parsed: URL = new URL(value);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.origin === value.replace(/\/$/u, "")
    );
  })
  .transform((value: string): string => new URL(value).origin);

/** Source identity used by administrative routes and the catalogue. */
export const ArtifactSourceIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/u);

/** An immutable digest supported by the OCI catalogue. */
export const OciDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

/** Administrative source metadata. Secret material is never returned. */
export const ArtifactSourceSchema = z
  .object({
    id: ArtifactSourceIdSchema,
    name: z.string().trim().min(1).max(100),
    origin: RegistryOriginSchema,
    cacheOrigin: RegistryOriginSchema.nullable(),
    version: z.number().int().nonnegative(),
    hasCredential: z.boolean(),
  })
  .strict();
export type ArtifactSource = z.infer<typeof ArtifactSourceSchema>;

/** Write-only credentials scoped to the configured OCI origin. */
export const ArtifactRegistryCredentialSchema = z
  .object({
    username: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^:\r\n\0]+$/u),
    password: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^[^\r\n\0]+$/u),
  })
  .strict();
export type ArtifactRegistryCredential = z.infer<
  typeof ArtifactRegistryCredentialSchema
>;

/** Versioned source update and optional credential replacement or clearing. */
export const SaveArtifactSourceSchema = ArtifactSourceSchema.pick({
  origin: true,
  version: true,
})
  .extend({
    origin: RegistryOriginSchema.refine((origin: string): boolean => {
      const address: URL = new URL(origin);
      return (
        address.protocol === "https:" ||
        ["127.0.0.1", "[::1]", "localhost"].includes(address.hostname)
      );
    }),
    credential: ArtifactRegistryCredentialSchema.nullable().optional(),
  })
  .strict();
export type SaveArtifactSource = z.infer<typeof SaveArtifactSourceSchema>;

/** A repository path within a configured origin. */
export const ArtifactRepositorySchema = z
  .string()
  .max(255)
  .regex(
    /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/u,
  );
/** A human release tag accepted by OCI Distribution. */
export const ArtifactTagSchema = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u);

export const ToolPackOciSourceSchema = z
  .object({
    repository: ArtifactRepositorySchema,
    manifestDigest: OciDigestSchema,
  })
  .strict();
export type ToolPackOciSource = z.infer<typeof ToolPackOciSourceSchema>;

/** User-authored tool declaration. All transport metadata is generated. */
export const ToolPackDeclarationSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    version: z.string().trim().min(1).max(100),
    architecture: z.enum(["amd64", "arm64"]),
    os: z.enum(["linux", "darwin", "windows"]).optional(),
    description: z.string().max(1600).optional(),
    writable: z.boolean().optional(),
    activation: ToolPackActivationSchema.optional(),
    revision: z.number().int().min(1).max(999999).optional(),
  })
  .strict();

/** Publishing input for a portable disk or a prepared VM template. */
export const PublishArtifactSchema = z
  .object({
    kind: z.enum(["tool-pack", "vm-template"]),
    repository: ArtifactRepositorySchema,
    tag: ArtifactTagSchema,
    fileName: z
      .string()
      .max(180)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u),
    declaration: ToolPackDeclarationSchema,
  })
  .strict()
  .refine(
    (value): boolean =>
      value.kind === "tool-pack"
        ? /\.(ext4|vhdx|dmg)$/iu.test(value.fileName)
        : /\.(vhdx|vhd|qcow2|raw|img)$/iu.test(value.fileName) ||
          (/\.tar(?:\.gz)?$/iu.test(value.fileName) &&
            value.declaration.architecture === "amd64" &&
            (value.declaration.os === "linux" ||
              value.declaration.os === "windows")),
    { path: ["fileName"] },
  )
  .refine(
    (value) =>
      value.kind !== "tool-pack" ||
      !/\.ext4$/iu.test(value.fileName) ||
      value.declaration.os === undefined ||
      value.declaration.os === "linux",
    { path: ["declaration", "os"] },
  )
  .refine(
    (value) =>
      /\.ext4$/iu.test(value.fileName) || value.declaration.os !== undefined,
    {
      path: ["declaration", "os"],
      message: "Select the target operating system",
    },
  );
export type PublishArtifact = z.infer<typeof PublishArtifactSchema>;

export const VmTemplateDownloadSchema = z
  .object({ repository: ArtifactRepositorySchema, digest: OciDigestSchema })
  .strict();
export type VmTemplateDownload = z.infer<typeof VmTemplateDownloadSchema>;

/** Verified and immutable source catalogue entry. */
export const SourceArtifactSchema = z
  .object({
    sourceId: ArtifactSourceIdSchema,
    repository: ArtifactRepositorySchema,
    kind: ArtifactKindSchema,
    reference: z.union([OciDigestSchema, ArtifactTagSchema]),
    digest: OciDigestSchema,
    mediaType: z.string().min(1),
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict();
export type SourceArtifact = z.infer<typeof SourceArtifactSchema>;

/** Human-readable details captured while verifying a registry artifact. */
export const ArtifactDisplayMetadataSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    version: z.string().trim().min(1).max(128).optional(),
    architectures: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,31}$/u))
      .max(32)
      .optional(),
    platforms: z
      .array(
        z
          .object({
            os: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,31}$/u),
            architecture: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,31}$/u),
          })
          .strict(),
      )
      .max(32)
      .optional(),
    description: z.string().trim().min(1).max(1600).optional(),
  })
  .strict();
export type ArtifactDisplayMetadata = z.infer<
  typeof ArtifactDisplayMetadataSchema
>;

/** Catalogue projection with display details from the remote manifest. */
export const ListedSourceArtifactSchema = SourceArtifactSchema.extend({
  metadata: ArtifactDisplayMetadataSchema.optional(),
  /** Present only for a VM manifest with a single downloadable payload. */
  templateFileName: PublishArtifactSchema.shape.fileName.optional(),
  /** Windows/amd64 VHDX payload for a pinned tool manifest. */
  windowsToolDiskDigest: OciDigestSchema.optional(),
});
export type ListedSourceArtifact = z.infer<typeof ListedSourceArtifactSchema>;

/** Configured release registry and its currently advertised versions. */
export const ArtifactSourceCatalogueSchema = z
  .object({
    sources: z.array(ArtifactSourceSchema),
    artifacts: z.array(SourceArtifactSchema),
  })
  .strict();
export type ArtifactSourceCatalogue = z.infer<
  typeof ArtifactSourceCatalogueSchema
>;
export const ArtifactSourceDisplayCatalogueSchema =
  ArtifactSourceCatalogueSchema.extend({
    artifacts: z.array(ListedSourceArtifactSchema),
  });
export type ArtifactSourceDisplayCatalogue = z.infer<
  typeof ArtifactSourceDisplayCatalogueSchema
>;

/** Registry API availability results for the original source and private cache. */
export const ArtifactSourceCheckSchema = z
  .object({
    origin: z.boolean(),
    cache: z.boolean().nullable(),
  })
  .strict();
