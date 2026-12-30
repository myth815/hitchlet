import { isIPv4 } from "node:net";
import type { ProvisionPlan } from "@hitchlet/execution-contract";

export const projectLabel = "io.hitchlet.project.control";
export const initName = "hitchlet-init";

export function controlRule(origin: string) {
  const url = new URL(origin);
  if (
    !isIPv4(url.hostname) ||
    !["https:", "http:"].includes(url.protocol) ||
    url.origin !== origin
  )
    throw new Error("Expected a dedicated IPv4 endpoint origin");
  return {
    cidr: url.hostname + "/32",
    protocol: "tcp" as const,
    ports: [Number(url.port || (url.protocol === "https:" ? 443 : 80))],
    destinationScope: "host" as const,
  };
}

export function projectStartup(
  plan: ProvisionPlan,
  config: Record<string, unknown>,
) {
  const args = (value: unknown): string[] => {
    if (value == null) return [];
    if (!Array.isArray(value) || value.some((x) => typeof x !== "string"))
      throw new Error("Invalid project command");
    return value;
  };
  const command = [...args(config.Entrypoint), ...args(config.Cmd)];
  if (
    !command[0] ||
    config.Healthcheck ||
    plan.accessProtocol !== "none" ||
    plan.containerGroup ||
    plan.resolved.network.enforcement !== "docker_iptables"
  )
    throw new Error("Unsupported project workload startup");
  return {
    Entrypoint: ["/" + initName],
    Cmd: command,
    StopSignal: "SIGTERM",
    Healthcheck: { Test: ["NONE"] },
  };
}

export function projectPid(top: Record<string, unknown>, pid: unknown): string {
  const rows = top.Processes;
  if (typeof pid !== "number" || pid <= 1 || !Array.isArray(rows))
    throw new Error("Missing project process");
  const row = rows.find((r) => Array.isArray(r) && r[0] === String(pid));
  if (!row || typeof row[1] !== "string" || !row[1])
    throw new Error("Project PID changed");
  return row[1];
}
