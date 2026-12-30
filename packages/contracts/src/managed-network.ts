import { z } from "zod";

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
