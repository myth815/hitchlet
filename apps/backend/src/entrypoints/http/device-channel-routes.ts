import type { DockerDesktopAssets } from "../../bootstrap/providers/runtime/docker-desktop-assets.js";
import type { VmEngineAssets } from "../../bootstrap/providers/runtime/vm-engine-assets.js";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  DeviceInventorySchema,
  DockerDesktopPlatformSchema,
  DockerDesktopArchitectureSchema,
  DeviceDockerAttachSchema,
  DeviceDockerBindingSchema,
} from "@hitchlet/contracts/admin";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import { bindDeviceControl } from "../../bootstrap/device-control-session.js";
import type { DeviceChannels } from "../../bootstrap/device-channels.js";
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
    binaryDirectory,
    vmEngineAssets,
    desktopAssets,
    deviceChannels,
    engines,
    requireAdmin,
  }: Options,
): void {
  const machineParams = z.object({ id: z.uuid() });
  app.get("/v1/machines/:id/device-inventory", async (request, reply) => {
    await requireAdmin(request);
    const { id } = parseInput(machineParams, request.params);
    const inventory = await deviceInventory(id);
    reply.header("Cache-Control", "no-store");
    if (!inventory)
      return reply.code(404).send(apiError(request.id, "not_found", false));
    return DeviceInventorySchema.parse(inventory);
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
      const architecture = ["aarch64", "arm64", "ARM64"].includes(arch)
        ? "arm64"
        : "amd64";
      const filename = `hitchlet-${os}-${architecture}${os === "windows" ? ".exe" : ""}`;
      const path = join(binaryDirectory, filename);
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

  function credentialHash(authorization: string | undefined) {
    const credential = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      authorization ?? "",
    )?.[1];
    return credential && createHash("sha256").update(credential).digest("hex");
  }
  app.get("/v1/devices/streams/:id", { websocket: true }, (socket, request) => {
    const credential = credentialHash(request.headers.authorization);
    const parsed = machineParams.safeParse(request.params);
    if (
      !parsed.success ||
      !credential ||
      !deviceChannels.accept(parsed.data.id, credential, socket)
    )
      socket.close(1008, "Device stream unavailable");
  });
  app.get("/v1/devices/connect", { websocket: true }, (socket, request) => {
    const credential = credentialHash(request.headers.authorization);
    if (!credential) {
      socket.close(1008, "Device credential required");
      return;
    }
    bindDeviceControl(socket, credential, session, deviceChannels, () =>
      request.log.warn("Device channel request failed"),
    );
  });
}
