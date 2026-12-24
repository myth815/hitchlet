import { FoundationEventStream } from "./foundation-event-stream.js";
import type { FastifyInstance } from "fastify";
import { EventQuerySchema } from "@hitchlet/contracts";
import { apiError, normalizeLimitQuery, parseInput } from "./requests.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { ResourceEventHistory } from "@hitchlet/audit";
/** Owns each authenticated event stream and closes it before the listener shuts down. */
export function registerEventRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  eventReader: ResourceEventHistory,
) {
  const eventStreams = new Set<() => void>();
  let closing = false;
  const closeEventStreams = () => {
    closing = true;
    for (const close of eventStreams) close();
    eventStreams.clear();
  };
  app.addHook("preClose", closeEventStreams);
  app.addHook("onClose", closeEventStreams);
  app.get("/v1/events", async (request, reply) => {
    const actor = await identify(request);
    if (!actor.scopes.includes("events:read"))
      return reply.code(403).send(apiError(request.id, "forbidden", false));
    const query = parseInput(
      EventQuerySchema,
      normalizeLimitQuery(request.query),
    );
    return eventReader.page(actor.consumerId, query);
  });
  app.get("/v1/events/stream", async (request, reply) => {
    const actor = await identify(request);
    if (closing)
      return reply
        .code(503)
        .header("Connection", "close")
        .send(apiError(request.id, "service_unavailable", true));
    if (!actor.scopes.includes("events:read"))
      return reply.code(403).send(apiError(request.id, "forbidden", false));
    const query = parseInput(
      EventQuerySchema,
      normalizeLimitQuery({
        ...(request.query as Record<string, unknown>),
        after:
          request.headers["last-event-id"] ??
          (request.query as Record<string, unknown>).after,
      }),
    );
    let after: string = query.after ?? "0";
    const stream: FoundationEventStream = new FoundationEventStream(reply.raw);
    const close: () => void = stream.dispose.bind(stream);
    eventStreams.add(close);
    request.raw.socket.once("close", close);
    try {
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      if (!(await stream.write("retry: 2000\n\n"))) return;
      while (stream.isOpen) {
        // Revalidate the original credential/session every poll. In particular,
        // logout and source credential revocation end an already-open stream.
        try {
          const current = await identify(request);
          if (
            current.consumerId !== actor.consumerId ||
            current.principalId !== actor.principalId
          )
            break;
        } catch {
          break;
        }
        const rows = await eventReader.readAfter(actor.consumerId, {
          ...query,
          after,
        });
        let hasEvents = false;
        for (const event of rows) {
          hasEvents = true;
          if (
            !(await stream.write(
              `id: ${event.id}\nevent: ${event.eventType}\ndata: ${JSON.stringify(event)}\n\n`,
            ))
          )
            break;
          after = event.id;
        }
        if (!stream.isOpen) break;
        if (!hasEvents && !(await stream.write(": keepalive\n\n"))) break;
        await stream.wait(hasEvents ? 0 : 1000);
      }
    } finally {
      close();
      eventStreams.delete(close);
      request.raw.socket.off("close", close);
      if (!reply.raw.destroyed) reply.raw.end();
    }
  });
}
