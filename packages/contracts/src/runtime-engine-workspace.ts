import { z } from "zod";
import {
  EngineStorageBackingSchema,
  EngineStorageLocationSchema,
  EngineStorageRevisionSchema,
} from "./engine-storage.js";

export const boundEngineStorageSchema = EngineStorageRevisionSchema.extend({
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
const overlayPath = z
  .string()
  .startsWith("/")
  .refine(
    (path) =>
      !/[:,\\\u0000\r\n]/u.test(path) &&
      !path.split("/").some((part) => part === "." || part === ".."),
  );

const projectVersion = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const tartProjectBaseSchema = z
  .object({
    kind: z.literal("tart-raw"),
    version: projectVersion,
    file: z.string().startsWith("/"),
    volumeId: z.uuid(),
  })
  .strict();
export const hyperVProjectBaseSchema = z
  .object({
    kind: z.literal("hyperv-vhdx"),
    version: projectVersion,
    volumeId: z.uuid(),
  })
  .strict();
const dockerProjectBaseSchema = z
  .object({
    version: projectVersion,
    directory: overlayPath,
  })
  .strict();

export const engineProjectDiskSchema = z
  .object({
    id: z.uuid(),
    consumerId: z.uuid(),
    base: z.union([
      dockerProjectBaseSchema,
      tartProjectBaseSchema,
      hyperVProjectBaseSchema,
    ]),
    source: z.enum(["new", "saved"]),
    disposition: z.enum(["save", "discard"]),
  })
  .strict();
export const tartProjectDiskSchema = engineProjectDiskSchema.extend({
  base: tartProjectBaseSchema,
});
export const hyperVProjectDiskSchema = engineProjectDiskSchema.extend({
  base: hyperVProjectBaseSchema,
});
export const projectDispositionSchema =
  engineProjectDiskSchema.shape.disposition;
export type EngineProjectDisk = z.infer<typeof engineProjectDiskSchema>;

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
        storage: boundEngineStorageSchema,
        owner: engineWorkspaceOwnerSchema,
        project: engineProjectDiskSchema.optional(),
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

/** Paths and mount options owned by the Docker Engine workspace adapter. */
export function dockerProjectWorkspace(
  root: string,
  runtimeId: string,
  name: string,
  project: EngineProjectDisk,
) {
  if (!("directory" in project.base))
    throw new Error("Docker workspace requires a staged directory");
  const allocation = engineWorkspaceDirectory(root, runtimeId, name).slice(
    0,
    -"/data".length,
  );
  const runtime = allocation.slice(0, -(name.length + 1));
  const retained = runtime + "/.projects/" + project.id;
  const upper = overlayPath.parse(retained + "/upper");
  const work = overlayPath.parse(allocation + "/work");
  return {
    retained,
    upper,
    work,
    options: {
      type: "overlay",
      device: "overlay",
      o:
        "lowerdir=" +
        overlayPath.parse(project.base.directory) +
        ",upperdir=" +
        upper +
        ",workdir=" +
        work,
    },
  };
}
