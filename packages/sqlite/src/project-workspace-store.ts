import { EngineStorageRevisionSchema } from "@hitchlet/contracts/admin";
import {
  WorkspaceReferenceSchema,
  ProjectBaseLocationSchema,
  WorkspaceCatalogSchema,
  workspacePlatform,
} from "@hitchlet/contracts/internal";
import type { WorkspaceAdmission } from "@hitchlet/contracts/ticket-admission";
import { z } from "zod";
import type { Storage } from "./index.js";
import type { Statement } from "./protocol.js";

const savedBinding = z
  .object({
    nodeId: z.uuid(),
    runtimeId: z.uuid(),
    directory: ProjectBaseLocationSchema,
    storage: EngineStorageRevisionSchema,
  })
  .strict();

export function reserveProjectWorkspace(
  ticketId: string,
  workspace: WorkspaceAdmission,
): Statement {
  return workspace.retainedStorage
    ? {
        kind: "run",
        sql: "UPDATE project_workspaces SET ticket_id=?,disposition='save' WHERE id=? AND consumer_id=? AND version_id=? AND ticket_id IS NULL AND saved_binding_json IS NOT NULL",
        params: [
          ticketId,
          workspace.id,
          workspace.consumerId,
          workspace.versionId,
        ],
        expectChanges: 1,
      }
    : {
        kind: "run",
        sql: "INSERT INTO project_workspaces(id,consumer_id,version_id,ticket_id,disposition) VALUES(?,?,?,?,'discard')",
        params: [
          workspace.id,
          workspace.consumerId,
          workspace.versionId,
          ticketId,
        ],
        expectChanges: 1,
      };
}

export class SQLiteProjectWorkspaces {
  constructor(private readonly storage: Storage) {}

  async list(
    consumerId: string,
  ): Promise<z.output<typeof WorkspaceCatalogSchema>["saved"]> {
    const rows = await this.storage.all<{
      id: string;
      versionId: string;
      binding: string;
    }>(
      "SELECT id,version_id AS versionId,saved_binding_json AS binding FROM project_workspaces WHERE consumer_id=? AND ticket_id IS NULL ORDER BY id",
      [consumerId],
    );
    return rows.map(({ id, versionId, binding }) => {
      const platform = workspacePlatform(
        savedBinding.parse(JSON.parse(binding)).directory,
      );
      return {
        ...WorkspaceReferenceSchema.parse({ id, versionId }),
        ...(platform === "linux" ? {} : { platform }),
      };
    });
  }

  async restore(
    consumerId: string,
    id: string,
  ): Promise<WorkspaceAdmission | undefined> {
    const row = await this.storage.get<{ versionId: string; binding: string }>(
      "SELECT version_id AS versionId,saved_binding_json AS binding FROM project_workspaces WHERE id=? AND consumer_id=? AND ticket_id IS NULL",
      [id, consumerId],
    );
    if (!row) return undefined;
    const { nodeId, runtimeId, directory, storage } = savedBinding.parse(
      JSON.parse(row.binding),
    );
    return {
      id,
      consumerId,
      versionId: row.versionId,
      bases: { [nodeId]: directory },
      retainedStorage: storage,
      retainedRuntimeId: runtimeId,
    };
  }
}
