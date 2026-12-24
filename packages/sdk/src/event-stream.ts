import { ResourceEventSchema, type ResourceEvent } from "@hitchlet/contracts";
import { applyEventStreamAuthorization, type SdkAuth } from "./auth.js";
import { ComputeClientError, createRecoveryReference } from "./recovery.js";
import { parseResponse } from "./response.js";

/**
 * Validates a persisted SSE cursor before opening a stream.
 * @param after - Decimal event identifier.
 */
export function validateEventCursor(after: string): void {
  if (!/^(0|[1-9][0-9]{0,18})$/.test(after))
    throw new ComputeClientError({
      code: "INVALID_REQUEST",
      message: "Invalid event cursor",
    });
}

/**
 * Builds request headers for one authenticated event stream connection.
 * @param after - Validated decimal event cursor.
 * @param auth - Configured SDK authentication mode.
 * @returns Headers carrying SSE negotiation, cursor and bearer credentials.
 */
export function eventStreamHeaders(
  after: string,
  auth: SdkAuth | undefined,
): Headers {
  const headers = new Headers({
    Accept: "text/event-stream",
    "Last-Event-ID": after,
  });
  applyEventStreamAuthorization(headers, auth, createRecoveryReference());
  return headers;
}

/**
 * Resolves fetch credential handling for the event stream.
 * @param auth - Configured SDK authentication mode.
 * @returns Whether the fetch implementation should include browser credentials.
 */
export function eventStreamCredentials(
  auth: SdkAuth | undefined,
): RequestCredentials {
  return auth?.kind === "cookie" ? "include" : "omit";
}

/**
 * Consumes an SSE response and dispatches validated resource events.
 * @param response - Fetch response for the event stream.
 * @param signal - Caller-owned abort signal for the stream.
 * @param onEvent - Callback receiving each validated resource event.
 * @param onConnected - Callback invoked once the stream is accepted.
 */
export async function readEventStream(
  response: Response,
  signal: AbortSignal,
  onEvent: (event: ResourceEvent) => void,
  onConnected: () => void,
): Promise<void> {
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.includes("text/event-stream")
  )
    throw new ComputeClientError({
      code: "EVENT_STREAM_DISCONNECTED",
      message: "Event stream unavailable",
      statusCode: response.status,
    });
  onConnected();
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder
        .decode(chunk.value, { stream: true })
        .replace(/\r\n/g, "\n");
      if (buffer.length > 1048576) throw new Error("SSE frame too large");
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data)
          onEvent(
            parseResponse(ResourceEventSchema, JSON.parse(data) as unknown),
          );
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
