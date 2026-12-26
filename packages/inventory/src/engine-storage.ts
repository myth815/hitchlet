import {
    EngineStorageRevisionSchema,
    type EngineStorageRevision,
    type EngineStorageUpdate,
} from "@hitchlet/contracts/admin";

/**
 * Selects the current Engine storage while leaving accepted selections intact.
 * @param current - The Engine's current selection.
 * @param change - Requested native storage location.
 * @param newId - Supplies an identity whenever the location changes.
 * @returns The unchanged or newly selected storage revision.
 */
export function reviseEngineStorage(current: EngineStorageRevision | null, change: EngineStorageUpdate,
    newId: () => string): EngineStorageRevision
{
    if (current?.kind === change.kind && current.path === change.path)
    {
        return current;
    }
    return EngineStorageRevisionSchema.parse({ kind: change.kind, path: change.path, revisionId: newId() });
}
