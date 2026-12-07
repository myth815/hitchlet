import { createHash } from "node:crypto";
import {
  PORTAINER_FILTERED_SCOPES,
  passedCapabilityScopes,
} from "./attestation.js";

/** A single passed result from a manually run provider capability test. */
export type ManualCapabilityScope = Readonly<{
  /** Result accepted for a capability scope. */
  status: "passed";
  /** Operator-readable summary stored with evidence. */
  summary: string;
  /** Stable reference to supporting evidence. */
  evidenceRef: string;
}>;

/** Evidence collected by the operator before a Portainer node is admitted. */
export type ManualCapabilityReport = Readonly<{
  /** Identifier of the manual qualification run. */
  runId: string;
  /** Digest identifying the submitted report. */
  sha256: string;
  /** Passed scope evidence for requested storage profiles. */
  storageScopes?: Readonly<Record<string, "passed">> | undefined;
  /** Per-scope results in the submitted report. */
  scopes: Readonly<Record<string, ManualCapabilityScope | undefined>>;
}>;

/** Resolved fields from a network revision used by manual qualification. */
export type NetworkRevisionMode = Readonly<{
  /** Existing network revision identity. */
  id: string;
  /** Docker network mode configured by this revision. */
  dockerMode: string;
}>;

/** Current facts needed to decide and describe a manual Portainer qualification. */
export type PortainerQualificationInput = Readonly<{
  /** Engine identity declared by the report. */
  engineId: string;
  /** Current native Engine identity read by the adapter. */
  expectedEngineId: string;
  /** Docker version declared by the report. */
  dockerVersion: string;
  /** Current Docker version read by the adapter. */
  expectedDockerVersion: string;
  /** Portainer version declared by the report. */
  portainerVersion: string;
  /** Current Portainer version read by the adapter. */
  expectedPortainerVersion: string;
  /** Architecture asserted by the report. */
  architecture: "amd64" | "arm64";
  /** Current machine architecture read by the adapter. */
  expectedArchitecture: string;
  /** UTC timestamp of the tested evidence. */
  checkedAt: string;
  /** Controller time in epoch milliseconds. */
  now: number;
  /** Validity interval requested for the evidence. */
  validForSeconds: number;
  /** Operator-run report to qualify. */
  report: ManualCapabilityReport;
  /** Current provider connection revision. */
  connectionRevisionId: string;
  /** Revisions named by the report. */
  networkProfileRevisionIds: readonly string[];
  /** Existing network revision modes resolved by the adapter. */
  networkRevisions: readonly NetworkRevisionMode[];
  /** Storage revisions named by the report. */
  storageProfileRevisionIds: readonly string[];
  /** Storage revisions found by the adapter. */
  foundStorageRevisionIds: readonly string[];
  /** Whether runtime and baseline configuration are complete. */
  runtimeConfigured: boolean;
  /** Current pool capacity attached to the node. */
  capacity: Readonly<{
    /** Available CPU capacity in millicores. */
    cpuMillis: number;
    /** Available memory capacity in mebibytes. */
    memoryMiB: number;
    /** Available scratch capacity in mebibytes. */
    scratchMiB: number;
  }>;
  /** Prior capability admission mode, if one was stored. */
  previousAdmissionMode: unknown;
}>;

/** Result of qualifying and describing a manual Portainer capability report. */
export type PortainerQualification = Readonly<{
  /** Parsed evidence timestamp in epoch milliseconds. */
  checkedAtMs: number;
  /** Fingerprint of facts and report that were qualified. */
  capabilityFingerprint: string;
  /** Capability record ready for durable persistence. */
  capability: Readonly<Record<string, unknown>>;
}>;

/** Owns the policy for converting operator evidence into a Portainer capability. */
export class PortainerCapabilityQualification
{
  /** Validates current provider facts and builds the durable capability record.
   * @param input - Provider, revision, capacity, and operator evidence facts.
   * @returns The validated timestamp, evidence fingerprint, and capability record.
   * @throws {RangeError} When the report is stale, incomplete, or references unknown revisions.
   */
  public qualify(input: PortainerQualificationInput): PortainerQualification
  {
    const checkedAt: number = Date.parse(input.checkedAt);
    if (
      input.engineId !== input.expectedEngineId ||
      input.expectedDockerVersion !== input.dockerVersion ||
      input.expectedPortainerVersion !== input.portainerVersion ||
      input.expectedArchitecture !== input.architecture ||
      input.checkedAt === "" ||
      !Number.isFinite(checkedAt) ||
      checkedAt > input.now + 30_000 ||
      checkedAt < input.now - 30 * 60_000 ||
      !Number.isSafeInteger(input.validForSeconds) ||
      input.validForSeconds < 3600 ||
      input.validForSeconds > 30 * 24 * 3600 ||
      !passedCapabilityScopes(input.report.scopes, ["resourceLimits"])
    )
    {
      throw new RangeError(
        "Manual test report must match the current Engine and include passed resource-limit evidence",
      );
    }

    if (input.networkRevisions.length !== input.networkProfileRevisionIds.length)
    {
      throw new RangeError("Capability report references an unknown network revision");
    }
    const filteredRevisions: readonly NetworkRevisionMode[] =
      input.networkRevisions.filter(
      (revision: NetworkRevisionMode): boolean => revision.dockerMode !== "bridge",
    );
    const filteredVerified: boolean = passedCapabilityScopes(
      input.report.scopes,
      PORTAINER_FILTERED_SCOPES,
    );
    if (filteredRevisions.length > 0 && !filteredVerified)
    {
      throw new RangeError("Filtered Docker revisions require all six passed test scopes");
    }

    if (input.storageProfileRevisionIds.length > 0)
    {
      if (
        !input.report.storageScopes ||
        Object.keys(input.report.storageScopes).length !== 4
      )
      {
        throw new RangeError("Storage attestation requires four passed scopes");
      }
      if (input.foundStorageRevisionIds.length !== input.storageProfileRevisionIds.length)
      {
        throw new RangeError("Unknown storage revision");
      }
    }
    if (!input.runtimeConfigured)
    {
      throw new RangeError(
        "Runtime Agent and network baseline must be configured before capability attestation",
      );
    }

    const capabilityFingerprint: string = createHash("sha256")
      .update(
        JSON.stringify({
          engineId: input.engineId,
          connectionRevisionId: input.connectionRevisionId,
          dockerVersion: input.dockerVersion,
          portainerVersion: input.portainerVersion,
          architecture: input.architecture,
          checkedAt: input.checkedAt,
          networkProfileRevisionIds: input.networkProfileRevisionIds,
          storageProfileRevisionIds: input.storageProfileRevisionIds,
          report: input.report,
        }),
      )
      .digest("hex");
    const admissionMode: string =
      input.previousAdmissionMode === "observed_host"
        ? "observed_host"
        : "constant_online_manual_inventory";
    const capability: Record<string, unknown> = {
      cpuHardLimit: "verified",
      memoryHardLimit: "verified",
      scratchHardLimit: "unsupported",
      networkPolicyEnforcement: filteredVerified ? "verified" : "unsupported",
      storagePolicyEnforcement:
        input.storageProfileRevisionIds.length > 0 ? "verified" : "unsupported",
      supportedAccess: passedCapabilityScopes(input.report.scopes, ["sshBootstrap"])
        ? ["ssh"]
        : [],
      resourceKinds: ["container"],
      architectures: [input.architecture],
      guestOs: ["linux"],
      capacity: input.capacity,
      verifiedNetworkProfileRevisionIds: filteredVerified
        ? filteredRevisions.map(
          (revision: NetworkRevisionMode): string => revision.id,
          )
        : [],
      verifiedStorageProfileRevisionIds: [...input.storageProfileRevisionIds],
      providerVersion: `Portainer/${input.portainerVersion}; Docker/${input.dockerVersion}`,
      expiresAt: new Date(checkedAt + input.validForSeconds * 1000).toISOString(),
      observedAt: new Date(checkedAt).toISOString(),
      evidenceValidForSeconds: input.validForSeconds,
      capabilityFingerprint,
      admissionMode,
      connectionRevisionId: input.connectionRevisionId,
      engineId: input.engineId,
      dockerVersion: input.dockerVersion,
      portainerVersion: input.portainerVersion,
      architecture: input.architecture,
      offline: false,
      powerEnabled: false,
      manualReport: input.report,
    };
    return { checkedAtMs: checkedAt, capabilityFingerprint, capability };
  }
}
