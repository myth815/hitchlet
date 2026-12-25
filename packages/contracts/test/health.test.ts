import { describe, expect, it } from "vitest";
import { HealthResponseSchema } from "../src/health.js";

describe("health response contract", () => {
  it("accepts controller health with the execution mode and recovery state", () => {
    expect(
      HealthResponseSchema.parse({
        status: "ok",
        executionMode: "simulator",
        recoveryState: "ready",
      }),
    ).toEqual({
      status: "ok",
      executionMode: "simulator",
      recoveryState: "ready",
    });
  });
  it("accepts Portainer execution mode in the shared health response", () => {
    expect(
      HealthResponseSchema.parse({
        status: "ok",
        executionMode: "docker",
        recoveryState: "ready",
      }).executionMode,
    ).toBe("docker");
  });
  it("accepts Tart execution mode in the shared health response", () => {
    expect(
      HealthResponseSchema.parse({
        status: "ok",
        executionMode: "tart",
        recoveryState: "ready",
      }).executionMode,
    ).toBe("tart");
  });
  it("rejects unknown or invalid health data", () => {
    expect(
      HealthResponseSchema.safeParse({
        status: "ok",
        simulator: "ready",
      }).success,
    ).toBe(false);
    expect(
      HealthResponseSchema.safeParse({
        status: "ok",
        executionMode: "disabled",
        recoveryState: "unavailable",
        extra: true,
      }).success,
    ).toBe(false);
  });
});
