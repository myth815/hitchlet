import type { HostEngineBinding } from "@hitchlet/contracts/admin";

/** Persisted facts for an engine connection currently owned by an Inventory node. */
export interface EngineConnectionFacts
{
    /** Backend identifier stored on the registered node. */
    readonly backendKind: string;
    /** Active connection revision already matched to that node's runtime identity. */
    readonly connectionRevisionId: string | null;
    /** Native identity recovered through the same active revision. */
    readonly engineId: string | null;
    /** Current binding evidence identifies the engine version, transport and measured distribution. */
    readonly providerEvidence?: unknown;
}

/** Describes the current management binding of a registered host engine. */
export class HostEngine
{
    /**
     * Holds the engine category and management binding together.
     * @param current - Precisely typed engine domain and its management binding.
     */
    private constructor(private readonly current: HostEngineBinding)
    {}

    /**
     * Reconstitutes a known engine from its authoritative Inventory facts.
     * @param facts - Provider and management binding from the registered node.
     * @returns A Docker or virtual machine engine for a known runtime.
     * @remarks Discovery or a detected executable alone supplies no Inventory binding.
     */
    public static fromBinding(facts: EngineConnectionFacts): HostEngine | undefined
    {
        const connection: HostEngineBinding["connection"] = facts.connectionRevisionId && facts.engineId
            ? "verified"
            : "unverified";
        switch (facts.backendKind)
        {
            case "docker":
            {
                const evidence: object | undefined = facts.providerEvidence && typeof facts.providerEvidence === "object"
                    ? facts.providerEvidence
                    : undefined;
                const version: string | undefined = evidence && "dockerVersion" in evidence && typeof evidence.dockerVersion === "string"
                    ? evidence.dockerVersion.trim()
                    : undefined;
                const distribution: "Colima" | "Docker Desktop" | undefined = evidence && "distribution" in evidence
                    && (evidence.distribution === "Colima" || evidence.distribution === "Docker Desktop")
                    ? evidence.distribution
                    : undefined;
                return new HostEngine({
                    kind: "docker-engine",
                    provider: evidence && "transport" in evidence && evidence.transport === "ssh"
                        ? "docker"
                        : "docker",
                    connection,
                    ...(connection === "verified" && version && version.length <= 160 ? { version } : {}),
                    ...(connection === "verified" && distribution ? { distribution } : {}),
                });
            }
            case "tart":
            case "hyperv":
                return new HostEngine({
                    kind: "virtual-machine-engine",
                    provider: facts.backendKind,
                    connection,
                });
            default:
                return undefined;
        }
    }

    /**
     * Supplies the engine facts to Inventory consumers.
     * @returns A copy of the typed engine view.
     * @remarks Placement and admission remain separate facts owned by Inventory and Capacity.
     */
    public describe(): HostEngineBinding
    {
        return { ...this.current };
    }
}

/**
 * Projects the readable part of a generated engine name for operators.
 * @param name - Name stored in Inventory.
 * @returns The engine label without its generated identity suffix.
 */
export function engineDisplayName(name: string): string
{
    return name.replace(/\s*·\s*[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, "");
}
