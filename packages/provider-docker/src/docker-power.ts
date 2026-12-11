import type { InstancePowerAction } from "@hitchlet/contracts/admin";
import type { ProvisionIdentity } from "@hitchlet/execution-contract";
import type { DockerEngineTransport } from "./docker-transport.js";
import { containerOwnership } from "./docker-provider.js";

export interface DockerPowerTarget {
  identity: ProvisionIdentity;
  nativeIds: readonly string[];
  engineId: string;
  contractHash: string;
}

/** Native power only. No create, delete, network or filesystem mutation is exposed. */
export class DockerPower {
  constructor(
    private readonly transport: DockerEngineTransport,
    private readonly target: DockerPowerTarget,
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
    const data = await this.get("containers/" + id + "/json");
    const labels = containerOwnership(
      this.target.identity,
      this.target.contractHash,
    );
    if (
      data?.Id !== id ||
      !Object.entries(labels).every(
        ([key, value]) => data.Config?.Labels?.[key] === value,
      ) ||
      typeof data.State?.Running !== "boolean"
    )
      throw new Error("Docker power target changed");
    return data.State.Running as boolean;
  }
  async state() {
    if (
      (await this.get("info"))?.ID !== this.target.engineId ||
      !this.target.nativeIds.length
    )
      throw new Error("Docker engine identity changed");
    const results = await Promise.all(
      this.target.nativeIds.map((id) => this.inspect(id)),
    );
    return results.every(Boolean)
      ? "running"
      : results.every((r) => !r)
        ? "stopped"
        : "partial";
  }
  async power(action: InstancePowerAction, revalidate: () => Promise<void>) {
    const initial = await this.state();
    if (
      (action === "restart" || action === "forceRestart") &&
      initial !== "running"
    )
      throw new Error("Cannot restart a stopped container");
    const route = {
      shutdown: "stop?t=-1",
      restart: "restart?t=-1",
      wake: "start",
      forceShutdown: "kill?signal=SIGKILL",
      forceRestart: "restart?t=0",
    }[action];
    const stopping = action === "shutdown" || action === "forceShutdown";
    const ids = stopping
      ? [...this.target.nativeIds].reverse()
      : this.target.nativeIds;
    for (const id of ids) {
      const running = await this.inspect(id);
      if ((running && action === "wake") || (!running && stopping)) continue;
      if (!running && action !== "wake")
        throw new Error("Cannot restart a stopped container");
      await revalidate();
      const res = await this.transport.send({
        method: "POST",
        path: `containers/${id}/${route}`,
        timeoutMs: 60000,
      });
      if (!res.ok && res.status !== 304)
        throw new Error("Docker power action rejected");
    }
    const current = await this.state();
    if (current !== (stopping ? "stopped" : "running"))
      throw new Error("Docker power state not yet confirmed");
    return current;
  }
}
