import { posix } from "node:path";
import {
  dockerToolSessionSchema,
  runtimeToolBin,
  runtimeToolCli,
  runtimeToolRoot,
  runtimeToolSocket,
} from "@hitchlet/contracts/internal";
import type { ProvisionPlan } from "@hitchlet/execution-contract";

function toolProfile(plan: ProvisionPlan): Record<string, unknown> {
  const profile = plan.runtimeConfig?.runtimeProfile;
  return (plan.identity.purpose === "tenant" ||
    plan.identity.purpose === "validation") &&
    plan.containerRole !== "gateway" &&
    typeof profile === "object" &&
    profile !== null
    ? (profile as Record<string, unknown>)
    : {};
}

export function dockerToolSession(plan: ProvisionPlan) {
  const { toolSession } = toolProfile(plan);
  return toolSession === undefined
    ? undefined
    : dockerToolSessionSchema.parse(toolSession);
}

export function hasDockerToolRoot(plan: ProvisionPlan): boolean {
  return (
    (plan.identity.purpose === "tenant" &&
      toolProfile(plan).toolPacksEnabled === true) ||
    dockerToolSession(plan) !== undefined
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

export type PreparedToolRoot = Readonly<{
  rootSource: string;
  loader?: string;
}>;

export function containerToolMounts(root: PreparedToolRoot | undefined) {
  if (!root) return [];
  const mounts = [containerToolRootMount(root.rootSource)];
  if (!root.loader) return mounts;
  return [
    ...mounts,
    {
      Type: "bind",
      Source: posix.join(root.rootSource, ".hitchlet", root.loader),
      Target: "/lib/" + root.loader,
      ReadOnly: true,
      BindOptions: { Propagation: "rprivate", NonRecursive: true },
    },
  ];
}

export function dockerToolStartup(
  plan: ProvisionPlan,
  image: Record<string, unknown>,
  environment?: Readonly<Record<string, string>>,
) {
  const session = dockerToolSession(plan);
  if (!session) return {};
  const config = image.Config;
  if (!config || typeof config !== "object")
    throw new Error("Docker image execution configuration is unavailable");
  const args = (value: unknown): string[] => {
    if (value === null || value === undefined) return [];
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === "string")
    )
      throw new Error("Invalid Docker image execution configuration");
    return value;
  };
  const command = [
    ...args("Entrypoint" in config ? config.Entrypoint : undefined),
    ...args("Cmd" in config ? config.Cmd : undefined),
  ];
  if (!command[0])
    throw new Error(
      "The Docker image has no tool-capable workload entry point",
    );
  const env = {
    ...Object.fromEntries(
      args("Env" in config ? config.Env : undefined).map((item) => {
        const end = item.indexOf("=");
        return end < 0 ? [item, ""] : [item.slice(0, end), item.slice(end + 1)];
      }),
    ),
    ...environment,
  };
  env.PATH =
    runtimeToolBin +
    ":" +
    (env.PATH ??
      "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
  env.HITCHLET_TOOL_BIN = runtimeToolBin;
  env.HITCHLET_TOOL_SOCKET = runtimeToolSocket;
  env.HITCHLET_STARTUP_RECEIPT = "1";
  const node = session.required.find(
    (tool) => tool === "node" || tool.startsWith("node@"),
  );
  if (node) env.HITCHLET_NODE_EXECUTABLE ??= runtimeToolBin + "/" + node;
  return {
    Entrypoint: [runtimeToolCli],
    Cmd: [
      "init",
      ...session.required.flatMap((tool) => ["--tool", tool]),
      "--",
      ...command,
    ],
    Env: Object.entries(env).map(([key, value]) => key + "=" + value),
  };
}

/** Verifies the managed entry point and its complete image command and environment. */
export function matchesDockerToolStartup(
  plan: ProvisionPlan,
  image: Record<string, unknown>,
  containerConfig: Record<string, unknown>,
  environment?: Readonly<Record<string, string>>,
): boolean {
  const expected = dockerToolStartup(plan, image, environment);
  if (!expected.Cmd) return true;
  const actualEnv = Array.isArray(containerConfig.Env)
    ? containerConfig.Env
    : [];
  return (
    JSON.stringify(containerConfig.Entrypoint) ===
      JSON.stringify(expected.Entrypoint) &&
    JSON.stringify(containerConfig.Cmd) === JSON.stringify(expected.Cmd) &&
    expected.Env.every((value) => actualEnv.includes(value))
  );
}
