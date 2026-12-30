import type { DockerDesktopAssets } from "../../bootstrap/providers/runtime/docker-desktop-assets.js";
import type { VmEngineAssets } from "../../bootstrap/providers/runtime/vm-engine-assets.js";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  DeviceInventorySchema,
  DeviceConnectionInputSchema,
  DeviceConnectionViewSchema,
  DeviceSshEnrollmentSchema,
  DeviceSshEnrollmentResultSchema,
  type DeviceSshEnrollment,
  type DeviceSshEnrollmentResult,
  DeviceDialAddressSchema,
  DockerDesktopPlatformSchema,
  DockerDesktopArchitectureSchema,
  DeviceDockerAttachSchema,
  DeviceDockerBindingSchema,
} from "@hitchlet/contracts/admin";
import type {
  DeviceConnections,
  DeviceSessionPorts,
} from "@hitchlet/device-session";
import {
  bindDeviceControl,
  deviceCredentialHash,
} from "../device-channel/control.js";
import type { DeviceChannels } from "../device-channel/channels.js";
import type { EngineDeployment } from "@hitchlet/inventory";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { apiError, parseInput } from "./requests.js";

const binaryParams = z.object({
  os: z.enum(["linux", "macos", "windows"]),
  arch: z.enum(["aarch64", "arm64", "x86_64", "amd64", "AMD64", "ARM64"]),
});

type Options = {
  deviceInventory: (
    id: string,
  ) => Promise<z.infer<typeof DeviceInventorySchema> | undefined>;
  session: DeviceSessionPorts;
  selfEnrollment: boolean;
  insecureWs: boolean;
  connections: Pick<
    DeviceConnections,
    "list" | "apply" | "observedInbound" | "hasTarget"
  >;
  enrollOverSsh: (
    input: DeviceSshEnrollment,
  ) => Promise<DeviceSshEnrollmentResult>;
  enrollmentId: (identity: string) => Promise<string | undefined>;
  binaryDirectory: string | undefined;
  vmEngineAssets?: VmEngineAssets;
  desktopAssets?: DockerDesktopAssets;
  deviceChannels: DeviceChannels;
  engines: Pick<EngineDeployment, "attach">;
  requireAdmin: IdentifyRequest;
};

export function registerDeviceChannelRoutes(
  app: FastifyInstance,
  {
    deviceInventory,
    session,
    connections,
    enrollOverSsh,
    enrollmentId,
    selfEnrollment,
    insecureWs,
    binaryDirectory,
    vmEngineAssets,
    desktopAssets,
    deviceChannels,
    engines,
    requireAdmin,
  }: Options,
): void {
  const machineParams = z.object({ id: z.uuid() });
  app.get("/v1/host-enrollments/device-connections", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    const targets = await Promise.all(
      connections.list().map(async (target) => {
        const id = await enrollmentId(target.identity);
        return {
          ...target,
          status:
            id && deviceChannels.commandState(id, []) === "ready"
              ? "online"
              : "waiting",
        };
      }),
    );
    return DeviceDialAddressSchema.array().parse(targets);
  });
  app.post("/v1/host-enrollments/ssh", async (request, reply) => {
    await requireAdmin(request, true);
    reply.header("Cache-Control", "no-store");
    const input = parseInput(DeviceSshEnrollmentSchema, request.body);
    return DeviceSshEnrollmentResultSchema.parse(await enrollOverSsh(input));
  });
  app.put(
    "/v1/host-enrollments/device-connections/:id",
    async (request, reply) => {
      await requireAdmin(request, true);
      const { id } = parseInput(machineParams, request.params);
      const settings = parseInput(DeviceConnectionInputSchema, request.body);
      reply.header("Cache-Control", "no-store");
      return DeviceConnectionViewSchema.parse(
        await connections.apply(id, settings),
      );
    },
  );
  app.get("/v1/machines/:id/device-inventory", async (request, reply) => {
    await requireAdmin(request);
    const { id } = parseInput(machineParams, request.params);
    const inventory = await deviceInventory(id);
    reply.header("Cache-Control", "no-store");
    if (!inventory)
      return reply.code(404).send(apiError(request.id, "not_found", false));
    return DeviceInventorySchema.parse({
      snapshot: inventory.snapshot,
      lastSeenAtMs: inventory.lastSeenAtMs,
    });
  });
  app.post("/v1/machines/:id/device-docker", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const { id } = parseInput(machineParams, request.params);
    const { engineId } = parseInput(DeviceDockerAttachSchema, request.body);
    reply.header("Cache-Control", "no-store");
    return DeviceDockerBindingSchema.parse(
      await engines.attach(id, engineId, actor.consumerId),
    );
  });
  if (binaryDirectory)
    app.get("/join/device/:os/:arch", async (request, reply) => {
      const { os, arch } = parseInput(binaryParams, request.params);
      const { runtime } = parseInput(
        z.object({ runtime: z.literal("pwsh").optional() }),
        request.query,
      );
      if (runtime && os !== "windows")
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const architecture = ["aarch64", "arm64", "ARM64"].includes(arch)
        ? "arm64"
        : "amd64";
      const filename = `hitchlet-${os}-${architecture}${os === "windows" ? ".exe" : ""}`;
      const path = join(
        binaryDirectory,
        filename + (runtime ? ".pwsh.zip" : ""),
      );
      const artifact = await stat(path).catch(() => undefined);
      if (!artifact?.isFile())
        return reply.code(404).send(apiError(request.id, "not_found", false));
      return reply
        .header("Content-Length", artifact.size)
        .header("Cache-Control", "no-cache")
        .type("application/octet-stream")
        .send(createReadStream(path));
    });

  if (vmEngineAssets)
    app.get(
      "/join/vm-engine-assets/:provider/:digest/:asset",
      async (request, reply) => {
        const { provider, digest, asset } = parseInput(
          z.object({
            provider: z.enum(["hyperv", "tart"]),
            digest: z.string().regex(/^[a-f0-9]{64}$/),
            asset: z.enum(["runtime", "tart"]),
          }),
          request.params,
        );
        const content =
          asset === "tart" && provider !== "tart"
            ? undefined
            : await vmEngineAssets.open(provider, digest, asset);
        if (!content)
          return reply.code(404).send(apiError(request.id, "not_found", false));
        return reply
          .header("Content-Length", content.bytes)
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .type("application/octet-stream")
          .send(content.stream);
      },
    );

  if (desktopAssets)
    app.get(
      "/join/docker-engine-assets/:os/:arch/:digest",
      async (request, reply) => {
        const { os, arch, digest } = parseInput(
          z.object({
            os: DockerDesktopPlatformSchema,
            arch: DockerDesktopArchitectureSchema,
            digest: z.string().regex(/^[a-f0-9]{64}$/),
          }),
          request.params,
        );
        const path = desktopAssets.path(os, arch, digest);
        const artifact = await stat(path).catch(() => undefined);
        if (!artifact?.isFile())
          return reply.code(404).send(apiError(request.id, "not_found", false));
        return reply
          .header("Content-Length", artifact.size)
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .type("application/octet-stream")
          .send(createReadStream(path));
      },
    );

  if (!insecureWs) return;
  function bearer(authorization: string | undefined) {
    return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? "")?.[1];
  }
  app.get("/v1/devices/streams/:id", { websocket: true }, (socket, request) => {
    const credential = bearer(request.headers.authorization);
    const parsed = machineParams.safeParse(request.params);
    if (
      !parsed.success ||
      !credential ||
      !deviceChannels.accept(
        parsed.data.id,
        deviceCredentialHash(credential),
        socket,
      )
    )
      socket.close(1008, "Device stream unavailable");
  });
  app.get("/v1/devices/connect", { websocket: true }, (socket, request) => {
    const credential = bearer(request.headers.authorization);
    if (!credential) {
      socket.close(1008, "Device credential required");
      return;
    }
    bindDeviceControl(
      socket,
      deviceCredentialHash(credential),
      session,
      deviceChannels,
      () => request.log.warn("Device channel request failed"),
      {
        allowFirstEnrollment: (identity) =>
          selfEnrollment && !connections.hasTarget(identity),
        connected(identity) {
          return connections.observedInbound(identity, () =>
            request.log.warn(
              { identity },
              "Could not persist device address withdrawal; retrying on sync",
            ),
          );
        },
      },
    );
  });
}
