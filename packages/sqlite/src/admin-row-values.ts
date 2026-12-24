import { validAttestedCapability } from "@hitchlet/inventory";
import {
  hyperVRuntimeFactsSchema,
  tartRuntimeFactsSchema,
} from "@hitchlet/contracts/internal";
import { createHash } from "node:crypto";

export type Row = Record<string, string | number | bigint | null>;

export function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
/** Stable JSON object-key ordering for idempotency and immutable configuration comparisons. Array order remains intentional. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  );
}
export function parseJson(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new TypeError("Stored JSON must be an object");
  return parsed as Record<string, unknown>;
}
export function str(value: unknown) {
  return typeof value === "string" ? value : "";
}
export function integer(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n))
    throw new RangeError("Admin DTO exceeds the safe integer range");
  return n;
}
export function nullableString(value: unknown) {
  return typeof value === "string" ? value : null;
}
export function projectEvidence(value: string) {
  const e = parseJson(value);
  if (e.transport !== "ssh" && e.transport !== "device")
    throw new TypeError("Docker evidence requires a native connection");
  return {
    engineId: str(e.engineId),
    dockerVersion: str(e.dockerVersion),
    apiVersion: str(e.apiVersion),
    minimumApiVersion: str(e.minimumApiVersion),
    os: str(e.os),
    architecture: str(e.architecture),
    transport:
      e.transport === "device" ? ("device" as const) : ("ssh" as const),
    ...(e.distribution === "Colima" || e.distribution === "Docker Desktop"
      ? { distribution: e.distribution }
      : {}),
    cpuCount: integer(e.cpuCount),
    memoryBytes: integer(e.memoryBytes),
    containerCount: integer(e.containerCount),
    unmanagedContainerCount: integer(e.unmanagedContainerCount),
  };
}
export function projectTartEvidence(value: string) {
  return tartRuntimeFactsSchema.parse(JSON.parse(value));
}
export function projectCapabilities(value: string, now = Date.now()) {
  const c = parseJson(value);
  const expiresAt = typeof c.expiresAt === "string" ? c.expiresAt : null;
  const expiry = expiresAt ? Date.parse(expiresAt) : NaN;
  const evidenceState =
    expiresAt === null
      ? "missing"
      : Number.isFinite(expiry) && expiry > now
        ? "valid"
        : "expired";
  return {
    verified:
      typeof c.providerVersion === "string" &&
      c.providerVersion.startsWith("Docker/")
        ? validAttestedCapability(c)
        : evidenceState === "valid" &&
          c.cpuHardLimit === "verified" &&
          c.memoryHardLimit === "verified" &&
          (c.networkMode === "trusted_nat" ||
            c.networkPolicyEnforcement === "verified" ||
            validAttestedCapability(c)),
    expiresAt:
      typeof c.providerVersion === "string" &&
      c.providerVersion.startsWith("Docker/")
        ? null
        : expiresAt,
    architectures: Array.isArray(c.architectures)
      ? c.architectures.filter((x) => x === "amd64" || x === "arm64")
      : [],
    guestOs: Array.isArray(c.guestOs)
      ? c.guestOs.filter(
          (x) => x === "linux" || x === "windows" || x === "macos",
        )
      : [],
    resourceKinds: Array.isArray(c.resourceKinds)
      ? c.resourceKinds.filter((x) => x === "container" || x === "vm")
      : [],
    supportedAccess: Array.isArray(c.supportedAccess)
      ? c.supportedAccess.filter(
          (x) => x === "ssh" || x === "rdp" || x === "vnc",
        )
      : [],
  };
}
export function projectHyperVEvidence(value: string) {
  return hyperVRuntimeFactsSchema.parse(JSON.parse(value));
}
