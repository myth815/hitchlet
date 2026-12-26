import { z } from "zod";
import { OciDigestSchema } from "./artifact-sources.js";

export const WorkspaceSelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("new"), versionId: OciDigestSchema }).strict(),
  z.object({ mode: z.literal("restore"), workspaceId: z.uuid() }).strict(),
]);

export const WorkspaceReferenceSchema = z
  .object({
    id: z.uuid(),
    versionId: OciDigestSchema,
  })
  .strict();

/** Which published image platforms can consume this project disk. */
export const WorkspacePlatformSchema = z.enum(["linux", "windows", "macos"]);
export type WorkspacePlatform = z.infer<typeof WorkspacePlatformSchema>;

/** Private catalog descriptions of the staged native format on one Engine. */
export const ProjectBaseLocationSchema = z.union([
  z.string().startsWith("/"),
  z
    .object({
      kind: z.literal("tart-raw"),
      file: z.string().startsWith("/"),
      volumeId: z.uuid(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("hyperv-vhdx"),
      volumeId: z.uuid(),
    })
    .strict(),
]);
export type ProjectBaseLocation = z.infer<typeof ProjectBaseLocationSchema>;

export function workspacePlatform(
  base: ProjectBaseLocation,
): WorkspacePlatform {
  return typeof base === "string"
    ? "linux"
    : base.kind === "tart-raw"
      ? "macos"
      : "windows";
}

export const WorkspaceCatalogSchema = z
  .object({
    templates: z.array(
      z
        .object({
          versionId: OciDigestSchema,
          name: z.string(),
          platforms: z.array(WorkspacePlatformSchema).optional(),
        })
        .strict(),
    ),
    saved: z.array(
      WorkspaceReferenceSchema.extend({
        platform: WorkspacePlatformSchema.optional(),
      }),
    ),
  })
  .strict();

export type WorkspaceSelection = z.infer<typeof WorkspaceSelectionSchema>;
export type WorkspaceReference = z.infer<typeof WorkspaceReferenceSchema>;
export type WorkspaceDisposition = "save" | "discard";
