import {
  runtimeToolBin,
  runtimeToolCli,
  runtimeToolSocket,
} from "@hitchlet/contracts/internal";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import { expect, it } from "vitest";
import {
  containerToolMounts,
  dockerToolStartup,
  matchesDockerToolStartup,
} from "../src/runtime-support.js";

it.each(["tenant", "validation"])(
  "configures the same managed Docker bootstrap for %s",
  (purpose) => {
    const plan = {
      identity: { purpose },
      runtimeConfig: {
        runtimeProfile: { toolSession: { required: ["python@3.14.11"] } },
      },
    } as ProvisionPlan;
    const image = {
      Config: {
        Entrypoint: ["/bin/sh", "/job"],
        Cmd: ["serve", "arg=1"],
        Env: ["PATH=/usr/bin", "VALUE=a=b"],
      },
    };
    expect(dockerToolStartup(plan, image)).toEqual({
      Entrypoint: [runtimeToolCli],
      Cmd: [
        "init",
        "--tool",
        "python@3.14.11",
        "--",
        "/bin/sh",
        "/job",
        "serve",
        "arg=1",
      ],
      Env: [
        `PATH=${runtimeToolBin}:/usr/bin`,
        "VALUE=a=b",
        `HITCHLET_TOOL_BIN=${runtimeToolBin}`,
        `HITCHLET_TOOL_SOCKET=${runtimeToolSocket}`,
        "HITCHLET_STARTUP_RECEIPT=1",
      ],
    });
    expect(
      dockerToolStartup({ ...plan, containerRole: "gateway" }, image),
    ).toEqual({});
    const config = dockerToolStartup(plan, image);
    expect(matchesDockerToolStartup(plan, image, config)).toBe(true);
    expect(
      matchesDockerToolStartup(plan, image, {
        ...config,
        Cmd: config.Cmd?.slice(0, -1).concat("arg=changed"),
      }),
    ).toBe(false);
    expect(
      matchesDockerToolStartup(plan, image, {
        ...config,
        Env: config.Env?.filter((value) => !value.startsWith("PATH=")),
      }),
    ).toBe(false);
  },
);

it("injects only the approved loader as a read-only file", () => {
  const rootSource = "/var/lib/hitchlet/allocations/lease-1";
  expect(
    containerToolMounts({ rootSource, loader: "ld-musl-aarch64.so.1" }),
  ).toMatchObject([
    { Source: rootSource, Target: "/opt/hitchlet-tools", ReadOnly: true },
    {
      Source: rootSource + "/.hitchlet/ld-musl-aarch64.so.1",
      Target: "/lib/ld-musl-aarch64.so.1",
      ReadOnly: true,
      BindOptions: { Propagation: "rprivate", NonRecursive: true },
    },
  ]);
});
