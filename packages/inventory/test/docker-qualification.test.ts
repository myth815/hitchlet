import { describe, expect, it } from "vitest";
import {
  DockerCapabilityQualification,
  type ManualCapabilityReport,
  type DockerQualificationInput,
} from "@hitchlet/inventory";

const now: number = Date.parse("2026-12-07T00:00:00Z");
const scopes: ManualCapabilityReport["scopes"] = {
  resourceLimits: { status: "passed", summary: "limits", evidenceRef: "limits" },
  firewallInput: { status: "passed", summary: "input", evidenceRef: "input" },
  firewallForward: { status: "passed", summary: "forward", evidenceRef: "forward" },
  ipv6: { status: "passed", summary: "ipv6", evidenceRef: "ipv6" },
  sshBootstrap: { status: "passed", summary: "ssh", evidenceRef: "ssh" },
  cleanupRecovery: { status: "passed", summary: "cleanup", evidenceRef: "cleanup" },
};

/** Creates a current manual qualification report with all capability evidence.
 * @returns Provider, network, storage, and capacity facts for qualification.
 */
function qualificationInput(): DockerQualificationInput
{
  return {
    engineId: "engine-1",
    expectedEngineId: "engine-1",
    dockerVersion: "29.1.3",
    expectedDockerVersion: "29.1.3",

    architecture: "amd64",
    expectedArchitecture: "amd64",
    checkedAt: new Date(now).toISOString(),
    now,
    validForSeconds: 3600,
    report: {
      runId: "manual-run",
      sha256: "a".repeat(64),
      storageScopes: {
        read: "passed",
        write: "passed",
        isolation: "passed",
        cleanup: "passed",
      },
      scopes,
    },
    connectionRevisionId: "connection-revision",
    networkProfileRevisionIds: ["bridge-revision", "filtered-revision"],
    networkRevisions: [
      { id: "bridge-revision", dockerMode: "bridge" },
      { id: "filtered-revision", dockerMode: "filtered" },
    ],
    storageProfileRevisionIds: ["storage-revision"],
    foundStorageRevisionIds: ["storage-revision"],
    runtimeConfigured: true,
    capacity: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 4096 },
    previousAdmissionMode: "observed_host",
  };
}

describe("Docker manual capability qualification", () =>
{
  it("derives the durable capability from current facts and passed evidence", () =>
  {
    const result: ReturnType<DockerCapabilityQualification["qualify"]> =
      new DockerCapabilityQualification().qualify(qualificationInput());

    expect(result.checkedAtMs).toBe(now);
    expect(result.capability).toMatchObject({
      admissionMode: "observed_host",
      supportedAccess: ["ssh"],
      networkPolicyEnforcement: "verified",
      storagePolicyEnforcement: "verified",
      verifiedNetworkProfileRevisionIds: ["filtered-revision"],
      verifiedStorageProfileRevisionIds: ["storage-revision"],
      capacity: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 4096 },
    });
    expect(result.capabilityFingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it("requires all filtered-network scopes but allows bridge-only evidence without them", () =>
  {
    const input: DockerQualificationInput = qualificationInput();
    const missingScopes: DockerQualificationInput = {
      ...input,
      report: {
        ...input.report,
        scopes: { resourceLimits: scopes.resourceLimits },
      },
    };
    expect(() =>
      new DockerCapabilityQualification().qualify(missingScopes),
    ).toThrow("Filtered Docker revisions require all six passed test scopes");

    const bridgeOnly: DockerQualificationInput = {
      ...missingScopes,
      networkProfileRevisionIds: ["bridge-revision"],
      networkRevisions: [{ id: "bridge-revision", dockerMode: "bridge" }],
      storageProfileRevisionIds: [],
      foundStorageRevisionIds: [],
    };
    expect(
      new DockerCapabilityQualification().qualify(bridgeOnly).capability,
    ).toMatchObject({ networkPolicyEnforcement: "unsupported", supportedAccess: [] });
  });

  it("rejects mismatched, stale, and unknown revision evidence", () =>
  {
    const qualification: DockerCapabilityQualification =
      new DockerCapabilityQualification();
    expect(() =>
      qualification.qualify({ ...qualificationInput(), expectedEngineId: "other" }),
    ).toThrow(RangeError);
    expect(() =>
      qualification.qualify({ ...qualificationInput(), checkedAt: new Date(now - 31 * 60_000).toISOString() }),
    ).toThrow(RangeError);
    expect(() =>
      qualification.qualify({ ...qualificationInput(), networkRevisions: [] }),
    ).toThrow("Capability report references an unknown network revision");
  });
});
