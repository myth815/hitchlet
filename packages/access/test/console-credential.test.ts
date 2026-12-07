import { describe, expect, it } from "vitest";
import {
  canDestroyConsoleCredential,
  ConsoleCredentialLifecycle,
  type ConsoleCredentialIntent,
  type ConsoleCredentialCleanupEvidence,
} from "../src/index.js";

const intent: ConsoleCredentialIntent = {
  version: 1 as const,
  allocationId: "allocation-1",
  generation: 1,
  nonce: "00000000-0000-4000-8000-000000000001",
  secretRef: "secret:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  state: "reserved",
};

const releasedEvidence: ConsoleCredentialCleanupEvidence = {
  ticketReleased: true,
  ticketCleanupComplete: true,
  allocationCleanupComplete: true,
  allocationDesiredAbsent: true,
  allocationObservedAbsent: true,
  ownedResourcesAbsent: true,
  capacityClaimsReleased: true,
};

describe("console credential lifecycle", () =>
{
  it("moves the durable intent through preparation, observation, and destruction", () =>
  {
    const reserved: ConsoleCredentialLifecycle = new ConsoleCredentialLifecycle(intent);
    const prepared: ConsoleCredentialLifecycle = new ConsoleCredentialLifecycle(reserved.markPrepared());
    const applied: ConsoleCredentialLifecycle = new ConsoleCredentialLifecycle(prepared.recordObservation("applied"));
    const destroying: ConsoleCredentialLifecycle = new ConsoleCredentialLifecycle(applied.beginDestruction());

    expect(reserved.intent.state).toBe("reserved");
    expect(prepared.intent.state).toBe("prepared");
    expect(applied.intent.state).toBe("applied");
    expect(destroying.intent.state).toBe("destroying");
    expect(destroying.completeDestruction()).toMatchObject({
      state: "destroyed",
      secretRef: null,
    });
  });

  it("permits deleting material only after release and full native absence", () =>
  {
    expect(canDestroyConsoleCredential(releasedEvidence)).toBe(true);
    expect(
      canDestroyConsoleCredential({
        ...releasedEvidence,
        ownedResourcesAbsent: false,
      }),
    ).toBe(false);
    expect(
      canDestroyConsoleCredential({
        ...releasedEvidence,
        capacityClaimsReleased: false,
      }),
    ).toBe(false);
  });
});
