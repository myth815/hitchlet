import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import {
  ArtifactRegistryCredentialSchema,
  ArtifactRepositorySchema,
  defaultArtifactSourceId,
} from "@hitchlet/contracts";
import type {
  ArtifactSourceRecord,
  ArtifactSourceStore,
} from "@hitchlet/images";
import type {
  DockerImageRelay,
  DockerImageTarget,
} from "@hitchlet/provider-docker";
import type { SecretReader } from "@hitchlet/runtime-client";
import { z } from "zod";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import { createDockerRegistryService } from "./docker-registry-service.js";

const listenerReady = z.object({ ready: z.literal(true) }).strict();
const listenerClosed = z.object({ closed: z.literal(true) }).strict();

function sourceRepository(target: DockerImageTarget, origin: string) {
  const suffix = "@" + target.digest;
  if (!target.ref.endsWith(suffix)) return;
  const ref = target.ref.slice(0, -suffix.length);
  const [head, ...tail] = ref.split("/");
  if (!head) return;
  const explicit =
    tail.length > 0 &&
    (head.includes(".") || head.includes(":") || head === "localhost");
  const host = explicit ? head : "docker.io";
  const source = new URL(origin);
  if (!source.hostname || source.username || source.password) return;
  let repository = explicit ? tail.join("/") : ref;
  if (host === "docker.io" || host === "index.docker.io") {
    if (source.origin !== "https://registry-1.docker.io") return;
    if (!repository.includes("/")) repository = "library/" + repository;
  } else {
    let referenceOrigin: URL;
    try {
      referenceOrigin = new URL(source.protocol + "//" + host);
    } catch {
      return;
    }
    if (referenceOrigin.origin !== source.origin) return;
  }
  const parsed = ArtifactRepositorySchema.safeParse(repository);
  return parsed.success ? parsed.data : undefined;
}

function nativeReference(
  enrollmentId: string,
  engineId: string,
  target: DockerImageTarget,
) {
  const identity = createHash("sha256")
    .update(
      JSON.stringify([enrollmentId, engineId, target.ref, target.architecture]),
    )
    .digest();
  const address = `127.${128 + (identity.readUInt8(0) & 127)}.${identity.readUInt8(1)}.${1 + (identity.readUInt8(2) % 254)}:${49152 + (identity.readUInt16BE(3) & 16383)}`;
  const repository = "hitchlet/" + identity.toString("hex");
  return {
    address,
    repository,
    ref: `${address}/${repository}@${target.digest}`,
  };
}

/** Uses the Registry settings already administered by Hitchlet. A snapshot
 * avoids extra storage work on the successful direct path. */
export class DockerRegistryRelays implements ArtifactSourceStore {
  private source: ArtifactSourceRecord | undefined;
  private readonly active = new Map<string, Promise<void>>();

  constructor(
    private readonly store: ArtifactSourceStore,
    private readonly secrets: SecretReader,
    private readonly channels: DeviceChannels,
  ) {}

  async find(id: string) {
    const record = await this.store.find(id);
    if (record && id === defaultArtifactSourceId) this.observe(record);
    return record;
  }

  async save(record: ArtifactSourceRecord, expectedVersion: number) {
    const saved = await this.store.save(record, expectedVersion);
    if (saved && record.source.id === defaultArtifactSourceId)
      this.observe(record);
    return saved;
  }

  private observe(record: ArtifactSourceRecord) {
    if (!this.source || record.source.version >= this.source.source.version)
      this.source = record;
  }

  forDevice(enrollmentId: string, engineId: string): DockerImageRelay {
    const available = () =>
      this.channels.commandState(enrollmentId, ["docker.registry.open"]) ===
      "ready";
    return {
      reference: (target) =>
        nativeReference(enrollmentId, engineId, target).ref,
      requiresRelay: (target) =>
        Boolean(
          this.source?.credentialRef &&
            sourceRepository(target, this.source.source.origin) &&
            available(),
        ),
      mayRelay: (target) =>
        Boolean(
          this.source &&
            sourceRepository(target, this.source.source.origin) &&
            available(),
        ),
      withRegistry: async (target, signal, use) => {
        const source = this.source;
        const repository =
          source && sourceRepository(target, source.source.origin);
        if (!source || !repository)
          throw new Error(
            "The frozen Docker image does not belong to the configured Registry",
          );
        const native = nativeReference(enrollmentId, engineId, target);
        return this.exclusive(
          enrollmentId + "/" + native.address,
          signal,
          async () => {
            const credential = source.credentialRef
              ? ArtifactRegistryCredentialSchema.parse(
                  JSON.parse(await this.secrets.get(source.credentialRef)),
                )
              : undefined;
            const localCredential = credential
              ? {
                  username: "hitchlet",
                  password: randomBytes(24).toString("base64url"),
                }
              : undefined;
            const service = createDockerRegistryService(
              {
                origin: source.source.origin,
                repository,
                localRepository: native.repository,
                digest: target.digest,
                architecture: target.architecture,
                ...(credential ? { credential } : {}),
                ...(localCredential ? { localCredential } : {}),
              },
              signal,
            );
            return this.channels.withService(
              enrollmentId,
              signal,
              service.serve,
              (serviceId) =>
                this.channels.openStream(
                  enrollmentId,
                  (id) => ({
                    type: "docker.registry.open",
                    id,
                    serviceId,
                    engineId,
                    address: native.address,
                  }),
                  signal,
                  async (stream) => {
                    listenerReady.parse(await listenerReply(stream));
                    // Moby's URL decoder requires RFC 4648 padding.
                    const headers = localCredential
                      ? {
                          "X-Registry-Auth": Buffer.from(
                            JSON.stringify({
                              ...localCredential,
                              serveraddress: native.address,
                            }),
                          )
                            .toString("base64")
                            .replaceAll("+", "-")
                            .replaceAll("/", "_"),
                        }
                      : undefined;
                    try {
                      return await use(native.ref, headers);
                    } finally {
                      if (!stream.destroyed && !signal.aborted) {
                        try {
                          stream.write(Buffer.of(0));
                          listenerClosed.parse(await listenerReply(stream));
                        } catch {
                          // The command stream owns cleanup if the peer disconnected.
                        }
                      }
                    }
                  },
                  false,
                  AbortSignal.timeout(15_000),
                ),
            );
          },
        );
      },
    };
  }

  private async exclusive<T>(
    key: string,
    signal: AbortSignal,
    action: () => Promise<T>,
  ) {
    for (
      let pending = this.active.get(key);
      pending;
      pending = this.active.get(key)
    ) {
      signal.throwIfAborted();
      let abort: () => void = () => {};
      try {
        await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
          }),
        ]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    signal.throwIfAborted();
    let release = () => {};
    const completion = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.active.set(key, completion);
    try {
      return await action();
    } finally {
      this.active.delete(key);
      release();
    }
  }
}

async function listenerReply(stream: Duplex): Promise<unknown> {
  const deadline = setTimeout(
    () => stream.destroy(new Error("Docker Registry listener did not respond")),
    15_000,
  );
  try {
    let reply = "";
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      reply += Buffer.from(chunk).toString("utf8");
      if (reply.length > 128) break;
      if (!reply.endsWith("\n")) continue;
      return JSON.parse(reply) as unknown;
    }
    throw new Error("Docker Registry listener did not confirm its state");
  } finally {
    clearTimeout(deadline);
  }
}
