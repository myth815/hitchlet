import { describe, expect, it } from "vitest";
import { ProfileGrantRevocationPolicy } from "@hitchlet/resources/profile-revocation";

describe("profile grant revocation policy", () =>
  {
    it("reports each unsupported dependency and permits an independent revision", () =>
      {
        const policy: ProfileGrantRevocationPolicy = new ProfileGrantRevocationPolicy();
        expect(policy.evaluate({ infrastructureAllocationCount: 0, unsupportedEnvironmentCount: 0 })).toEqual({
          canRevoke: true,
          disabledReasons: [],
        });
        expect(policy.evaluate({ infrastructureAllocationCount: 1, unsupportedEnvironmentCount: 2 })).toEqual({
          canRevoke: false,
          disabledReasons: ["infrastructure_revocation_unsupported", "vm_revocation_unsupported"],
        });
      });
  });
