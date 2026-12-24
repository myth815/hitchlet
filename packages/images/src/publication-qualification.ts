import { validAttestedCapability } from "@hitchlet/inventory";

/** Current validation and provider facts used to qualify one artifact proof. */
export type ImagePublicationCandidate = Readonly<{
  /** Persistent qualification state. */
  state: string;
  /** Qualification test outcome. */
  testOutcome: string;
  /** Resource cleanup outcome. */
  cleanupStatus: string;
  /** Persisted report identifier, if one exists. */
  reportId: string | null;
  /** Qualification evidence expiry in epoch milliseconds. */
  evidenceExpiresAtMs: number | null;
  /** Current execution mode selected by the node. */
  executionMode: string;
  /** Whether the current Provider connection remains enabled. */
  providerEnabled: boolean;
  /** Current status of the network profile. */
  networkStatus: string;
  /** Current node admission state. */
  nodeAdmission: string;
  /** Whether a referenced storage grant has been revoked. */
  storageGrantRevoked: boolean;
  /** Whether the current network grant has been revoked. */
  networkGrantRevoked: boolean;
  /** Frozen validation contract. */
  contract: Readonly<Record<string, unknown>>;
  /** Artifact facts currently registered in the image catalog. */
  artifact: Readonly<Record<string, unknown>>;
  /** Manifest currently registered for the version. */
  versionManifest: Readonly<Record<string, unknown>>;
  /** Test and cleanup evidence captured by validation. */
  checks: Readonly<Record<string, unknown>>;
  /** Current node capability record. */
  currentCapabilities: Readonly<Record<string, unknown>>;
  /** Current node runtime configuration. */
  currentConfig: Readonly<Record<string, unknown>>;
  /** Current Provider evidence bound to the connection revision. */
  currentProviderEvidence: Readonly<Record<string, unknown>>;
  /** Current Provider connection revision. */
  currentConnectionRevisionId: string;
  /** Current network profile revision. */
  currentNetworkRevisionId: string;
  /** Current platform deny revision. */
  currentPlatformDenyRevisionId: string;
}>;

/** Live provider target needed to prove one qualified artifact before commit. */
export type ImagePublicationProofTarget = Readonly<{
  /** Provider kind used for the proof. */
  backendKind: string;
  /** Provider management endpoint. */
  endpointUrl: string;
  /** Provider environment identifier. */
  environmentId: string;
  /** Reference to the credential version used for the read. */
  secretVersionRef: string;
  /** Expected provider identity and version facts. */
  expected: Record<string, unknown>;
  /** Hitchlet installation identity. */
  installationId: string;
  /** Hitchlet node identity. */
  nodeId: string;
  /** Runtime identity attached to the node. */
  runtimeIdentityId: string;
  /** Provider-native namespace identity. */
  nativeRuntimeNamespaceId: string;
  /** Connection revision used by validation. */
  connectionRevisionId: string;
  /** Current runtime configuration. */
  config: Record<string, unknown>;
  /** Provider artifact reference to verify. */
  artifactRef: string;
  /** Expected artifact digest. */
  digest: string;
  /** Expected CPU architecture. */
  architecture: string;
  /** Expected guest operating system. */
  guestOs: string;
}>;

/** One validation option for one image artifact, in newest-first order. */
export type ImagePublicationOption<Token> = Readonly<{
  /** Evidence facts that Images evaluates against its publication policy. */
  candidate: ImagePublicationCandidate;
  /** Facts needed for the Provider's live proof port. */
  target: ImagePublicationProofTarget;
  /** Opaque adapter-owned data used only by the atomic commit. */
  token: Token;
}>;

/** One artifact and its candidate validations in adapter-defined priority order. */
export type ImagePublicationGroup<Token> = Readonly<{
  /** Validation candidates for this artifact, newest first. */
  options: readonly ImagePublicationOption<Token>[];
}>;

/** Facts loaded for one publication attempt. */
export type ImagePublicationBatch<Token> = Readonly<{
  /** Opaque adapter-owned data required to fence the image-version commit. */
  token: Token;
  /** Artifacts required by this version, in stable order. */
  groups: readonly ImagePublicationGroup<Token>[];
}>;

/** Successful publication result exposed to the application caller. */
export type ImagePublicationReceipt = Readonly<{
  /** Published image version identity. */
  versionId: string;
  /** Final publication state. */
  status: "published";
  /** New image version entity revision. */
  entityVersion: number;
}>;

/** Read and atomic publication operations required from the persistence adapter. */
export interface ImagePublicationStore<Token = unknown>
{
  /** Reads facts and adapter-owned commit tokens for every required artifact.
   * @param versionId - Image version to prepare.
   * @param expected - Version observed by the caller.
   * @returns Validation options grouped by artifact, or no batch when unavailable.
   */
  preparePublication(
    versionId: string,
    expected: number,
  ): Promise<ImagePublicationBatch<Token> | undefined>;
  /** Atomically publishes after all live provider proofs pass.
   * @param token - Opaque adapter data returned during preparation.
   * @param selected - One selected candidate token per required artifact.
   * @returns The publication receipt, or undefined when a write fence changed.
   */
  commitPublication(
    token: Token,
    selected: readonly Token[],
  ): Promise<ImagePublicationReceipt | undefined>;

  /** Moves a published image alias after an optimistic version check.
   * @param imageId - Image that owns the alias.
   * @param alias - Alias name to create or move.
   * @param versionId - Published image version bound to the alias.
   * @param expectedVersion - Current alias version, or zero when creating it.
   * @returns The alias receipt at its new version.
   */
  moveAlias(
    imageId: string,
    alias: string,
    versionId: string,
    expectedVersion: number,
  ): Promise<{
    /** Image owning the alias. */
    readonly imageId: string;
    /** Alias name that was created or moved. */
    readonly alias: string;
    /** Published version now bound to the alias. */
    readonly versionId: string;
    /** New alias optimistic version. */
    readonly version: number;
  }>;
}

/** Decides whether stored validation evidence is eligible for image publication. */
export class ImagePublicationQualification
{
  /** Checks the accepted evidence against the artifact and live execution facts.
   * @param candidate - Validation evidence and current provider, node, and profile facts.
   * @param versionId - Image version being published.
   * @param nowMs - Current controller time in epoch milliseconds.
   * @returns Whether this validation can support publication.
   */
  public isEligible(
    candidate: ImagePublicationCandidate,
    versionId: string,
    nowMs: number,
  ): boolean
  {
    const evidence: Readonly<Record<string, unknown>> | undefined = candidate.checks.testedEvidence as
      | Readonly<Record<string, unknown>>
      | undefined;
    const snapshot: Readonly<Record<string, unknown>> | undefined = evidence?.executionSnapshot as
      | Readonly<Record<string, unknown>>
      | undefined;
    const contract: Readonly<Record<string, unknown>> = candidate.contract;
    const artifact: Readonly<Record<string, unknown>> = candidate.artifact;
    const caps: Readonly<Record<string, unknown>> = candidate.currentCapabilities;
    const config: Readonly<Record<string, unknown>> = candidate.currentConfig;

    return (
      candidate.state === "succeeded" &&
      candidate.testOutcome === "passed" &&
      candidate.cleanupStatus === "complete" &&
      candidate.reportId !== null &&
      (config.executionMode === "docker" ||
        candidate.evidenceExpiresAtMs === null ||
        candidate.evidenceExpiresAtMs > nowMs) &&
      candidate.providerEnabled &&
      candidate.networkStatus === "active" &&
      candidate.nodeAdmission === "enabled" &&
      !candidate.storageGrantRevoked &&
      !candidate.networkGrantRevoked &&
      snapshot !== undefined &&
      evidence?.source === "provider_execution" &&
      Boolean(candidate.checks.cleanupEvidence) &&
      contract.imageVersionId === versionId &&
      contract.imageArtifactId === artifact.id &&
      contract.backendKind === artifact.backendKind &&
      contract.environmentKind === artifact.environmentKind &&
      contract.variant === artifact.variant &&
      contract.digest === artifact.contentDigest &&
      contract.artifactRef === artifact.artifactRef &&
      contract.architecture === artifact.architecture &&
      contract.guestOs === artifact.guestOs &&
      same(contract.minimumResources, artifact.minimumResources) &&
      same(contract.manifest, candidate.versionManifest) &&
      same(contract.requirements, artifact.requirements) &&
      same(contract.access, artifact.accessRecipe) &&
      same(snapshot.capabilities, caps) &&
      same(snapshot.config, config) &&
      same(snapshot.providerEvidence, candidate.currentProviderEvidence) &&
      contract.connectionRevisionId === candidate.currentConnectionRevisionId &&
      contract.networkRevisionId === candidate.currentNetworkRevisionId &&
      contract.platformDenyRevisionId === candidate.currentPlatformDenyRevisionId &&
      (config.executionMode === "docker"
        ? validAttestedCapability(caps)
        : typeof caps.expiresAt === "string" &&
          Date.parse(caps.expiresAt) > nowMs)
    );
  }
}

/** Compares JSON-compatible values using their serialized representation.
 * @param left - First semantic value.
 * @param right - Second semantic value.
 * @returns Whether both values serialize to the same JSON string.
 */
function same(left: unknown, right: unknown): boolean
{
  return JSON.stringify(left) === JSON.stringify(right);
}
