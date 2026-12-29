import type { DockerContainerInspection } from "@hitchlet/contracts";

export const dockerArtifactReferenceLabel = "io.hitchlet.artifact.reference";

export function dockerObject(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? Object.fromEntries(Object.entries(input))
    : {};
}

function text(input: unknown): string | null {
  return typeof input === "string" && input ? input : null;
}

function strings(input: unknown): string[] {
  return Array.isArray(input)
    ? input.filter((item): item is string => typeof item === "string")
    : [];
}

function integer(input: unknown): number | null {
  return typeof input === "number" && Number.isSafeInteger(input)
    ? input
    : null;
}

function flag(input: unknown): boolean | null {
  return typeof input === "boolean" ? input : null;
}

export function projectDockerInspection(
  input: unknown,
): DockerContainerInspection {
  const container = dockerObject(input);
  const config = dockerObject(container.Config);
  const host = dockerObject(container.HostConfig);
  const network = dockerObject(container.NetworkSettings);
  const state = dockerObject(container.State);
  const nativeImage = text(config.Image);
  const labels = dockerObject(config.Labels);
  const status = text(state.Status);
  if (!nativeImage || !status)
    throw new Error("Docker container facts unavailable");
  const quota = integer(host.CpuQuota) ?? 0;
  const period = integer(host.CpuPeriod) ?? 0;
  const nanos = integer(host.NanoCpus) ?? 0;
  const memory = integer(host.Memory) ?? 0;
  const pids = integer(host.PidsLimit) ?? 0;
  const started = Date.parse(text(state.StartedAt) ?? "");
  const mounts = Array.isArray(container.Mounts) ? container.Mounts : [];
  const exited = status === "exited" || status === "dead";
  return {
    member: text(labels["io.hitchlet.member"]),
    image: text(labels[dockerArtifactReferenceLabel]) ?? nativeImage,
    imageId: text(container.Image),
    hostname: text(config.Hostname),
    workingDirectory: text(config.WorkingDir),
    executable: text(container.Path),
    environmentNames: [
      ...new Set(
        strings(config.Env)
          .map((entry) => entry.split("=", 1)[0]!)
          .filter(Boolean),
      ),
    ].sort(),
    user: text(config.User),
    privileged: flag(host.Privileged),
    readOnlyRoot: flag(host.ReadonlyRootfs),
    addedCapabilities: strings(host.CapAdd),
    droppedCapabilities: strings(host.CapDrop),
    noNewPrivileges: strings(host.SecurityOpt).some((option) =>
      /^no-new-privileges(?::|=)true$/.test(option),
    ),
    status,
    health: text(dockerObject(state.Health).Status),
    startedAt:
      Number.isFinite(started) && started > 0
        ? new Date(started).toISOString()
        : null,
    restartCount: integer(container.RestartCount),
    restartPolicy: text(dockerObject(host.RestartPolicy).Name),
    logDriver: text(dockerObject(host.LogConfig).Type),
    exitCode: exited ? integer(state.ExitCode) : null,
    oomKilled: flag(state.OOMKilled),
    cpuMillis:
      nanos > 0
        ? nanos / 1_000_000
        : quota > 0 && period > 0
          ? (1000 * quota) / period
          : null,
    memoryMiB: memory > 0 ? memory / 1_048_576 : null,
    pidsLimit: pids > 0 ? pids : null,
    networks: Object.entries(dockerObject(network.Networks)).map(
      ([name, endpoint]) => ({
        name,
        ipv4: text(dockerObject(endpoint).IPAddress),
        ipv6: text(dockerObject(endpoint).GlobalIPv6Address),
      }),
    ),
    ports: Object.entries(dockerObject(network.Ports)).flatMap(
      ([containerPort, entries]) =>
        (Array.isArray(entries) ? entries : []).flatMap((entry) => {
          const port = dockerObject(entry);
          const hostPort = text(port.HostPort);
          return hostPort
            ? [
                {
                  containerPort,
                  hostAddress: text(port.HostIp) ?? "",
                  hostPort,
                },
              ]
            : [];
        }),
    ),
    exposedPorts: Object.keys(dockerObject(config.ExposedPorts)),
    mounts: mounts.flatMap((entry: unknown) => {
      const mount = dockerObject(entry);
      const target = text(mount.Destination);
      const type = text(mount.Type);
      return target && type && typeof mount.RW === "boolean"
        ? [{ type, target, readOnly: !mount.RW }]
        : [];
    }),
  };
}
