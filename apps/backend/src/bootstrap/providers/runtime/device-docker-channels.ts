import {
  DeviceDockerOpenSchema,
  deviceSyncIntervalMs,
  DeviceDockerInstallSchema,
  DeviceDockerDesktopInstallSchema,
  DeviceDockerDiskSchema,
  type DockerDesktopArtifactSchema,
  DeviceDockerDiskResultSchema,
  DeviceDockerInstallResultSchema,
  EngineDeploymentDeferred,
  DockerEngineInstallConflict,
  DeviceDockerRetireSchema,
  DeviceDockerRetireResultSchema,
  type EngineDeploymentView,
  type EngineInstallOption,
  type HostInventorySnapshot,
} from "@hitchlet/contracts/admin";
import type { z } from "zod";
import type { EngineInventoryNode } from "@hitchlet/inventory";
import type { RuntimeNetworkStream } from "@hitchlet/runtime-client";
import { DockerSocketTransport } from "@hitchlet/provider-docker";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";

/** Docker operations carried by an authenticated device channel. */
export class DeviceDockerChannels {
  public constructor(private readonly channels: DeviceChannels) {}

  public installOption(
    view: EngineDeploymentView,
    snapshot: HostInventorySnapshot | undefined,
    nodes: readonly EngineInventoryNode[],
  ): EngineInstallOption | undefined {
    if (!view.available || !snapshot) return undefined;
    const desktop = snapshot.os === "macos" || snapshot.os === "windows";
    const removed = new Set(
      nodes
        .filter(
          (node) =>
            node.provider === "docker" &&
            node.retirement?.disposition === "removed",
        )
        .map((node) => node.nativeId),
    );
    const installed =
      view.operation?.phase === "registered" ||
      snapshot?.dockerEngines?.some(
        (engine) =>
          (desktop
            ? engine.source === "Docker Desktop" ||
              engine.source === "Docker Desktop Linux" ||
              engine.source === "Docker Desktop Windows"
            : engine.systemPackage) && !removed.has(engine.nativeId),
      );
    return {
      id: desktop ? "docker:desktop" : "docker:ubuntu-system",
      family: "docker",
      provider: "docker",
      name: desktop ? "Docker Desktop" : "Docker Engine（Ubuntu 系统包）",
      status:
        view.operation?.phase === "running"
          ? "installing"
          : installed
            ? "installed"
            : "available",
    };
  }

  // A renewable claim can outlive a lost open acknowledgement. Bound
  // only pairing, leaving the established stream on the caller's signal.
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
        AbortSignal.timeout(deviceSyncIntervalMs),
      ),
    );
  }

  /** Only the installed Runtime Agent on this Engine can receive the inner TLS session. */
  public networkStream(
    enrollmentId: string,
    engineId: string,
    agent: { id: string; port: number },
    cleanup: boolean,
  ): RuntimeNetworkStream | undefined {
    const type = "docker.network.open";
    // Only an explicit legacy capability list selects the original path.
    // A disconnected or failing device must not retry on Controller loopback.
    if (
      this.channels.commandState(enrollmentId, [type], cleanup) ===
      "driver_unavailable"
    )
      return;
    return async (action, signal, use) => {
      if (
        action.nativeEngineId !== engineId ||
        ("agentId" in action && action.agentId !== agent.id) ||
        (cleanup &&
          (action.kind === "network.ensure" ||
            action.kind === "prepare" ||
            action.kind === "checkout.prepare" ||
            action.kind === "checkout.qualify" ||
            action.kind === "probe"))
      )
        throw new Error("Invalid device Runtime operation");
      return this.channels.openStream(
        enrollmentId,
        (id) => ({
          type,
          id,
          engineId,
          expectedPort: agent.port,
          installationId: action.installationId,
          runtimeIdentityId: action.runtimeIdentityId,
          agentId: agent.id,
        }),
        signal,
        use,
        cleanup,
        AbortSignal.timeout(deviceSyncIntervalMs),
      );
    };
  }

  public async install(enrollmentId: string, operationId: string) {
    const command = "docker.install.checked";
    if (
      this.channels.commandState(enrollmentId, [command]) ===
      "driver_unavailable"
    )
      throw new DockerEngineInstallConflict("device_installer_update_required");
    let result;
    try {
      result = await this.channels.call(
        enrollmentId,
        (id) => ({ type: command, id }),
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
    if (result.type !== "ready") {
      if (result.type === "failed" && result.issue)
        throw new DockerEngineInstallConflict(result.issue);
      throw new Error("Device could not install Docker");
    }
    return {
      nativeId: result.nativeId,
      version: result.version,
      managed: result.managed,
    };
  }

  public async installDesktop(
    enrollmentId: string,
    operationId: string,
    artifact: z.output<typeof DockerDesktopArtifactSchema>,
    source?: () => Promise<import("node:stream").Readable>,
  ) {
    const command = "docker.install.desktop";
    const state = this.channels.commandState(enrollmentId, [command]);
    if (state === "driver_unavailable")
      throw new DockerEngineInstallConflict("device_installer_update_required");
    if (state === "offline")
      throw new EngineDeploymentDeferred(
        "Waiting for the Docker Desktop device",
        { retry: {} },
      );

    if (source) {
      try {
        await this.channels.stageAsset(
          enrollmentId,
          artifact,
          source,
          AbortSignal.timeout(300_000),
        );
      } catch (cause) {
        throw new EngineDeploymentDeferred(
          "Waiting for the Docker Desktop artifact",
          {
            cause,
            retry: { issue: "docker_desktop_artifact_unavailable" },
          },
        );
      }
    }
    const result = await this.channels
      .call(
        enrollmentId,
        (id) => ({ type: command, id }),
        AbortSignal.timeout(15_000),
        {
          request: DeviceDockerDesktopInstallSchema.parse({
            operationId,
            artifact,
          }),
          maxBytes: 4096,
          decode: (value) => DeviceDockerInstallResultSchema.parse(value),
        },
      )
      .catch((cause: unknown) => {
        throw new EngineDeploymentDeferred(
          "Waiting for the Docker Desktop device",
          { cause, retry: {} },
        );
      });
    if (result.type === "pending") {
      throw new EngineDeploymentDeferred("Docker Desktop is preparing", {
        retry: result.issue ? { issue: result.issue } : {},
      });
    }
    if (result.type === "failed") {
      if (result.issue) throw new DockerEngineInstallConflict(result.issue);
      throw new Error("Device could not install Docker Desktop");
    }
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
      (id) => ({ type: "docker.retire.checked", id }),
      AbortSignal.timeout(100_000),
      {
        request: DeviceDockerRetireSchema.parse({
          engineId,
          operationId,
          uninstall: true,
        }),
        maxBytes: 4096,
        decode: (value) => DeviceDockerRetireResultSchema.parse(value),
      },
    );
    return receipt.type;
  }

  public canUninstall(enrollmentId: string): boolean {
    return (
      this.channels.commandState(enrollmentId, ["docker.retire.checked"]) !==
      "driver_unavailable"
    );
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
