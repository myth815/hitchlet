/** Pluggable secret operations used by identity and access workflows. */
export interface SecretStore
{
    /**
     * Stores secret material and returns its stable reference.
     * @param value - Secret material to persist.
     * @returns Stable opaque reference for the stored secret.
     */
    put(value: string): Promise<string>;
    /**
     * Reads secret material from its stable reference.
     * @param reference - Stable opaque reference previously returned by put.
     * @returns Secret material associated with the reference.
     */
    get(reference: string): Promise<string>;
    /**
     * Reads an existing reference or creates its value exactly once.
     * @param reference - Stable opaque reference to read or create.
     * @param create - Synchronous callback that creates the secret when absent.
     * @returns The existing or newly created secret material.
     */
    getOrCreate(
        reference: string,
        create: () => string,
    ): Promise<string>;
    /**
     * Removes the selected reference and incomplete staging files.
     * @param reference - Stable opaque reference to remove.
     */
    remove(reference: string): Promise<void>;
}
