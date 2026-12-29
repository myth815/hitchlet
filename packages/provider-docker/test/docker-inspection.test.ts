import { describe, expect, it, vi } from "vitest";
import {
  DockerAllocationRuntime,
  type DockerAllocationTarget,
} from "@hitchlet/provider-docker";
import { containerOwnership } from "@hitchlet/provider-docker/provider";

const id = "a".repeat(64);
const target: DockerAllocationTarget = {
  identity: {
    allocationId: "allocation",
    installationId: "installation",
    operationId: "operation",
    generation: 1,
    controlVersion: 1,
    purpose: "tenant",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "revision",
  },
  nativeIds: [id],
  engineId: "engine",
  contractHash: "contract",
};

function runtime(
  engine = target.engineId,
  labels = containerOwnership(target.identity, target.contractHash),
  image = "alpine:3.22",
) {
  const send = vi.fn(async ({ path }: { path: string }) =>
    Response.json(
      path === "info"
        ? { ID: engine }
        : {
            Id: id,
            Image: "sha256:image-id",
            Path: "sh",
            Args: ["argument-should-not-appear"],
            Config: {
              Image: image,
              Env: ["TOKEN=private-value", "HOME=/workspace"],
              Labels: labels,
              User: "1000:1000",
            },
            State: { Status: "running", Running: true },
            HostConfig: {
              NanoCpus: 250_000_000,
              Memory: 268_435_456,
              Privileged: false,
              ReadonlyRootfs: true,
            },
            NetworkSettings: {
              Networks: { bridge: { IPAddress: "172.18.0.2" } },
              Ports: { "22/tcp": [{ HostPort: "2022", HostIp: "127.0.0.1" }] },
            },
            Mounts: [
              {
                Type: "volume",
                Destination: "/workspace",
                Source: "/host/private",
                RW: true,
              },
            ],
          },
    ),
  );
  return { send, adapter: new DockerAllocationRuntime({ send }, target) };
}

describe("Docker allocation inspection", () => {
  it("reports verified runtime facts without environment values, arguments or host paths", async () => {
    const { adapter } = runtime();
    const result = await adapter.inspection();
    expect(result?.containers[0]).toMatchObject({
      image: "alpine:3.22",
      environmentNames: ["HOME", "TOKEN"],
      cpuMillis: 250,
      memoryMiB: 256,
      networks: [{ name: "bridge", ipv4: "172.18.0.2" }],
      ports: [{ containerPort: "22/tcp", hostPort: "2022" }],
      mounts: [{ type: "volume", target: "/workspace", readOnly: false }],
    });
    expect(JSON.stringify(result)).not.toMatch(
      /private-value|argument-should-not-appear|host\/private/,
    );
  });

  it("reports the frozen artifact of a relayed Docker container", async () => {
    const digest = "sha256:" + "c".repeat(64);
    const artifact = "registry.example/project/image@" + digest;
    const local = "127.144.80.1:49951/hitchlet/fixture@" + digest;
    const { adapter } = runtime(
      target.engineId,
      {
        ...containerOwnership(target.identity, target.contractHash),
        "io.hitchlet.artifact.reference": artifact,
      },
      local,
    );
    const inspection = await adapter.inspection();
    expect(inspection?.containers[0]?.image).toBe(artifact);
    expect(JSON.stringify(inspection)).not.toContain(local);
  });

  it("checks both the daemon and the exact container's ownership", async () => {
    const other = runtime("another-engine");
    await expect(other.adapter.inspection()).rejects.toThrow(
      "engine identity changed",
    );
    expect(other.send).toHaveBeenCalledTimes(1);
    const foreign = runtime(target.engineId, {});
    await expect(foreign.adapter.inspection()).rejects.toThrow(
      "allocation target changed",
    );
  });
});
