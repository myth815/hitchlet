import type { DirectDockerEvidence } from "@hitchlet/contracts/admin";
import type { HyperVRuntimeFacts, TartRuntimeFacts } from "@hitchlet/contracts/internal";

/** Frozen revision facts passed to one authenticated runtime probe. */
export interface RuntimeFactsRequest
{
    /** Controller installation owning the probe. */
    readonly installationId: string;
    /** Runtime identity whose credentials are used. */
    readonly runtimeIdentityId: string;
    /** Immutable provider connection revision. */
    readonly connectionRevisionId: string;
    /** Controller node identity presented to the runtime agent. */
    readonly nodeId: string;
    /** Stored node configuration containing the runtime profile. */
    readonly config: Readonly<Record<string, unknown>>;
    /** One host-owned location selected for verification by the administrator. */
    readonly storagePath?: string;
}

/**
 * Reads current authenticated Tart runtime facts for one revision.
 * @param input - Frozen revision identity and runtime configuration.
 * @returns Current authenticated Tart runtime facts.
 */
export type TartFactsForRevision = (input: RuntimeFactsRequest) => Promise<TartRuntimeFacts>;

/**
 * Reads current authenticated Hyper-V runtime facts for one revision.
 * @param input - Frozen revision identity and runtime configuration.
 * @returns Current authenticated Hyper-V runtime facts.
 */
export type HyperVFactsForRevision = (input: RuntimeFactsRequest) => Promise<HyperVRuntimeFacts>;

/**
 * Probes one verified direct Docker Engine connection revision.
 * @param revisionId - Verified immutable connection revision.
 * @returns Current authenticated direct Docker Engine evidence.
 */
export type DockerFactsForRevision = (revisionId: string) => Promise<DirectDockerEvidence>;
