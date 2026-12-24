import { describe, expect, it } from "vitest";
import {
  ImagePublicationService,
  ImagePublicationQualification,
  type ImagePublicationBatch,
  type ImagePublicationCandidate,
  type ImagePublicationOption,
  type ImagePublicationProofTarget,
  type ImagePublicationReceipt,
  type ImagePublicationStore,
} from "@hitchlet/images";

const versionId: string = "image-version";
const artifact: Readonly<Record<string, unknown>> = {
  id: "artifact",
  backendKind: "docker",
  environmentKind: "docker",
  variant: "runtime",
  contentDigest: "sha256:digest",
  artifactRef: "registry.example/runtime:1",
  architecture: "amd64",
  guestOs: "linux",
  minimumResources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 100 },
  requirements: { docker: true },
  accessRecipe: { accessProtocols: ["ssh"] },
};
const manifest: Readonly<Record<string, unknown>> = { name: "runtime", version: "1" };
const capabilities: Readonly<Record<string, unknown>> = {
  admissionMode: "constant_online_manual_inventory",
  offline: false,
  connectionRevisionId: "connection-revision",
  engineId: "engine",
  cpuHardLimit: "verified",
  memoryHardLimit: "verified",
  capabilityFingerprint: "a".repeat(64),
  providerVersion: "Docker/29.1.3",
  architecture: "amd64",
  architectures: ["amd64"],
  guestOs: ["linux"],
  networkPolicyEnforcement: "unsupported",
  manualReport: {
    sha256: "b".repeat(64),
    scopes: { resourceLimits: { status: "passed" } },
  },
  capacity: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 4096 },
};
const config: Readonly<Record<string, unknown>> = { executionMode: "docker", runtimeProfile: { mode: "agent" } };
const providerEvidence: Readonly<Record<string, unknown>> = { engineId: "engine", dockerVersion: "29.1.3" };
const snapshot: Readonly<Record<string, unknown>> = { capabilities, config, providerEvidence };
const proofTarget: ImagePublicationProofTarget = {
  backendKind: "docker",
  endpointUrl: "https://provider.invalid",
  environmentId: "environment",
  secretVersionRef: "secret-version",
  expected: providerEvidence,
  installationId: "installation",
  nodeId: "node",
  runtimeIdentityId: "runtime-identity",
  nativeRuntimeNamespaceId: "namespace",
  connectionRevisionId: "connection-revision",
  config,
  artifactRef: "registry.example/runtime:1",
  digest: "sha256:digest",
  architecture: "amd64",
  guestOs: "linux",
};

/** Creates a complete current validation candidate for publication tests.
 * @returns A candidate whose report and provider facts match.
 */
function eligibleCandidate(): ImagePublicationCandidate
{
  return {
    state: "succeeded",
    testOutcome: "passed",
    cleanupStatus: "complete",
    reportId: "report",
    evidenceExpiresAtMs: Date.now() + 60_000,
    executionMode: "docker",
    providerEnabled: true,
    networkStatus: "active",
    nodeAdmission: "enabled",
    storageGrantRevoked: false,
    networkGrantRevoked: false,
    contract: {
      imageVersionId: versionId,
      imageArtifactId: artifact.id,
      backendKind: artifact.backendKind,
      environmentKind: artifact.environmentKind,
      variant: artifact.variant,
      digest: artifact.contentDigest,
      artifactRef: artifact.artifactRef,
      architecture: artifact.architecture,
      guestOs: artifact.guestOs,
      minimumResources: artifact.minimumResources,
      manifest,
      requirements: artifact.requirements,
      access: artifact.accessRecipe,
      connectionRevisionId: "connection-revision",
      networkRevisionId: "network-revision",
      platformDenyRevisionId: "deny-revision",
    },
    artifact,
    versionManifest: manifest,
    checks: {
      testedEvidence: { source: "provider_execution", executionSnapshot: snapshot },
      cleanupEvidence: { cleaned: true },
    },
    currentCapabilities: capabilities,
    currentConfig: config,
    currentProviderEvidence: providerEvidence,
    currentConnectionRevisionId: "connection-revision",
    currentNetworkRevisionId: "network-revision",
    currentPlatformDenyRevisionId: "deny-revision",
  };
}

/** Records publication requests for deterministic qualification tests. */
class RecordingPublicationStore implements ImagePublicationStore<string>
{
  /** Candidate token received by the final commit, if committed. */
  public selectedToken: string | undefined;

  /** Creates a recording adapter for one image-publication test.
   * @param calls - Ordered operation log.
   * @param includeCandidate - Whether the fixture includes a qualifying candidate.
   * @param options - Ordered validation candidates for the artifact.
   */
  public constructor(
    private readonly calls: string[],
    private readonly includeCandidate: boolean = true,
    private readonly options: readonly ImagePublicationOption<string>[] = [],
  )
  {}

  /** Loads a deterministic batch from the fake store.
   * @param requestedVersionId - Image version to load.
   * @param expectedVersion - Version observed by the caller.
   * @returns The prepared batch, or no batch for a mismatched request.
   */
  public async preparePublication(
    requestedVersionId: string,
    expectedVersion: number,
  ): Promise<ImagePublicationBatch<string> | undefined>
  {
    this.calls.push("prepare");
    if (requestedVersionId !== versionId || expectedVersion !== 3)
    {
      return undefined;
    }
    return {
      token: "context-token",
      groups: [
        {
          options: this.options.length > 0
            ? this.options
            : this.includeCandidate
            ? [{ candidate: eligibleCandidate(), target: proofTarget, token: "proof-token" }]
            : [],
        },
      ],
    };
  }

  /** Records the final atomic commit request.
   * @param token - Opaque fake context token.
   * @param selected - Opaque candidate tokens selected by Images.
   * @returns The deterministic publication receipt.
   */
  public async commitPublication(
    token: string,
    selected: readonly string[],
  ): Promise<ImagePublicationReceipt | undefined>
  {
    if (token !== "context-token" || selected.length !== 1)
    {
      return undefined;
    }
    this.calls.push("commit");
    this.selectedToken = selected[0];
    return { versionId, status: "published", entityVersion: 4 };
  }

  /** Records an alias move request on the fake publication adapter.
   * @param imageId - Image owning the alias.
   * @param alias - Alias name to move.
   * @param requestedVersionId - Published image version bound to the alias.
   * @param expectedVersion - Current alias version observed by the caller.
   * @returns The deterministic alias receipt.
   */
  public async moveAlias(
    imageId: string,
    alias: string,
    requestedVersionId: string,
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
  }>
  {
    return {
      imageId,
      alias,
      versionId: requestedVersionId,
      version: expectedVersion + 1,
    };
  }
}

describe("image publication qualification", () =>
{
  it("selects evidence and proves each runtime before atomic commit", async () =>
  {
    const calls: string[] = [];
    const store: RecordingPublicationStore = new RecordingPublicationStore(calls);
    const service: ImagePublicationService<string> = new ImagePublicationService(store, async () =>
    {
      calls.push("proof");
      return true;
    });

    expect(await service.publish(versionId, 3)).toMatchObject({
      status: "published",
      entityVersion: 4,
    });
    expect(calls).toEqual(["prepare", "proof", "commit"]);
  });

  it("does not commit when live runtime proof fails", async () =>
  {
    const calls: string[] = [];
    const store: RecordingPublicationStore = new RecordingPublicationStore(calls);
    const service: ImagePublicationService<string> = new ImagePublicationService(
      store,
      async (): Promise<boolean> => false,
    );

    expect(await service.publish(versionId, 3)).toBeUndefined();
    expect(calls).toEqual(["prepare"]);
  });

  it("selects the first eligible candidate in adapter order before requesting provider proof", async () =>
  {
    const calls: string[] = [];
    const staleTarget: ImagePublicationProofTarget = { ...proofTarget, nodeId: "stale-node" };
    const selectedTarget: ImagePublicationProofTarget = { ...proofTarget, nodeId: "selected-node" };
    const options: readonly ImagePublicationOption<string>[] = [
      {
        candidate: { ...eligibleCandidate(), testOutcome: "failed" },
        target: staleTarget,
        token: "rejected-token",
      },
      {
        candidate: eligibleCandidate(),
        target: selectedTarget,
        token: "selected-token",
      },
    ];
    const store: RecordingPublicationStore = new RecordingPublicationStore(calls, true, options);
    const provedTargets: string[] = [];
    const service: ImagePublicationService<string> = new ImagePublicationService(
      store,
      async (target: ImagePublicationProofTarget): Promise<boolean> =>
      {
        provedTargets.push(target.nodeId);
        calls.push("proof");
        return true;
      },
    );

    await service.publish(versionId, 3);

    expect(provedTargets).toEqual(["selected-node"]);
    expect(store.selectedToken).toBe("selected-token");
    expect(calls).toEqual(["prepare", "proof", "commit"]);
  });

  it("accepts complete, unchanged, current evidence", () =>
  {
    expect(
      new ImagePublicationQualification().isEligible(
        eligibleCandidate(),
        versionId,
        Date.now(),
      ),
    ).toBe(true);
  });

  it("rejects incomplete validation, revoked grants, changed facts, and invalid capabilities", () =>
  {
    const qualification: ImagePublicationQualification = new ImagePublicationQualification();
    const candidate: ImagePublicationCandidate = eligibleCandidate();
    const variants: readonly ImagePublicationCandidate[] = [
      { ...candidate, testOutcome: "failed" },
      { ...candidate, cleanupStatus: "pending" },
      { ...candidate, reportId: null },
      { ...candidate, providerEnabled: false },
      { ...candidate, networkStatus: "disabled" },
      { ...candidate, storageGrantRevoked: true },
      { ...candidate, networkGrantRevoked: true },
      { ...candidate, nodeAdmission: "disabled" },
      { ...candidate, currentNetworkRevisionId: "new-network-revision" },
      { ...candidate, currentCapabilities: { ...capabilities, offline: true } },
    ];
    for (const changed of variants)
    {
      expect(qualification.isEligible(changed, versionId, Date.now())).toBe(false);
    }
  });

  it("requires current evidence expiry for non-Portainer providers", () =>
  {
    const qualification: ImagePublicationQualification = new ImagePublicationQualification();
    const candidate: ImagePublicationCandidate = eligibleCandidate();
    const nonPortainer: ImagePublicationCandidate = {
      ...candidate,
      executionMode: "tart",
      currentConfig: { executionMode: "tart" },
      currentCapabilities: { expiresAt: new Date(2_000).toISOString() },
      evidenceExpiresAtMs: 2_000,
      checks: {
        ...candidate.checks,
        testedEvidence: {
          source: "provider_execution",
          executionSnapshot: {
            capabilities: { expiresAt: new Date(2_000).toISOString() },
            config: { executionMode: "tart" },
            providerEvidence,
          },
        },
      },
    };
    expect(qualification.isEligible(nonPortainer, versionId, 1_000)).toBe(true);
    expect(qualification.isEligible(nonPortainer, versionId, 2_000)).toBe(false);
  });
});
