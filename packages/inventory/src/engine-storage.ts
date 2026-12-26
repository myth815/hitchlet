import {
    EngineStorageRevisionSchema,
    type EngineStorageRevision,
    type VerifiedEngineStorageUpdate,
} from "@hitchlet/contracts/admin";

/**
 * Selects the current Engine storage while leaving accepted selections intact.
 * @param current - The Engine's current selection.
 * @param change - Requested native storage location.
 * @param newId - Supplies an identity whenever the location changes.
 * @returns The unchanged or newly selected storage revision.
 */
export function reviseEngineStorage(current: EngineStorageRevision | null, change: VerifiedEngineStorageUpdate,
    newId: () => string): EngineStorageRevision
{
    if (current?.kind === change.kind && current.path === change.path && current.backingId === change.backingId)
    {
        return current;
    }
    const { kind, path, backingId }: Omit<VerifiedEngineStorageUpdate, "expectedRevisionId"> = change;
    return EngineStorageRevisionSchema.parse({ kind, path, backingId, revisionId: newId() });
}
