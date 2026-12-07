import { validAttestedCapability } from "./attestation.js";

/** Verified provider binding for the Node's current connection. */
interface NodeAdmissionConnection
{
    /** Live Docker Engine identity. */
    readonly engineId: string;
    /** Active, verified connection revision. */
    readonly revisionId: string;
    /** Configured architecture of the registered host. */
    readonly architecture: string;
}

/** Inventory and Capacity facts for an observed-host promotion. */
interface ObservedHostPromotion
{
    /** Node admission state. */
    readonly admission: string;
    /** Runtime health supplied by the latest Node observation. */
    readonly observedHealth: string;
    /** Whether the observation remains inside Capacity's validity window. */
    readonly observationFresh: boolean;
    /** Node's registered backend. */
    readonly backend: string;
    /** Whether the Capacity snapshot contains the Node. */
    readonly nodePresent: boolean;
    /** Persisted capability proof to validate against the current connection. */
    readonly capability: unknown;
    /** Currently verified provider binding, if present. */
    readonly connection: NodeAdmissionConnection | undefined;
    /** Capacity's decision after evaluating the observed, rather than manual, envelope. */
    readonly capacity: Readonly<{
        /** Whether the envelope has any admission blockers. */
        readonly allowed: boolean;
        /** Classification of the available Host evidence. */
        readonly admissionAssurance: string;
    }>;
}

/** Authorizes transitions of a Node's admission mode. */
export class InventoryNodeAdmission
{
    /**
     * Checks whether the Node can use the observed-host capacity envelope.
     * @param facts - Node observation, Provider proof and Capacity decision for the same Node.
     * @returns The connection binding to fence during persistence, or undefined if promotion is unavailable.
     */
    public observedHost(facts: ObservedHostPromotion): NodeAdmissionConnection | undefined
    {
        const { capability, connection, capacity }: ObservedHostPromotion = facts;
        if (facts.admission !== "enabled" || facts.observedHealth !== "healthy" || !facts.observationFresh
            || facts.backend !== "portainer" || !facts.nodePresent || !connection || !validAttestedCapability(capability)
            || capability.engineId !== connection.engineId || capability.connectionRevisionId !== connection.revisionId
            || capability.architecture !== connection.architecture || !Array.isArray(capability.architectures)
            || !capability.architectures.includes(connection.architecture) || !capacity.allowed
            || (capacity.admissionAssurance !== "complete_host" && capacity.admissionAssurance !== "bounded_partial_host"))
        {
            return undefined;
        }
        return connection;
    }
}
