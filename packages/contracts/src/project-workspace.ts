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

export const WorkspaceCatalogSchema = z
  .object({
    templates: z.array(
      z.object({ versionId: OciDigestSchema, name: z.string() }).strict(),
    ),
    saved: z.array(WorkspaceReferenceSchema),
  })
  .strict();

export type WorkspaceSelection = z.infer<typeof WorkspaceSelectionSchema>;
export type WorkspaceReference = z.infer<typeof WorkspaceReferenceSchema>;
export type WorkspaceDisposition = "save" | "discard";
