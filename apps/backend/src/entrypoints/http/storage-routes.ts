import { Readable } from "node:stream";
import {
  PageQuerySchema,
  StorageVersionListQuerySchema,
  StorageReferenceListQuerySchema,
  StorageByteRangeSchema,
  StorageReadRequestSchema,
  StorageStreamMetadataSchema,
  type StorageByteRange,
  type StorageContentStream,
  type StorageResourceRef,
} from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AuthFailure, type IdentifyRequest } from "./http-authenticator.js";
import {
  apiError,
  normalizeLimitQuery,
  parseInput,
  uuidParam,
} from "./requests.js";
import type { ConsumerStorage } from "../../workflows/manage-storage/consumer-storage.js";

const root = "/v1/storage";
const uuid = z.uuid();
const directoryQuery = PageQuerySchema.extend({
  kind: z.enum(["directory", "file"]),
  path: z.string().optional(),
  slotKind: z.enum(["system", "workspace"]).optional(),
  slotId: uuid.optional(),
}).strict();
const referenceQuery = PageQuerySchema.extend({
  versionId: uuid.optional(),
  checkoutId: uuid.optional(),
})
  .strict()
  .refine(({ versionId, checkoutId }) => !(versionId && checkoutId));

function rangeHeader(
  value: string | string[] | undefined,
): StorageByteRange | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ApplicationError("invalid_request");
  const range = /^bytes=(\d+)-(\d*)$/u.exec(value);
  const suffix = /^bytes=-(\d+)$/u.exec(value);
  const parsed = StorageByteRangeSchema.safeParse(
    range
      ? {
          start: Number(range[1]),
          ...(range[2] ? { endInclusive: Number(range[2]) } : {}),
        }
      : suffix
        ? { suffixLength: Number(suffix[1]) }
        : null,
  );
  if (!parsed.success) throw new ApplicationError("invalid_request");
  return parsed.data;
}

async function stream(
  reply: FastifyReply,
  content: StorageContentStream,
): Promise<FastifyReply> {
  try {
    const metadata = StorageStreamMetadataSchema.parse(content.metadata);
    const name = encodeURIComponent(metadata.fileName).replace(
      /[!'()*]/gu,
      (value) => "%" + value.charCodeAt(0).toString(16).toUpperCase(),
    );
    reply
      .header("Cache-Control", "no-store")
      .header("Content-Type", metadata.contentType)
      .header("Content-Disposition", "attachment; filename*=UTF-8''" + name)
      .header("Accept-Ranges", metadata.acceptRanges ? "bytes" : "none");
    if (metadata.representation)
      reply.header(
        "X-Hitchlet-Storage-Representation",
        metadata.representation,
      );
    if (metadata.contentLength !== undefined)
      reply.header("Content-Length", String(metadata.contentLength));
    if (metadata.contentRange)
      reply
        .header(
          "Content-Range",
          "bytes " +
            metadata.contentRange.start +
            "-" +
            metadata.contentRange.endInclusive +
            "/" +
            metadata.contentRange.totalBytes,
        )
        .code(206);
    return reply.send(
      Readable.fromWeb(content.body as Parameters<typeof Readable.fromWeb>[0]),
    );
  } catch (error) {
    if (!content.body.locked) await content.body.cancel().catch(() => {});
    throw error;
  }
}

function idempotencyKey(request: FastifyRequest): string {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || !key || key.length > 200)
    throw new ApplicationError("invalid_request");
  parseInput(z.object({}).strict(), request.body ?? {});
  return key;
}

/** Storage is a consumer-owned resource read/write API, not an administrative inventory. */
export function registerStorageRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  storage: ConsumerStorage,
): void {
  type Operation = (
    owner: string,
    request: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<unknown>;
  const route =
    (write: boolean, operation: Operation) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = await identify(request, write);
      if (
        !actor.scopes.includes(write ? "tickets:write" : "tickets:read") ||
        (write && actor.role === "viewer")
      )
        throw new AuthFailure("forbidden");
      reply.header("Cache-Control", "no-store");
      try {
        return await operation(actor.consumerId, request, reply);
      } catch (error) {
        if (error instanceof CheckoutStorageError) {
          const code: string = error.code;
          const status =
            code === "not_found"
              ? 404
              : code === "storage_unavailable"
                ? 503
                : code === "storage_content_unsupported"
                  ? 422
                  : code.startsWith("storage_range_")
                    ? 416
                    : 409;
          if (
            status === 416 &&
            "totalBytes" in error &&
            typeof error.totalBytes === "number"
          )
            reply.header("Content-Range", "bytes */" + error.totalBytes);
          return reply
            .code(status)
            .send(apiError(request.id, code, status === 503));
        }
        if (
          error instanceof ApplicationError &&
          error.code === "invalid_request"
        )
          return reply.code(400).send(apiError(request.id, error.code, false));
        throw error;
      }
    };
  app.get(
    root + "/versions",
    route(false, (owner, request) =>
      storage.listVersions(
        owner,
        parseInput(
          StorageVersionListQuerySchema,
          normalizeLimitQuery(request.query),
        ),
      ),
    ),
  );
  app.get(
    root + "/checkouts",
    route(false, (owner, request) => {
      const query = parseInput(
        PageQuerySchema,
        normalizeLimitQuery(request.query),
      );
      return storage.listCheckouts(owner, {
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
    }),
  );
  app.get(
    root + "/usage",
    route(false, (owner) => storage.usage(owner)),
  );
  app.get(
    root + "/references",
    route(false, (owner, request) => {
      const { versionId, checkoutId, ...page } = parseInput(
        referenceQuery,
        normalizeLimitQuery(request.query),
      );
      return storage.listReferences(
        owner,
        parseInput(StorageReferenceListQuerySchema, {
          ...page,
          ...(versionId
            ? { resource: { kind: "version", versionId } }
            : checkoutId
              ? { resource: { kind: "checkout", checkoutId } }
              : {}),
        }),
      );
    }),
  );
  app.delete(
    root + "/references/:referenceId",
    route(true, async (owner, request, reply) => {
      const result = await storage.release(
        owner,
        uuidParam(request.params, "referenceId"),
        idempotencyKey(request),
      );
      return reply.code(result.state === "completed" ? 200 : 202).send(result);
    }),
  );
  app.get(
    root + "/operations/:operationId",
    route(false, (owner, request) =>
      storage.getOperation(owner, uuidParam(request.params, "operationId")),
    ),
  );
  app.get(
    root + "/operations/:operationId/save-receipt",
    route(false, (owner, request) =>
      storage.getSaveReceipt(owner, uuidParam(request.params, "operationId")),
    ),
  );
  app.post(
    root + "/operations/:operationId/retry",
    route(true, async (owner, request, reply) => {
      idempotencyKey(request);
      const result = await storage.retry(
        owner,
        uuidParam(request.params, "operationId"),
      );
      return reply.code(result.state === "completed" ? 200 : 202).send(result);
    }),
  );
  for (const kind of ["version", "checkout"] as const) {
    const prefix =
      root + (kind === "version" ? "/versions/:id" : "/checkouts/:id");
    const resource = (request: FastifyRequest): StorageResourceRef => {
      const id = uuidParam(request.params, "id");
      return kind === "version"
        ? { kind, versionId: id }
        : { kind, checkoutId: id };
    };
    app.get(
      prefix,
      route(false, (owner, request) =>
        kind === "version"
          ? storage.getVersion(owner, uuidParam(request.params, "id"))
          : storage.getCheckout(owner, uuidParam(request.params, "id")),
      ),
    );
    app.get(
      prefix + "/files",
      route(false, async (owner, request, reply) => {
        const { slotKind, slotId, ...query } = parseInput(
          directoryQuery,
          normalizeLimitQuery(request.query),
        );
        if ((slotKind === "workspace") !== (slotId !== undefined))
          throw new ApplicationError("invalid_request");
        const range = rangeHeader(request.headers.range);
        if (query.kind === "directory" && range !== undefined)
          throw new ApplicationError("invalid_request");
        const input = parseInput(StorageReadRequestSchema, {
          ...query,
          resource: resource(request),
          ...(slotKind
            ? {
                slot:
                  slotKind === "system"
                    ? { kind: "system" }
                    : { kind: "workspace", slotId },
              }
            : {}),
          ...(range === undefined ? {} : { range }),
        });
        const result = await storage.read(owner, input);
        if (result.kind === "directory") return result;
        return stream(reply, result);
      }),
    );
    app.get(
      prefix + "/export",
      route(false, async (owner, request, reply) => {
        const range = rangeHeader(request.headers.range);
        return stream(
          reply,
          await storage.export(
            owner,
            resource(request),
            range === undefined ? {} : { range },
          ),
        );
      }),
    );
    app.post(
      prefix + "/derive",
      route(true, async (owner, request, reply) => {
        return reply
          .code(201)
          .send(
            await storage.derive(
              owner,
              resource(request),
              idempotencyKey(request),
            ),
          );
      }),
    );
    app.post(
      prefix + "/archive",
      route(true, async (owner, request, reply) => {
        const result = await storage.archive(
          owner,
          resource(request),
          idempotencyKey(request),
        );
        return reply
          .code(result.state === "completed" ? 200 : 202)
          .send(result);
      }),
    );
  }
}
