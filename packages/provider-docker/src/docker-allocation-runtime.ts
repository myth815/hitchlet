import { setTimeout as delay } from "node:timers/promises";
import { DockerInspectionSchema } from "@hitchlet/contracts";
import { dockerObject, projectDockerInspection } from "./docker-inspection.js";
import type { InstancePowerAction } from "@hitchlet/contracts/admin";
import type { ProvisionIdentity } from "@hitchlet/execution-contract";
import type { DockerEngineTransport } from "./docker-transport.js";
import { containerOwnership } from "./docker-provider.js";

export interface DockerAllocationTarget {
  identity: ProvisionIdentity;
  nativeIds: readonly string[];
  engineId: string;
  contractHash: string;
}

/** Read and operate on the Docker containers owned by this allocation. */
export class DockerAllocationRuntime {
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
  private ownedContainer(id: string) {
    if (!this.target.nativeIds.includes(id))
      throw new Error("Container does not belong to the allocation");
    return this.inspect(id);
  }
  async container(id: string) {
    await this.verifyEngine();
    return this.ownedContainer(id);
  }
  async statistics(id: string) {
    const engine = await this.verifyEngine();
    const container = await this.ownedContainer(id);
    const stats: unknown = this.running(container)
      ? await this.get("containers/" + id + "/stats?stream=false&one-shot=true")
      : undefined;
    return { container, stats, engineTime: engine.SystemTime };
  }

  async hasArchiveEntry(id: string, path: string) {
    await this.container(id);
    const response = await this.transport.send({
      method: "HEAD",
      path: "containers/" + id + "/archive?path=" + encodeURIComponent(path),
      timeoutMs: 10000,
    });
    if (response.status === 404) return false;
    if (!response.ok)
      throw new Error("Docker archive entry could not be checked");
    return true;
  }

  async isRunning(id: string) {
    const state = dockerObject((await this.container(id)).State);
    if (state.Running === false && state.Pid === 0 && !state.Restarting)
      return false;
    if (state.Running === true) return true;
    throw new Error("Docker workload state could not be confirmed");
  }
  async workload() {
    const containers = await this.ownedContainers();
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

  async events(id: string, fromMs: number, untilMs: number) {
    if (!this.target.nativeIds.includes(id)) return [];
    const filters = encodeURIComponent(
      JSON.stringify({ container: [id], event: ["oom", "die", "kill"] }),
    );
    // Docker's API consumes fractional Unix seconds for native event bounds.
    const since = (fromMs / 1000).toFixed(3);
    const until = (untilMs / 1000).toFixed(3);
    const response = await this.transport.send({
      method: "GET",
      path: `events?since=${since}&until=${until}&filters=${filters}`,
      timeoutMs: 4000,
    });
    if (!response.ok) throw new Error("Docker events unavailable");
    return (await response.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => ({
        event: dockerObject(JSON.parse(line)),
        nanos: /"timeNano"\s*:\s*([0-9]{1,20})/u.exec(line)?.[1],
      }));
  }

  async command(id: string, arguments_: readonly string[], timeoutMs: number) {
    const container = await this.container(id);
    if (!this.running(container)) throw new Error("Container is stopped");
    const created = await this.transport.send({
      method: "POST",
      path: "containers/" + id + "/exec",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        User: "0:0",
        Cmd: arguments_,
      }),
      timeoutMs: 10000,
    });
    if (!created.ok) throw new Error("Docker command could not be created");
    const exec = dockerObject(await created.json()).Id;
    if (typeof exec !== "string" || !/^[a-f0-9]{64}$/u.test(exec))
      throw new Error("Invalid Docker command identity");
    const result = await this.transport.send({
      method: "POST",
      path: "exec/" + exec + "/start",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Detach: false, Tty: true }),
      timeoutMs,
    });
    if (!result.ok) throw new Error("Docker command failed");
    const output = await result.text();
    for (let check = 0; check < 5; check++) {
      const state = dockerObject(await this.get("exec/" + exec + "/json"));
      if (state.Running === false) {
        if (state.ExitCode !== 0) throw new Error("Docker command failed");
        return output.trim();
      }
      await delay(100);
    }
    throw new Error("Docker command completion unavailable");
  }
  private async ownedContainers() {
    await this.verifyEngine();
    return Promise.all(this.target.nativeIds.map((id) => this.inspect(id)));
  }
  async inspection() {
    const containers = (await this.ownedContainers()).map(
      projectDockerInspection,
    );
    return DockerInspectionSchema.parse({
      checkedAt: new Date().toISOString(),
      containers,
    });
  }
  private running(container: unknown) {
    const running = dockerObject(dockerObject(container).State).Running;
    if (typeof running !== "boolean")
      throw new Error("Docker container state unavailable");
    return running;
  }
  async state() {
    const results = (await this.ownedContainers()).map((container) =>
      this.running(container),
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
      const running = this.running(await this.inspect(id));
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
