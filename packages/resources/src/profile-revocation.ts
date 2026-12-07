import type { RevocationImpact } from "@hitchlet/contracts/admin";

/** Counts that determine whether a profile revision can be revoked safely. */
export interface ProfileRevocationPolicyFacts
{
  /** Infrastructure allocations whose dependency cannot be severed by M2. */
  readonly infrastructureAllocationCount: number;
  /** Ticket or validation references whose environment kind is unsupported. */
  readonly unsupportedEnvironmentCount: number;
}

/** Owns the resource policy that decides whether profile revocation can proceed. */
export class ProfileGrantRevocationPolicy
{
  /**
   * Assesses blockers without performing persistence or transaction work.
   * @param facts - Counts observed for the selected profile revision.
   * @returns The stable public feasibility decision.
   */
  public evaluate(facts: ProfileRevocationPolicyFacts): Pick<RevocationImpact, "canRevoke" | "disabledReasons">
  {
    return {
      canRevoke: facts.infrastructureAllocationCount === 0 && facts.unsupportedEnvironmentCount === 0,
      disabledReasons: [
        ...(facts.infrastructureAllocationCount > 0 ? ["infrastructure_revocation_unsupported" as const] : []),
        ...(facts.unsupportedEnvironmentCount > 0 ? ["vm_revocation_unsupported" as const] : []),
      ],
    };
  }
}
