import { hasFixedSshEndpoint, supportsContainerEntrypoint } from "@hitchlet/contracts/internal";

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
    return (
        bootstrap.mechanism === "hitchlet-node-ssh-v1" &&
        bootstrap.contractVersion === "1" &&
        bootstrap.identityReset === true &&
        hasFixedSshEndpoint(recipe.accessProtocols, recipe.ports) &&
        recipe.account === "workspace" &&
        recipe.discovery === "docker-published-port" &&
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
/**
 * Checks the access recipe for Docker delivery.
 * @param protocol - Requested interactive SSH or no published access.
 * @param requirements - Declared bootstrap and group requirements.
 * @param access - Declared access recipe.
 * @returns Whether Docker supports the requested access.
 */
export function supportsDockerImageAccess(protocol: string, requirements: unknown, access: unknown): boolean
{
    if (protocol === "none")
    {
        return supportsContainerEntrypoint(requirements, access);
    }
    if (protocol === "vnc")
    {
        const req: Record<string, unknown> = record(requirements);
        const bootstrap: Record<string, unknown> = record(req.bootstrap);
        const recipe: Record<string, unknown> = record(access);
        return req.containerGroup === undefined &&
            bootstrap.mechanism === "hitchlet-node-vnc-v1" &&
            bootstrap.contractVersion === "1" &&
            bootstrap.identityReset === true &&
            Array.isArray(recipe.accessProtocols) &&
            recipe.accessProtocols.length === 1 && recipe.accessProtocols[0] === "vnc" &&
            Array.isArray(recipe.ports) && recipe.ports.length === 1 && recipe.ports[0] === 5900 &&
            recipe.account === "workspace" && recipe.discovery === "docker-published-port" &&
            recipe.readiness === "rfb-password-authenticated";
    }
    return protocol === "ssh" && supportsNodeSshRecipe(requirements, access);
}
