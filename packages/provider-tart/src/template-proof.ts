import type { TartRuntimeFacts } from "@hitchlet/contracts/internal";

/** Frozen identity of a Tart native template. */
export interface TartTemplateIdentity {
  /** Runtime namespace hosting the template. */
  readonly nativeRuntimeNamespaceId: string;
  /** Template name in that namespace. */
  readonly artifactRef: string;
  /** Expected digest of the sealed local bundle. */
  readonly digest: string;
  /** Architecture declared by the requested artifact. */
  readonly architecture: string | undefined;
  /** Guest operating system declared by the requested artifact. */
  readonly guestOs: string | undefined;
}

/** Native artifact evidence from the authenticated Tart inventory. */
type TartTemplateProof = TartRuntimeFacts["templates"][number];

/**
 * Matches a frozen template to the native Provider's sealed inventory.
 * @param facts - Authenticated Tart host and template facts.
 * @param expected - Frozen identity of the template.
 * @returns Whether the runtime attests the exact requested local template.
 */
export function tartTemplateProofMatches(
  facts: TartRuntimeFacts,
  expected: TartTemplateIdentity,
): boolean {
  if (!tartHostMatches(facts, expected)) {
    return false;
  }
  const proof: TartTemplateProof | undefined = facts.templates.find(
    (item: TartTemplateProof): boolean =>
      item.templateRef.name === expected.artifactRef,
  );
  return proof !== undefined && tartProofMatches(proof, expected);
}

/**
 * Resolves the exact, already sealed native template before provisioning.
 * @param facts - Authenticated Tart host and template facts.
 * @param expected - Template identity frozen in the provisioning plan.
 * @param now - Current Unix time in milliseconds.
 * @returns The verified native template reference.
 * @throws Error when the host, template identity or sealing time is invalid.
 */
export function requireProvisioningTartTemplate(
  facts: TartRuntimeFacts,
  expected: TartTemplateIdentity,
  now: number,
): TartTemplateProof["templateRef"] {
  if (!tartHostMatches(facts, expected)) {
    throw new Error("Tart Runtime Agent does not match the frozen plan");
  }
  const matches: TartTemplateProof[] = facts.templates.filter(
    (proof: TartTemplateProof): boolean =>
      proof.templateRef.name === expected.artifactRef,
  );
  const proof: TartTemplateProof | undefined =
    matches.length === 1 ? matches[0] : undefined;
  if (proof === undefined) {
    throw new Error("Frozen Tart template proof is unavailable or ambiguous");
  }
  const sealedAt: number = Date.parse(proof.sealedAt);
  if (
    !tartProofMatches(proof, expected) ||
    !Number.isFinite(sealedAt) ||
    sealedAt > now
  ) {
    throw new Error(
      "Tart sealed template proof does not match the frozen artifact",
    );
  }
  return proof.templateRef;
}

/**
 * Checks the native host and supported guest identity.
 * @param facts - Authenticated Tart host and template facts.
 * @param expected - Requested template identity.
 * @returns Whether the template can belong to this native host.
 */
function tartHostMatches(
  facts: TartRuntimeFacts,
  expected: TartTemplateIdentity,
): boolean {
  return (
    facts.nativeRuntimeNamespaceId === expected.nativeRuntimeNamespaceId &&
    facts.hostOS === "macos" &&
    facts.hostArch === "arm64" &&
    expected.architecture === "arm64" &&
    (expected.guestOs === "linux" || expected.guestOs === "macos")
  );
}

/**
 * Checks the sealed template identity after selecting the native name.
 * @param proof - Native evidence for the selected template.
 * @param expected - Artifact identity to verify.
 * @returns Whether the sealed template matches the frozen artifact.
 */
function tartProofMatches(
  proof: TartTemplateProof,
  expected: TartTemplateIdentity,
): boolean {
  return (
    proof.proofKind === "sealed_local_bundle_v1" &&
    proof.artifactDigest === expected.digest &&
    proof.templateRef.source === "local" &&
    proof.templateRef.guestArch === "arm64" &&
    proof.templateRef.guestOS ===
      (expected.guestOs === "macos" ? "darwin" : "linux")
  );
}
