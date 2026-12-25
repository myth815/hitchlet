import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  ArtifactSourceIdSchema,
  PublishArtifactSchema,
  SaveArtifactSourceSchema,
  VmTemplateDownloadSchema,
  type PublishArtifact,
  type SourceArtifact,
} from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { ArtifactRegistryError, type ArtifactSources } from "@hitchlet/images";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { apiError, parseInput } from "./requests.js";

const sourceParams = z.object({ sourceId: ArtifactSourceIdSchema });
const catalogueQuery = z.object({ display: z.literal("1").optional() });
const root = "/v1/admin/artifact-sources";
const uploadHeader = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/u)
  .max(7000);
const publicationVersion = z
  .string()
  .regex(/^(?:"[1-9][0-9]*"|[1-9][0-9]*)$/u)
  .transform((value) => Number(value.replaceAll('"', "")))
  .pipe(z.number().int().positive());

/**
 * Exposes catalogue reads, source changes and verification through existing administrator authorization.
 * @param app - Controller HTTP entry point.
 * @param sources - Source catalogue.
 * @param requireAdmin - Existing administrator and CSRF authentication.
 */
export function registerArtifactSourceRoutes(
  app: FastifyInstance,
  sources: ArtifactSources,
  requireAdmin: (request: FastifyRequest, write?: boolean) => Promise<unknown>,
): void {
  app.addContentTypeParser(
    "application/octet-stream",
    (_request, body, done): void => done(null, body),
  );
  app.get(root, async (request: FastifyRequest, reply: FastifyReply) => {
    await requireAdmin(request);
    const { display } = parseInput(catalogueQuery, request.query);
    try {
      return reply
        .header("Cache-Control", "no-store")
        .send(await sources.catalogue(display === "1"));
    } catch (error) {
      return registryErrorReply(request, reply, error);
    }
  });
  app.get(root + "/:sourceId", async (request, reply) => {
    await requireAdmin(request);
    const { sourceId } = parseInput(sourceParams, request.params);
    return reply.send(await sources.settings(sourceId));
  });
  app.put(
    root + "/:sourceId",
    async (request: FastifyRequest, reply: FastifyReply) => {
      await requireAdmin(request, true);
      const { sourceId } = parseInput(sourceParams, request.params);
      return reply.send(
        await sources.save(
          sourceId,
          parseInput(SaveArtifactSourceSchema, request.body),
        ),
      );
    },
  );
  app.get(root + "/:sourceId/templates/download", async (request, reply) => {
    await requireAdmin(request);
    const { sourceId } = parseInput(sourceParams, request.params);
    const input = parseInput(VmTemplateDownloadSchema, request.query);
    try {
      const file = await sources.downloadTemplate(sourceId, input);
      return reply
        .header("Cache-Control", "no-store")
        .header("Content-Disposition", `attachment; filename="${file.name}"`)
        .header("Content-Length", file.size)
        .header("Docker-Content-Digest", file.digest)
        .type("application/octet-stream")
        .send(file.body);
    } catch (error) {
      return registryErrorReply(request, reply, error);
    }
  });
  app.get(
    root + "/:sourceId/check",
    async (request: FastifyRequest, reply: FastifyReply) => {
      await requireAdmin(request);
      const { sourceId } = parseInput(sourceParams, request.params);
      return reply.send(await sources.check(sourceId));
    },
  );
  app.post(
    root + "/:sourceId/publications",
    async (request: FastifyRequest, reply: FastifyReply) => {
      await requireAdmin(request, true);
      const { sourceId } = parseInput(sourceParams, request.params);
      const expectedVersion = parseInput(
        publicationVersion,
        request.headers["if-match"],
      );
      const encoded: string = parseInput(
        uploadHeader,
        request.headers["x-hitchlet-artifact"],
      );
      const input: PublishArtifact = parseInput(
        PublishArtifactSchema,
        decodeDeclaration(encoded),
      );
      if (!(request.body instanceof Readable))
        throw new ApplicationError("invalid_request");
      return artifactReply(
        request,
        reply,
        publishUpload(sources, sourceId, expectedVersion, input, request.body),
      );
    },
  );
}

/**
 * Spools and hashes a raw upload before invoking the source catalogue.
 * @param sources - Source catalogue.
 * @param sourceId - Selected origin.
 * @param expectedVersion - Version of the selected Registry configuration.
 * @param input - Validated declaration and file name.
 * @param upload - Stream from the authorized HTTP request.
 * @returns The published manifest evidence.
 */
async function publishUpload(
  sources: ArtifactSources,
  sourceId: string,
  expectedVersion: number,
  input: PublishArtifact,
  upload: Readable,
): Promise<SourceArtifact> {
  const { version, maxLayerBytes } = await sources.publicationTarget(
    sourceId,
    expectedVersion,
  );
  const directory: string = await mkdtemp(join(tmpdir(), "hitchlet-oci-"));
  const path: string = join(directory, "blob");
  const hash = createHash("sha256");
  let length: number = 0;
  const digestStream: Transform = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback): void {
      length += chunk.length;
      if (maxLayerBytes !== undefined && length > maxLayerBytes) {
        callback(new ArtifactUploadTooLarge());
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      upload,
      digestStream,
      createWriteStream(path, { mode: 0o600, flags: "wx" }),
    );
    if (length === 0) throw new ApplicationError("invalid_request");
    return await sources.publish(sourceId, version, input, {
      // Node 24 file-backed Blob sizes truncate at 32 bits. Keep the wire
      // length and reopen the private spool for each authenticated PUT attempt.
      bytes: {
        size: length,
        stream: () =>
          Readable.toWeb(createReadStream(path)) as ReturnType<Blob["stream"]>,
      },
      digest: "sha256:" + hash.digest("hex"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Signals that a single-layer upload exceeded the supported publisher limit. */
class ArtifactUploadTooLarge extends Error {}

/**
 * Maps upstream outcomes into the existing API error envelope.
 * @param request - Current request.
 * @param reply - Controller response.
 * @param pending - Ongoing registry and catalogue operation.
 * @returns Created artifact evidence or a bounded error response.
 */
async function artifactReply(
  request: FastifyRequest,
  reply: FastifyReply,
  pending: Promise<SourceArtifact>,
): Promise<FastifyReply> {
  // The Registry may still be receiving a large layer after the SDK's upload
  // is complete. HTTP 102 keeps the client waiting for the final publication receipt.
  const progress = setInterval(() => {
    if (!reply.raw.destroyed && !reply.raw.headersSent)
      reply.raw.writeProcessing();
  }, 60_000);
  progress.unref();
  const stopProgress = () => clearInterval(progress);
  reply.raw.once("close", stopProgress);
  try {
    return reply.code(201).send(await pending);
  } catch (error) {
    if (error instanceof ArtifactUploadTooLarge)
      return reply
        .code(413)
        .send(apiError(request.id, "artifact_layer_too_large", false));
    return registryErrorReply(request, reply, error);
  } finally {
    stopProgress();
    reply.raw.off("close", stopProgress);
  }
}

function registryErrorReply(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (!(error instanceof ArtifactRegistryError)) throw error;
  const status: number =
    error.reason === "artifact_tag_conflict"
      ? 409
      : error.reason === "artifact_missing"
        ? 404
        : error.reason === "artifact_invalid" ||
            error.reason === "artifact_unsupported"
          ? 422
          : 502;
  return reply
    .code(status)
    .send(
      apiError(
        request.id,
        error.reason,
        error.reason === "registry_unavailable",
      ),
    );
}

/**
 * Parses upload metadata separately from the streamed payload.
 * @param encoded - UTF-8 JSON encoded as base64url.
 * @returns Input for schema validation.
 */
function decodeDeclaration(encoded: string): unknown {
  try {
    return JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw new ApplicationError("invalid_request");
  }
}
