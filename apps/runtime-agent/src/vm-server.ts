import https from "node:https";
import type { z } from "zod";
import {
  VM_RUNTIME_REQUEST_BYTES,
  type VmAllocationIdentity,
  type VmRuntimeExchangeResult,
} from "@hitchlet/contracts/internal";
import {
  createRuntimeHttpsServer,
  loadRuntimeServerCredentials,
  requestHasBearerToken,
  type ServerConfig,
} from "./http-transport.js";
import { withCommandDeadline } from "./command-exec.js";
import type { FileJournal } from "./journal.js";

const HTTP_REQUEST_TIMEOUT_MS = 15_000;

export type VmRuntimeServerConfig = ServerConfig &
  Readonly<{
    installationId: string;
    runtimeIdentityId: string;
    nativeRuntimeNamespaceId: string;
  }>;

type Binding = {
  requestNonce: string;
  installationId: string;
  runtimeIdentityId: string;
};
type ActionRequest<A> = Binding & {
  expectedNativeRuntimeNamespaceId?: string | undefined;
  controllerEpoch: number;
  deadline: string;
  action: A;
};
type VmRuntimeProtocol<A, R, F, Q extends Binding> = {
  actionRequest: z.ZodType<ActionRequest<A>>;
  actionResponse: z.ZodType;
  factsRequest: z.ZodType<Q>;
  factsResponse: z.ZodType;
  identity(action: A): VmAllocationIdentity;
  execute(action: A, controllerEpoch: number, signal?: AbortSignal): Promise<R>;
  facts(request: Q): Promise<F>;
};

/** Applies the same identity, ordering and reply rules across Runtime transports. */
export function createVmRuntimeOperations<
  A,
  R,
  F extends { nativeRuntimeNamespaceId: string },
  Q extends Binding,
>(
  config: Pick<
    VmRuntimeServerConfig,
    "installationId" | "runtimeIdentityId" | "nativeRuntimeNamespaceId"
  >,
  journal: FileJournal,
  protocol: VmRuntimeProtocol<A, R, F, Q>,
) {
  const { installationId, runtimeIdentityId, nativeRuntimeNamespaceId } =
    config;
  const allocationTails = new Map<string, Promise<unknown>>();
  const bound = (input: Binding) =>
    input.installationId === installationId &&
    input.runtimeIdentityId === runtimeIdentityId;

  return {
    async facts(json: unknown): Promise<VmRuntimeExchangeResult> {
      const parsed = protocol.factsRequest.safeParse(json);
      if (!parsed.success) return { status: 400 };
      if (!bound(parsed.data)) return { status: 409 };
      try {
        const facts = await protocol.facts(parsed.data);
        if (facts.nativeRuntimeNamespaceId !== nativeRuntimeNamespaceId)
          return { status: 409 };
        return {
          status: 200,
          body: protocol.factsResponse.parse({
            requestNonce: parsed.data.requestNonce,
            installationId,
            runtimeIdentityId,
            facts,
          }),
        };
      } catch {
        return { status: 409 };
      }
    },

    async action(
      json: unknown,
      signal?: AbortSignal,
    ): Promise<VmRuntimeExchangeResult> {
      const parsed = protocol.actionRequest.safeParse(json);
      if (!parsed.success) return { status: 400 };
      const { requestNonce, action, controllerEpoch, deadline } = parsed.data;
      if (
        !bound(parsed.data) ||
        (parsed.data.expectedNativeRuntimeNamespaceId !== undefined &&
          parsed.data.expectedNativeRuntimeNamespaceId !==
            nativeRuntimeNamespaceId)
      )
        return { status: 409 };
      const deadlineMs = Date.parse(deadline);
      if (deadlineMs <= Date.now()) return { status: 408 };

      const checkDeadline = () => {
        if (deadlineMs <= Date.now())
          throw new Error("vm_action_deadline_expired");
      };
      try {
        const { allocationId } = protocol.identity(action);
        const prior = allocationTails.get(allocationId) ?? Promise.resolve();
        const run = prior.then(async () => {
          checkDeadline();
          await journal.serialize(async () => {
            checkDeadline();
            if (controllerEpoch < journal.epoch)
              throw new Error("stale_controller_epoch");
            if (controllerEpoch > journal.epoch) {
              journal.setEpoch(controllerEpoch);
              await journal.save();
            }
          });
          checkDeadline();
          return withCommandDeadline(deadlineMs, () =>
            protocol.execute(action, controllerEpoch, signal),
          );
        });
        const tail = run.catch(() => undefined);
        allocationTails.set(allocationId, tail);
        let result;
        try {
          result = await run;
        } finally {
          if (allocationTails.get(allocationId) === tail)
            allocationTails.delete(allocationId);
        }
        return {
          status: 200,
          body: protocol.actionResponse.parse({
            requestNonce,
            installationId,
            runtimeIdentityId,
            result,
          }),
        };
      } catch (error) {
        return {
          status:
            error instanceof Error &&
            error.message === "vm_action_deadline_expired"
              ? 408
              : 409,
        };
      }
    },
  };
}

/** Authenticates HTTP requests and delegates their validated operation to the local driver. */
export async function createVmRuntimeServer(
  config: VmRuntimeServerConfig,
  backend: "tart" | "hyperv",
  operations: {
    facts(input: unknown): Promise<VmRuntimeExchangeResult>;
    action(
      input: unknown,
      signal?: AbortSignal,
    ): Promise<VmRuntimeExchangeResult>;
  },
): Promise<https.Server> {
  const credentials = await loadRuntimeServerCredentials(config);
  const token = credentials.token;
  const paths = {
    actions: `/v1/${backend}/actions`,
    facts: `/v1/${backend}/facts`,
  };

  const server = createRuntimeHttpsServer(credentials, (request, response) => {
    void (async () => {
      const action = request.url === paths.actions;
      if (
        request.method !== "POST" ||
        (!action && request.url !== paths.facts)
      ) {
        reply(response, 404);
        return;
      }
      if (!requestHasBearerToken(request, token)) {
        reply(response, 401);
        return;
      }
      const raw = await readBoundedBody(request);
      if (raw === "too_large") {
        reply(response, 413);
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        reply(response, 400);
        return;
      }
      const result =
        action && backend === "hyperv"
          ? await hyperVAction(response, operations, json)
          : action
            ? await operations.action(json)
            : await operations.facts(json);
      reply(response, result.status, result.body);
    })().catch(() => {
      if (!response.headersSent) reply(response, 500);
    });
  });
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

async function hyperVAction(
  response: import("node:http").ServerResponse,
  operations: Pick<Parameters<typeof createVmRuntimeServer>[2], "action">,
  input: unknown,
): Promise<VmRuntimeExchangeResult> {
  const abort = new AbortController();
  const disconnected = () => abort.abort();
  response.once("close", disconnected);
  if (response.destroyed) disconnected();
  try {
    return await operations.action(input, abort.signal);
  } finally {
    response.off("close", disconnected);
  }
}

async function readBoundedBody(
  request: import("node:http").IncomingMessage,
): Promise<string | "too_large"> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > VM_RUNTIME_REQUEST_BYTES) return "too_large";
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(
  response: import("node:http").ServerResponse,
  status: number,
  body?: unknown,
): void {
  response.writeHead(status, {
    "cache-control": "no-store",
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}
