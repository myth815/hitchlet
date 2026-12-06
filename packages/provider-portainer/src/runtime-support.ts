import { posix } from "node:path";
import { runtimeToolRoot } from "@hitchlet/contracts/internal";
import type { ProvisionPlan } from "@hitchlet/execution-contract";

export function hasPortainerToolRoot(plan: ProvisionPlan): boolean {
  const profile: unknown = plan.runtimeConfig?.runtimeProfile;
  return (
    plan.identity.purpose === "tenant" &&
    plan.containerRole !== "gateway" &&
    typeof profile === "object" &&
    profile !== null &&
    "toolPacksEnabled" in profile &&
    profile.toolPacksEnabled === true
  );
}
export function matchesToolRootSource(
  source: string,
  plan: ProvisionPlan,
): boolean {
  return (
    source.startsWith("/") &&
    posix.normalize(source) === source &&
    posix.basename(source) ===
      `${plan.identity.allocationId}-${plan.identity.generation}` &&
    posix.basename(posix.dirname(source)) === "allocations"
  );
}
export function containerToolRootMount(source: string) {
  return {
    Type: "bind",
    Source: source,
    Target: runtimeToolRoot,
    ReadOnly: true,
    BindOptions: { Propagation: "rslave" },
  } as const;
}
