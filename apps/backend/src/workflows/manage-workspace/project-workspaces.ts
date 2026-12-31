import { OciDigestSchema } from "@hitchlet/contracts";
import {
  ProjectBaseLocationSchema,
  WorkspaceCatalogSchema,
  workspacePlatform,
  type WorkspaceSelection,
} from "@hitchlet/contracts/internal";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { WorkspaceAdmission } from "@hitchlet/contracts/ticket-admission";
import { z } from "zod";

export const WorkspaceTemplatesSchema = z
  .array(
    z
      .object({
        versionId: OciDigestSchema,
        name: z.string().trim().min(1).max(150),
        consumerIds: z.union([z.literal("all"), z.array(z.uuid()).min(1)]),
        nodes: z.record(z.uuid(), ProjectBaseLocationSchema),
      })
      .strict(),
  )
  .refine(
    (templates) =>
      new Set(templates.map((template) => template.versionId)).size ===
        templates.length &&
      templates.every((template) => Object.keys(template.nodes).length !== 0),
  );

interface ProjectWorkspaceStore {
  list(
    consumerId: string,
  ): Promise<z.output<typeof WorkspaceCatalogSchema>["saved"]>;
  restore(
    consumerId: string,
    id: string,
  ): Promise<WorkspaceAdmission | undefined>;
}

/** Resolves a consumer's catalog and its stable native work disk for Ticket admission. */
export class ProjectWorkspaces {
  constructor(
    private readonly store: ProjectWorkspaceStore,
    private readonly templates: z.output<typeof WorkspaceTemplatesSchema>,
  ) {}

  async catalog(consumerId: string, nodeIds: "all" | readonly string[]) {
    const accepts = (nodeId: string) =>
      nodeIds === "all" || nodeIds.includes(nodeId);
    const templates = this.allowed(consumerId)
      .filter(({ nodes }) => Object.keys(nodes).some(accepts))
      .map(({ versionId, name, nodes }) => ({
        versionId,
        name,
        platforms: [
          ...new Set(
            Object.entries(nodes)
              .filter(([id]) => accepts(id))
              .map(([, base]) => workspacePlatform(base)),
          ),
        ],
      }));
    return { templates, saved: await this.store.list(consumerId) };
  }

  async select(
    consumerId: string,
    selection: WorkspaceSelection,
    id: () => string,
  ): Promise<WorkspaceAdmission> {
    if (selection.mode === "restore") {
      const saved = await this.store.restore(consumerId, selection.workspaceId);
      if (saved) return saved;
      throw new ApplicationError("not_found");
    }
    const selected = this.allowed(consumerId).find(
      ({ versionId }) => versionId === selection.versionId,
    );
    if (!selected) throw new ApplicationError("not_found");
    return {
      id: id(),
      consumerId,
      versionId: selected.versionId,
      bases: selected.nodes,
    };
  }

  private allowed(consumerId: string) {
    return this.templates.filter(
      ({ consumerIds }) =>
        consumerIds === "all" || consumerIds.includes(consumerId),
    );
  }
}
