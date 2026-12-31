import { test, expect } from "vitest";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import {
  controlRule,
  projectPid,
  projectStartup,
} from "../src/project-start.js";
const plan = {
  accessProtocol: "none",
  resolved: { network: { enforcement: "docker_iptables" } },
} as ProvisionPlan;
test("preserves image command boundaries and disables early health checks", () => {
  const args = ["--port", "80", "$(not-a-shell)", "hello world"];
  const config = projectStartup(plan, {
    Entrypoint: ["/bin/start"],
    Cmd: args,
  });
  expect(config.Cmd).toEqual(["/bin/start", ...args]);
  expect(config.Healthcheck.Test).toEqual(["NONE"]);
  expect(() =>
    projectStartup(plan, {
      Cmd: ["app"],
      Healthcheck: { Test: ["CMD", "test"] },
    }),
  ).toThrow();
  expect(() => projectStartup(plan, { Entrypoint: [""] })).toThrow();
  expect(() =>
    projectStartup({ ...plan, accessProtocol: "ssh" }, { Cmd: ["app"] }),
  ).toThrow();
});
test("only the inspected PID counts, including when a probe runs in parallel", () => {
  const top = {
    Processes: [
      ["10", "probe"],
      ["21", "hitchlet-wait"],
    ],
  };
  expect(projectPid(top, 21)).toBe("hitchlet-wait");
  expect(() => projectPid(top, 42)).toThrow();
});
test("the host exception is a single control service", () => {
  expect(controlRule("https://192.0.2.2")).toEqual({
    cidr: "192.0.2.2/32",
    destinationScope: "host",
    protocol: "tcp",
    ports: [443],
  });
  expect(() => controlRule("https://192.0.2.2/path")).toThrow();
  expect(() => controlRule("https://example.org")).toThrow();
});
