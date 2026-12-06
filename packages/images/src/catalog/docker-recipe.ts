/**
 * Checks the interactive Docker bootstrap and readiness contract.
 * @param requirements - Declared bootstrap requirements of the image.
 * @param access - Declared access recipe of the image.
 * @returns Whether the image uses the supported Node SSH recipe.
 */
export function supportsNodeSshRecipe(
    requirements: unknown,
    access: unknown,
): boolean
{
    const req: Record<string, unknown> = record(requirements);
    const bootstrap: Record<string, unknown> = record(req.bootstrap);
    const recipe: Record<string, unknown> = record(access);
    const protocols: unknown = recipe.accessProtocols;
    const ports: unknown = recipe.ports;
    return (
        bootstrap.mechanism === "hitchlet-node-ssh-v1" &&
        bootstrap.contractVersion === "1" &&
        bootstrap.identityReset === true &&
        Array.isArray(protocols) &&
        protocols.length === 1 &&
        protocols[0] === "ssh" &&
        Array.isArray(ports) &&
        ports.length === 1 &&
        ports[0] === 22 &&
        recipe.account === "workspace" &&
        recipe.discovery === "portainer-published-port" &&
        recipe.readiness === "ssh-public-key-authenticated-fingerprint"
    );
}

/**
 * Reads fields from an object supplied by an image declaration.
 * @param value - Candidate object from a declaration.
 * @returns Its fields or an empty record when it is absent or invalid.
 */
function record(value: unknown): Record<string, unknown>
{
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}
