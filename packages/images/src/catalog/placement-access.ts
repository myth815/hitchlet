import { hasFixedSshEndpoint, tartGuestAccountSchema } from "@hitchlet/contracts/internal";
import type {
    AcceptedTicketApplication,
    PlacementArtifactFacts,
    PlacementCandidateFacts,
} from "@hitchlet/contracts/ticket-admission";
import { supportsDockerImageAccess } from "./docker-recipe.js";

/**
 * Checks a published image's access recipe against the installed runtime.
 * @param candidate - The candidate's registered provider and selected runtime mode.
 * @param contract - The normalized environment kind and requested access.
 * @param artifact - The selected image requirements and recipe.
 * @returns Whether the installed runtime supports the requested access.
 */
export function supportsPlacementArtifactAccess(
    candidate: Pick<PlacementCandidateFacts, "provider" | "executionMode">,
    contract: Pick<AcceptedTicketApplication, "kind" | "access">,
    artifact: Pick<PlacementArtifactFacts, "requirements" | "accessRecipe">,
): boolean
{
    const { accessRecipe, requirements }: Pick<PlacementArtifactFacts, "requirements" | "accessRecipe"> = artifact;
    const protocols: unknown = accessRecipe.accessProtocols;
    if (!Array.isArray(protocols) || !protocols.every(isNonemptyProtocol))
    {
        throw new Error("Invalid artifact protocols");
    }
    if (candidate.provider === "tart" && contract.kind === "vm")
    {
        // Historic Tart catalog rows omitted their fixed port.
        const ports: unknown = accessRecipe.ports === undefined ? [22] : accessRecipe.ports;
        if (!hasFixedSshEndpoint(protocols, ports) ||
            (typeof accessRecipe.account === "string" && !tartGuestAccountSchema.safeParse(accessRecipe.account).success))
        {
            return false;
        }
    }
    const protocol: AcceptedTicketApplication["access"]["protocol"] = contract.access.protocol;
    if (candidate.executionMode === "docker")
    {
        return supportsDockerImageAccess(protocol, requirements, accessRecipe);
    }
    return protocol !== "none" && protocol !== "vnc" && protocols.includes(protocol);
}

/**
 * Checks a member of the stored access protocol list.
 * @param value - A candidate protocol declared by the image.
 * @returns Whether the field contains a nonempty string.
 */
function isNonemptyProtocol(value: unknown): value is string
{
    return typeof value === "string" && value.length > 0;
}
