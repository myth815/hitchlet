import type { EnvironmentLifecycleFacts } from "@hitchlet/contracts/environment-lifecycle";
import { expect, it } from "vitest";
import {
  ContainerResourceNode,
  VirtualMachineResourceNode,
} from "../src/index.js";

const running: EnvironmentLifecycleFacts = {
  allocationId: "fixture",
  generation: 1,
  controlVersion: 1,
  desiredState: "present",
  observedState: "running",
  cleanupStatus: "pending",
  drainRequested: false,
  deliveryVerified: true,
  cleanupRunning: false,
};

it.each([VirtualMachineResourceNode, ContainerResourceNode])(
  "keeps runtime evidence and return progress distinct for %s",
  (Node) => {
    const project = (
      facts: Partial<EnvironmentLifecycleFacts>,
      runtimeObserved = true,
    ) =>
      new Node({
        lifecycle: { ...running, ...facts },
        runtimeObserved,
        runtimeLost: !runtimeObserved,
        provisioningFailed: false,
      }).status();
    expect(project({})).toMatchObject({ state: "running", phase: "running" });
    expect(project({}, false)).toMatchObject({
      state: null,
      phase: "awaiting_confirmation",
    });
    expect(project({ observedState: "stopped" })).toMatchObject({
      state: "stopped",
      phase: "stopped",
    });
    expect(project({ desiredState: "absent" }, false)).toMatchObject({
      state: null,
      phase: "return_pending",
    });
    expect(
      project({ desiredState: "absent", cleanupRunning: true }, false),
    ).toMatchObject({ state: null, phase: "reclaiming" });
    expect(
      project({ desiredState: "absent", cleanupStatus: "blocked" }, false),
    ).toMatchObject({ state: "error", phase: "cleanup_blocked" });
    expect(
      project(
        {
          desiredState: "absent",
          observedState: "absent",
          cleanupStatus: "complete",
        },
        false,
      ),
    ).toMatchObject({ state: "stopped", phase: "released" });
  },
);
