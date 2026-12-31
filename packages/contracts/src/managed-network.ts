import { z } from "zod";

/** A service already listening inside the workspace. No host publication. */
export const ProjectServiceSchema = z
  .object({
    protocol: z.enum(["http", "https", "tcp", "udp"]),
    port: z.number().int().min(1).max(65535),
    alias: z
      .string()
      .regex(/^(?!w-)[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
      .optional(),
  })
  .strict();
export const ProjectServicesSchema = z
  .array(ProjectServiceSchema)
  .min(1)
  .max(32)
  .refine(
    (entries) =>
      new Set(entries.map((e) => e.protocol + ":" + e.port)).size ===
      entries.length,
    { message: "Declare each service protocol and port once" },
  );
export type ProjectService = z.output<typeof ProjectServiceSchema>;
export const ProjectDirectorySchema = z
  .object({
    members: z.array(
      z
        .object({
          hostname: z.hostname(),
          /** This device received the current member and resolved its names. Application startup is independent. */
          deviceAccess: z.enum(["pending", "confirmed"]).optional(),
          own: z.boolean(),
          services: z.array(
            ProjectServiceSchema.extend({
              aliasConflict: z.literal(true).optional(),
            }),
          ),
        })
        .strict(),
    ),
    developer: z.enum(["unconfigured", "pending", "assigned"]),
  })
  .strict();
export type ProjectDirectory = z.output<typeof ProjectDirectorySchema>;

export const ManagedNetworkLifetimeSchema = z.enum([
  "while_in_use",
  "persistent",
]);
export const ManagedNetworkSelectionSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("new"),
      name: z.string().trim().min(1).max(120),
      lifetime: ManagedNetworkLifetimeSchema,
    })
    .strict(),
  z.object({ mode: z.literal("join"), networkId: z.uuid() }).strict(),
]);
export const EnvironmentNetworkSelectionSchema = z.union([
  z.object({ profileId: z.uuid() }).strict(),
  ManagedNetworkSelectionSchema,
]);

export const ManagedNetworkReferenceSchema = z
  .object({
    networkId: z.uuid(),
  })
  .strict();

export const ManagedNetworkViewSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    lifetime: ManagedNetworkLifetimeSchema,
    shareable: z.literal(true).optional(),
    containerOnly: z.literal(true).optional(),
    directory: ProjectDirectorySchema.optional(),
    state: z.enum(["open", "closing", "closed"]),
  })
  .strict();

export type ManagedNetworkLifetime = z.output<
  typeof ManagedNetworkLifetimeSchema
>;
export type ManagedNetworkSelection = z.output<
  typeof ManagedNetworkSelectionSchema
>;
export type ManagedNetworkView = z.output<typeof ManagedNetworkViewSchema>;

export const ClosedManagedNetworkSchema = z
  .object({ networkId: z.uuid(), state: z.literal("closed") })
  .strict();
