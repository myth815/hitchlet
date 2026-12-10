import {
  DeviceDockerOpenSchema,
  DeviceDockerInstallSchema,
  DeviceDockerDiskSchema,
  DeviceDockerDiskResultSchema,
  DeviceDockerInstallResultSchema,
  EngineDeploymentDeferred,
  DeviceDockerRetireSchema,
  DeviceDockerRetireResultSchema,
} from "@hitchlet/contracts/admin";
import { DockerSocketTransport } from "@hitchlet/provider-docker";
import type { DeviceChannels } from "../../device-channels.js";

/** Docker operations carried by an authenticated device channel. */
export class DeviceDockerChannels {
  public constructor(private readonly channels: DeviceChannels) {}

  public transport(
    enrollmentId: string,
    engineId: string,
    cleanup = false,
  ): DockerSocketTransport {
    return new DockerSocketTransport((use, signal) =>
      this.channels.openStream(
        enrollmentId,
        (id) =>
          DeviceDockerOpenSchema.parse({ type: "docker.open", id, engineId }),
        signal,
        use,
        cleanup,
      ),
    );
  }

  public async install(enrollmentId: string, operationId: string) {
    let result;
    try {
      result = await this.channels.call(
        enrollmentId,
        (id) => ({ type: "docker.install", id }),
        AbortSignal.timeout(290_000),
        {
          request: DeviceDockerInstallSchema.parse({ operationId }),
          maxBytes: 4096,
          decode: (value) => DeviceDockerInstallResultSchema.parse(value),
        },
      );
    } catch (error) {
      throw new EngineDeploymentDeferred(
        "Docker install is waiting for its device",
        { cause: error },
      );
    }
    if (result.type === "failed")
      throw new Error("Device could not install Docker");
    return {
      nativeId: result.nativeId,
      version: result.version,
      managed: result.managed,
    };
  }

  public async retire(
    enrollmentId: string,
    engineId: string,
    operationId: string,
  ) {
    const receipt = await this.channels.call(
      enrollmentId,
      (id) => ({ type: "docker.retire", id }),
      AbortSignal.timeout(100_000),
      {
        request: DeviceDockerRetireSchema.parse({ engineId, operationId }),
        maxBytes: 4096,
        decode: (value) => DeviceDockerRetireResultSchema.parse(value),
      },
    );
    return receipt.type;
  }

  public async disk(enrollmentId: string, engineId: string) {
    const receipt = await this.channels.call(
      enrollmentId,
      (id) => ({ type: "docker.disk", id }),
      AbortSignal.timeout(10_000),
      {
        request: DeviceDockerDiskSchema.parse({ engineId }),
        maxBytes: 4096,
        decode: (value) => DeviceDockerDiskResultSchema.parse(value),
      },
    );
    if (receipt.type === "failed")
      throw new Error("Device could not verify Docker image-store capacity");
    return receipt;
  }
}
