import type { HyperVRuntimeFacts } from "@hitchlet/contracts/internal";

/** Frozen identity of a Hyper-V native template. */
interface HyperVTemplateIdentity {
  /** Provider namespace hosting the template. */
  readonly nativeRuntimeNamespaceId: string;
  /** Template name in that namespace. */
  readonly artifactRef: string;
  /** Expected digest of the sealed export. */
  readonly digest: string;
  /** Expected guest architecture. */
  readonly architecture: string;
  /** Expected guest operating system. */
  readonly guestOs: string;
}

/**
 * Matches a frozen template to the native Provider's sealed export evidence.
 * @param facts - Authenticated Hyper-V host and template facts.
 * @param expected - Frozen template identity to verify.
 * @returns Whether exactly one matching export exists on the expected Windows host.
 */
export function hyperVTemplateProofMatches(
  facts: HyperVRuntimeFacts,
  expected: HyperVTemplateIdentity,
): boolean {
  if (
    !facts.available ||
    facts.hostOS !== "windows" ||
    facts.hostArchitecture !== "AMD64" ||
    facts.nativeRuntimeNamespaceId !== expected.nativeRuntimeNamespaceId ||
    expected.architecture !== "amd64"
  ) {
    return false;
  }
  const proofs: HyperVRuntimeFacts["templates"] = facts.templates.filter(
    (proof: HyperVRuntimeFacts["templates"][number]): boolean =>
      proof.name === expected.artifactRef,
  );
  const proof: HyperVRuntimeFacts["templates"][number] | undefined = proofs[0];
  return (
    proofs.length === 1 &&
    proof !== undefined &&
    proof.proofKind === "sealed_export_bundle_v1" &&
    proof.artifactDigest === expected.digest &&
    proof.template.guestOs === expected.guestOs &&
    proof.template.architecture === "amd64"
  );
}
