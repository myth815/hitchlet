import type { ProvisionIdentity } from "@hitchlet/execution-contract";
import type { DockerEngineTransport } from "./docker-transport.js";
import { containerOwnership } from "./docker-provider.js";

function dockerObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

export interface DockerAllocationTarget {
  identity: ProvisionIdentity;
  nativeIds: readonly string[];
  engineId: string;
  contractHash: string;
}

/** Verifies and expands the running Docker workload owned by the original lease. */
export class DockerLeaseMemoryRuntime {
  constructor(
    private readonly transport: DockerEngineTransport,
    private readonly target: DockerAllocationTarget,
  ) {}
  private async get(path: string) {
    const res = await this.transport.send({
      method: "GET",
      path,
      timeoutMs: 10000,
    });
    if (!res.ok) throw new Error("Docker inventory unavailable");
    return res.json();
  }
  private async inspect(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new Error("Expected a full Docker container ID");
    const data = dockerObject(await this.get("containers/" + id + "/json"));
    const labels = containerOwnership(
      this.target.identity,
      this.target.contractHash,
    );
    const actualLabels = dockerObject(dockerObject(data.Config).Labels);
    if (
      data.Id !== id ||
      !Object.entries(labels).every(
        ([key, value]) => actualLabels[key] === value,
      )
    )
      throw new Error("Docker allocation target changed");
    return data;
  }
  private async verifyEngine() {
    const engine = dockerObject(await this.get("info"));
    if (engine.ID !== this.target.engineId || !this.target.nativeIds.length)
      throw new Error("Docker engine identity changed");
    return engine;
  }
  private workloadId(containers: readonly Record<string, unknown>[]) {
    const member =
      containers.find(
        (container) =>
          dockerObject(dockerObject(container.Config).Labels)[
            "io.hitchlet.member"
          ] === "workload",
      ) ?? (containers.length === 1 ? containers[0] : undefined);
    if (!member || typeof member.Id !== "string")
      throw new Error("Allocation workload is unavailable");
    return member.Id;
  }

  private async ownedContainers() {
    await this.verifyEngine();
    return Promise.all(this.target.nativeIds.map((id) => this.inspect(id)));
  }
  /** Raises the original workload limit after capacity for the group is reserved. */
  async growMemory(
    confirmedMiB: number,
    targetMiB: number,
    gatewayMemoryMiB: number,
    revalidate: () => Promise<void>,
  ) {
    const containers = await this.ownedContainers();
    const workload = this.workloadId(containers);
    const unit = 1024 * 1024;
    const memory = (container: Record<string, unknown>) => {
      const config = dockerObject(container.HostConfig);
      const bytes = Number(config.Memory);
      if (
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        bytes % unit !== 0 ||
        config.MemorySwap !== bytes
      )
        throw new Error("Docker memory reservation could not be verified");
      return bytes / unit;
    };
    const gateway = containers.find(({ Id }) => Id !== workload);
    if (
      gatewayMemoryMiB === 0
        ? containers.length !== 1
        : containers.length !== 2 ||
          !gateway ||
          dockerObject(dockerObject(gateway.Config).Labels)[
            "io.hitchlet.member"
          ] !== "gateway" ||
          memory(gateway) !== gatewayMemoryMiB
    )
      throw new Error("Docker memory no longer matches the frozen gateway");
    const current = containers.find(({ Id }) => Id === workload);
    if (!current || !this.running(current))
      throw new Error("Container is stopped");
    const total = memory(current) + gatewayMemoryMiB;
    if (total === targetMiB) return;
    if (total !== confirmedMiB || targetMiB <= total)
      throw new Error(
        "Docker memory limit changed outside the lease operation",
      );
    await revalidate();
    const bytes = (targetMiB - gatewayMemoryMiB) * unit;
    const response = await this.transport.send({
      method: "POST",
      path: `containers/${workload}/update`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Memory: bytes, MemorySwap: bytes }),
      timeoutMs: 10000,
    });
    if (!response.ok)
      throw new Error("Docker memory update could not be confirmed");
    await response.json();
    const observed = await this.ownedContainers();
    if (
      observed.reduce((sum, container) => sum + memory(container), 0) !==
        targetMiB ||
      observed.some((container) =>
        container.Id === workload
          ? memory(container) * unit !== bytes
          : container.Id !== gateway?.Id ||
            memory(container) !== gatewayMemoryMiB,
      )
    )
      throw new Error("Docker memory update was not read back");
  }

  private running(container: unknown) {
    const running = dockerObject(dockerObject(container).State).Running;
    if (typeof running !== "boolean")
      throw new Error("Docker container state unavailable");
    return running;
  }
}
