import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import type { AcquireClosedFacts } from "@hitchlet/contracts";
import {
  HealthResponseSchema,
  type HealthResponse,
} from "@hitchlet/contracts/health";
import {
  AcquireClosedError,
  AcquireRejectedError,
  AdmissionLimitError,
  ApplicationError,
  AuthFailure,
} from "@hitchlet/contracts/application-errors";
import { TicketWriteConflict } from "@hitchlet/tickets/termination";
import { openApiDocument } from "./openapi.js";
import { apiError } from "./requests.js";

/** Removes credentials from nested request metadata before logging. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /authorization|token|secret|password|credential|cookie/i.test(key)
          ? "[REDACTED]"
          : redact(item),
      ]),
    );
  }
  return value;
}

/** Infrastructure failures visible to the HTTP boundary. */
export type PersistenceFailure =
  | "paused"
  | "unavailable"
  | "stale"
  | "constraint";

/** HTTP settings chosen by the Controller composition root. */
interface HttpSettings {
  readonly LOG_LEVEL: string;
  readonly GUI_DIR: string;
  readonly EXECUTION_MODE: HealthResponse["executionMode"];
}

/** The HTTP shell accepts registered actions and health observations only. */
export interface AppRuntime {
  readonly logStream?: NodeJS.WritableStream | undefined;
  readonly recoveryState?:
    | (() => "ready" | "recovering" | "unavailable")
    | undefined;
  readonly classifyFailure?: (error: unknown) => PersistenceFailure | undefined;
  readonly register?: ((app: FastifyInstance) => void) | undefined;
}

/**
 * Builds the HTTP shell, registers the selected Controller endpoints and serves the GUI.
 * @param config - HTTP, logging and GUI settings.
 * @param runtime - Health, failure translation and route registration.
 * @returns The configured server, ready for the caller to start.
 */
export async function createHttpApp(
  config: HttpSettings,
  runtime: AppRuntime = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    genReqId: () => randomUUID(),
    logger: {
      level: config.LOG_LEVEL,
      serializers: {
        req: (request) => ({
          method: request.method,
          url: request.url.split("?")[0] ?? "/",
        }),
      },
      ...(runtime.logStream ? { stream: runtime.logStream } : {}),
      redact: {
        paths: ["req.headers.*"],
        censor: "[REDACTED]",
      },
    },
  });
  // Install the shared API envelope before registering routes or awaiting any
  // plugin compilation, so static-enabled and API-only apps behave identically.
  app.setErrorHandler((error, request, reply) => {
    const errorCode =
      error instanceof Error && "code" in error ? error.code : undefined;
    const failure = runtime.classifyFailure?.(error);
    const applicationStatus =
      error instanceof ApplicationError
        ? error.code === "forbidden"
          ? 403
          : error.code === "not_found"
            ? 404
            : error.code === "invalid_request" ||
                error.code === "environment_unsupported"
              ? 422
              : error.code === "queue_limit_exceeded"
                ? 429
                : error.code === "agent_epoch_conflict" ||
                    error.code === "generation_conflict" ||
                    error.code === "lease_version_conflict" ||
                    error.code === "ticket_version_conflict"
                  ? 412
                  : error.code === "storage_unavailable"
                    ? 503
                    : 409
        : undefined;
    const inputParserStatus =
      errorCode === "FST_ERR_CTP_INVALID_JSON_BODY" ||
      errorCode === "FST_ERR_CTP_EMPTY_JSON_BODY"
        ? 400
        : errorCode === "FST_ERR_CTP_BODY_TOO_LARGE"
          ? 413
          : errorCode === "FST_ERR_CTP_INVALID_MEDIA_TYPE"
            ? 415
            : undefined;
    const status =
      applicationStatus ??
      inputParserStatus ??
      (error instanceof AuthFailure
        ? error.code === "unauthenticated"
          ? 401
          : 403
        : error instanceof RangeError
          ? 422
          : failure === "paused" || failure === "unavailable"
            ? 503
            : error instanceof TicketWriteConflict || failure === "stale"
              ? 412
              : failure === "constraint"
                ? 409
                : 500);
    const code =
      error instanceof ApplicationError
        ? error.code
        : error instanceof AuthFailure
          ? error.code
          : status === 400 || status === 413 || status === 415 || status === 422
            ? "invalid_request"
            : status === 503
              ? failure === "paused"
                ? "admission_paused"
                : "storage_unavailable"
              : status === 412
                ? "version_conflict"
                : status === 409
                  ? "conflict"
                  : "internal_error";
    request.log.warn(
      {
        requestId: request.id,
        errorName: error instanceof Error ? error.name : "UnknownError",
        failure,
      },
      "request failed",
    );
    const envelope = apiError(request.id, code, status === 503);
    if (error instanceof AcquireClosedError) {
      return reply.code(409).send({
        error: {
          ...envelope.error,
          operationOutcome: error.operationOutcome,
          details: closedAcquireDetails(error.closed),
        },
      });
    }
    if (
      error instanceof AdmissionLimitError ||
      error instanceof AcquireRejectedError
    ) {
      const limit =
        error instanceof AdmissionLimitError
          ? error.limit
          : error.admissionLimit;
      return reply.code(status).send({
        error: {
          ...envelope.error,
          ...(limit ? { message: error.message, details: limit } : {}),
          ...(error instanceof AcquireRejectedError
            ? { operationOutcome: error.operationOutcome }
            : {}),
        },
      });
    }
    return reply.code(status).send(envelope);
  });
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 1024 * 1024, perMessageDeflate: false },
  });

  app.get("/healthz", async () =>
    HealthResponseSchema.parse({
      status: "ok",
      executionMode: config.EXECUTION_MODE,
      recoveryState: runtime.recoveryState?.() ?? "ready",
    }),
  );
  app.get("/v1/openapi.json", async () => openApiDocument());

  runtime.register?.(app);
  if (existsSync(config.GUI_DIR)) {
    await app.register(fastifyStatic, {
      root: path.resolve(config.GUI_DIR),
      prefix: "/",
      wildcard: false,
    });
    app.setNotFoundHandler(async (request, reply) => {
      if (
        request.url.startsWith("/v1/") ||
        request.url === "/v1" ||
        request.url.startsWith("/join/") ||
        request.url.startsWith("/healthz")
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const index = path.join(path.resolve(config.GUI_DIR), "index.html");
      if (existsSync(index))
        return reply.type("text/html").sendFile("index.html");
      return reply.code(404).send({ error: "Not Found" });
    });
  }
  if (!existsSync(config.GUI_DIR))
    app.setNotFoundHandler(async (request, reply) => {
      if (
        request.url.startsWith("/v1/") ||
        request.url === "/v1" ||
        request.url.startsWith("/healthz")
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      return reply.code(404).send(apiError(request.id, "not_found", false));
    });
  app.addHook("onRequest", async (request) => {
    request.log.debug(redact({ headers: request.headers }));
  });
  return app;
}

/**
 * Projects closed-key facts into the structured details of a late acquire error.
 * @param closed - Durable terminal facts of the original acquisition key.
 * @returns JSON-serializable error details.
 */
function closedAcquireDetails(
  closed: AcquireClosedFacts,
): Record<string, unknown> {
  const cleanup = closed.cleanup;
  return {
    ticketId: closed.ticketId,
    reason: closed.reason,
    closedAt: closed.closedAt,
    ...(cleanup === undefined
      ? {}
      : {
          cleanup: {
            releasedAt: cleanup.releasedAt,
            cleanupStatus: cleanup.cleanupStatus,
            terminalReason: cleanup.terminalReason,
            allocationIds: [...cleanup.allocationIds],
            operationIds: [...cleanup.operationIds],
          },
        }),
  };
}
