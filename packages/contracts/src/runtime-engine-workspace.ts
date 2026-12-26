import { z } from "zod";
import {
  EngineStorageBackingSchema,
  EngineStorageLocationSchema,
  EngineStorageRevisionSchema,
} from "./engine-storage.js";

const boundEngineStorage = EngineStorageRevisionSchema.extend({
  backingId: EngineStorageBackingSchema.shape.backingId,
});
const identity = {
  requestId: z.uuid(),
  installationId: z.string().regex(/^[a-zA-Z0-9-]{1,128}$/u),
  runtimeIdentityId: z.string().regex(/^[a-zA-Z0-9-]{1,128}$/u),
  nativeEngineId: z.string().min(1).max(200),
};
export const engineWorkspaceOwnerSchema = z
  .object({
    name: z
      .string()
      .regex(/^hitchlet-[a-z0-9-]+-(?:workspace|gateway-state)$/u),
    allocationId: z.string().min(1).max(200),
    generation: z.number().int().positive(),
    contractHash: z.string().min(1).max(200),
  })
  .strict();
export const runtimeEngineWorkspaceRequestSchema = z.discriminatedUnion(
  "action",
  [
    z
      .object({
        ...identity,
        action: z.literal("probe"),
        location: EngineStorageLocationSchema,
      })
      .strict(),
    z
      .object({
        ...identity,
        action: z.enum(["inspect", "prepare", "remove"]),
        storage: boundEngineStorage,
        owner: engineWorkspaceOwnerSchema,
      })
      .strict(),
  ],
);
export const runtimeEngineWorkspaceResultSchema = z.discriminatedUnion(
  "action",
  [
    z
      .object({
        ...identity,
        action: z.literal("probe"),
        location: EngineStorageBackingSchema,
        availableMiB: z.number().int().nonnegative(),
      })
      .strict(),
    z
      .object({
        ...identity,
        action: z.enum(["inspect", "prepare", "remove"]),
        backingId: EngineStorageBackingSchema.shape.backingId,
        name: engineWorkspaceOwnerSchema.shape.name,
        present: z.boolean(),
      })
      .strict(),
  ],
);
export type RuntimeEngineWorkspaceRequest = z.infer<
  typeof runtimeEngineWorkspaceRequestSchema
>;
export type RuntimeEngineWorkspaceResult = z.infer<
  typeof runtimeEngineWorkspaceResultSchema
>;

/** The named Docker volume mounts only the data leaf of its allocated directory. */
export function engineWorkspaceDirectory(
  root: string,
  runtimeId: string,
  name: string,
): string {
  return (
    root.replace(/\/+$/u, "") +
    "/.hitchlet-engine-workspaces/" +
    runtimeId +
    "/" +
    name +
    "/data"
  );
}
