import {
  RuntimeDockerCheckoutMaintenanceRequestSchema,
  RuntimeDockerCheckoutMaintenanceResultSchema,
  type RuntimeDockerCheckoutMaintenanceRequest,
  type RuntimeDockerCheckoutMaintenanceResult,
} from "@hitchlet/contracts/internal";
import {
  RuntimeDockerCheckoutRequestSchema,
  RuntimeDockerCheckoutResultSchema,
  type RuntimeDockerCheckoutRequest,
  type RuntimeDockerCheckoutResult,
} from "@hitchlet/contracts/internal";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import https from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity, connect as connectTls } from "node:tls";
import type { Duplex } from "node:stream";
import {
  MAX_RUNTIME_TIMER_MS,
  RuntimeConflictSchema,
  runtimeEngineWorkspaceRequestSchema,
  runtimeEngineWorkspaceResultSchema,
  type RuntimeEngineWorkspaceRequest,
  type RuntimeEngineWorkspaceResult,
  type RuntimeFailure,
} from "@hitchlet/contracts/internal";
import { runtimeNetworkRulesMaterial } from "./iptables-rules.js";

export class RuntimeAgentResponseError extends Error {
  constructor(
    readonly statusCode: number,
    readonly diagnostic?: RuntimeFailure,
  ) {
    super(
      diagnostic
        ? `Runtime ${diagnostic.stage}: ${diagnostic.category}. ${diagnostic.message}`
        : `Runtime Agent returned HTTP ${statusCode}`,
    );
    this.name = "RuntimeAgentResponseError";
  }
}

/** An authenticated exchange ended before receiving a complete response. */
export class RuntimeAgentTransportError extends Error {
  constructor(
    readonly retryable: boolean,
    readonly code?: "CERT_HAS_EXPIRED",
  ) {
    super("Runtime Agent request failed");
    this.name = "RuntimeAgentTransportError";
  }
}

const transientTransportCodes = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);
import {
  runtimeStorageRequestSchema,
  runtimeStorageResultSchema,
  type RuntimeStorageRequest,
  type RuntimeStorageResult,
  canonicalRuntimeNetworkValue,
  runtimeNetworkCommandSchema,
  runtimeNetworkPlanSchema,
  runtimeNetworkResultSchema,
  type RuntimeNetworkCommand,
  type RuntimeNetworkPlan,
  type RuntimeNetworkResult,
  runtimeWorkloadRequestSchema,
  runtimeWorkloadResultSchema,
  type RuntimeWorkloadRequest,
} from "@hitchlet/contracts/internal";
import type { RuntimeNetworkPort } from "./runtime-network-port.js";

type PlanInput = Omit<RuntimeNetworkPlan, "expectedRulesetHash">;
type CommandInput = Omit<RuntimeNetworkCommand, "contentHash">;

/** Only fixed Runtime Agent POST routes may use the authenticated exchange. */
export type RuntimeAgentJsonPath =
  | "/v1/network-actions"
  | "/v1/workload-facts"
  | "/v1/storage-facts"
  | "/v1/engine-workspaces"
  | "/v1/docker-checkout"
  | "/v1/docker-checkout-maintenance"
  | "/v1/tool-pack-actions"
  | "/v1/system-profile"
  | "/v1/tart/actions"
  | "/v1/tart/facts"
  | "/v1/hyperv/actions"
  | "/v1/hyperv/facts";

/** Observation interval, fixed authorization expiry, or a renewable caller claim. */
export type RuntimeAgentExchangeTiming =
  | number
  | Readonly<{ deadlineMs: number }>
  | Readonly<{ signal: AbortSignal }>;

export type RuntimeAgentJsonTransport = Readonly<{
  exchangeJson(
    path: RuntimeAgentJsonPath,
    payload: unknown,
    timing?: RuntimeAgentExchangeTiming,
  ): Promise<unknown>;
}>;

/** Uses the ordinary authenticated Runtime transport; incomplete facts never become idle. */
export async function readRuntimeWorkloadFacts(
  transport: RuntimeAgentJsonTransport,
  input: RuntimeWorkloadRequest,
  now = Date.now,
) {
  const request = runtimeWorkloadRequestSchema.parse(input);
  const started = now();
  const result = runtimeWorkloadResultSchema.parse(
    await transport.exchangeJson("/v1/workload-facts", request, 5000),
  );
  if (
    Object.entries(request).some(
      ([key, value]) => result[key as keyof RuntimeWorkloadRequest] !== value,
    )
  )
    throw Error("Runtime workload response identity mismatch");
  const observed = Date.parse(result.observedAt);
  if (observed > now() || now() - observed >= 5000 || now() - started >= 5000)
    throw Error("Runtime workload response is stale");
  if (
    (!result.complete ||
      result.pendingCommandCount ||
      !result.native.complete) &&
    result.workloadState === "idle"
  )
    throw Error("Incomplete Runtime workload cannot be idle");
  return result;
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalRuntimeNetworkValue(value)).digest("hex")}`;
}

export function hashRuntimeNetworkRules(
  plan: RuntimeNetworkPlan,
  revoked = false,
): string {
  return digest(runtimeNetworkRulesMaterial(plan, revoked));
}

export function buildRuntimeNetworkPlan(input: PlanInput): RuntimeNetworkPlan {
  const unhashed = {
    ...input,
    expectedRulesetHash: "sha256:" + "0".repeat(64),
  };
  const expectedRulesetHash = hashRuntimeNetworkRules(
    unhashed as RuntimeNetworkPlan,
  );
  return runtimeNetworkPlanSchema.parse({ ...input, expectedRulesetHash });
}

/** Content hash covers the complete command except the hash field itself. */
export function buildRuntimeNetworkCommand(
  input: CommandInput,
): RuntimeNetworkCommand {
  return runtimeNetworkCommandSchema.parse({
    ...input,
    contentHash: digest(input),
  });
}

type RuntimeStreamOperation = Pick<
  RuntimeStorageRequest,
  "installationId" | "runtimeIdentityId" | "nativeEngineId"
> &
  (
    | { kind: RuntimeNetworkCommand["kind"]; agentId: string }
    | {
        kind:
          | RuntimeEngineWorkspaceRequest["action"]
          | RuntimeDockerCheckoutRequest["action"]
          | RuntimeDockerCheckoutMaintenanceRequest["action"]
          | "storage.facts";
      }
  );

/** Only validated Docker operations may open the device's pinned Runtime listener. */
function streamOperation(
  path: RuntimeAgentJsonPath,
  payload: unknown,
): RuntimeStreamOperation | undefined {
  if (path === "/v1/network-actions") {
    const { kind, agentId, installationId, runtimeIdentityId, plan } =
      runtimeNetworkCommandSchema.parse(payload);
    return {
      kind,
      agentId,
      installationId,
      runtimeIdentityId,
      nativeEngineId: plan.nativeEngineId,
    };
  }
  if (path === "/v1/docker-checkout-maintenance") {
    const { action, installationId, runtimeIdentityId, nativeEngineId } =
      RuntimeDockerCheckoutMaintenanceRequestSchema.parse(payload);
    return { kind: action, installationId, runtimeIdentityId, nativeEngineId };
  }
  if (path === "/v1/docker-checkout") {
    const { action, installationId, runtimeIdentityId, nativeEngineId } =
      RuntimeDockerCheckoutRequestSchema.parse(payload);
    return { kind: action, installationId, runtimeIdentityId, nativeEngineId };
  }
  if (path === "/v1/engine-workspaces") {
    const { action, installationId, runtimeIdentityId, nativeEngineId } =
      runtimeEngineWorkspaceRequestSchema.parse(payload);
    return { kind: action, installationId, runtimeIdentityId, nativeEngineId };
  }
  if (path === "/v1/storage-facts") {
    const { installationId, runtimeIdentityId, nativeEngineId } =
      runtimeStorageRequestSchema.parse(payload);
    return {
      kind: "storage.facts",
      installationId,
      runtimeIdentityId,
      nativeEngineId,
    };
  }
}

/** One authenticated device stream. Paths, credentials and request data
 * remain inside the Runtime TLS session. */
export type RuntimeNetworkStream = <T>(
  action: RuntimeStreamOperation,
  signal: AbortSignal,
  use: (socket: Duplex) => Promise<T>,
) => Promise<T>;

export type RuntimeNetworkClientConfig = Readonly<{
  networkStream?: RuntimeNetworkStream;
  baseUrl: string;
  dialHost?: string;
  loadCredentials: () => Promise<RuntimeNetworkCredentials>;
  timeoutMs?: number;
}>;
export type RuntimeAgentHttpTransportConfig = Readonly<{
  baseUrl: string;
  dialHost?: string;
  loadCredentials: () => Promise<RuntimeNetworkCredentials>;
  timeoutMs?: number | undefined;
}>;
/** Authenticated, nonce-bound response plus a local receipt clock. The remote
 * observedAtMs is diagnostic only; capacity age is measured from receivedAtMs. */
export type ReceivedRuntimeStorageFacts = RuntimeStorageResult &
  Readonly<{ receivedAtMs: number }>;
export type RuntimeNetworkCredentials = Readonly<{
  token: string;
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
}>;
export type RuntimeNetworkCredentialFiles = Readonly<{
  tokenFile: string;
  caFile: string;
  clientCertFile: string;
  clientKeyFile: string;
}>;

/** Optional deployment loader. Application callers should load versioned secrets in memory. */
export function readRuntimeNetworkCredentialFiles(
  files: RuntimeNetworkCredentialFiles,
): () => Promise<RuntimeNetworkCredentials> {
  return async () => {
    const [tokenFile, ca, cert, key] = await Promise.all([
      readFile(files.tokenFile, "utf8"),
      readFile(files.caFile),
      readFile(files.clientCertFile),
      readFile(files.clientKeyFile),
    ]);
    const token = tokenFile.trim();
    if (!token || token.includes("\n"))
      throw new Error("Invalid Runtime Agent token credential");
    return { token, ca, cert, key };
  };
}

/** Shared bounded HTTPS exchange; callers keep their own schema and deadlines. */
export class RuntimeAgentHttpTransport implements RuntimeAgentJsonTransport {
  private readonly baseUrl: URL;

  constructor(
    private readonly config: RuntimeAgentHttpTransportConfig,
    private readonly networkStream?: RuntimeNetworkStream,
  ) {
    this.baseUrl = new URL(config.baseUrl);
    if (this.baseUrl.protocol !== "https:")
      throw new Error("Runtime Agent URL must use HTTPS");
    if (config.timeoutMs !== undefined) assertTimeout(config.timeoutMs);
  }

  async exchangeJson(
    path: RuntimeAgentJsonPath,
    payload: unknown,
    timing: RuntimeAgentExchangeTiming | undefined = this.config.timeoutMs,
  ): Promise<unknown> {
    if (
      ![
        "/v1/network-actions",
        "/v1/storage-facts",
        "/v1/engine-workspaces",
        "/v1/docker-checkout",
        "/v1/docker-checkout-maintenance",
        "/v1/workload-facts",
        "/v1/tool-pack-actions",
        "/v1/system-profile",
        "/v1/tart/actions",
        "/v1/tart/facts",
        "/v1/hyperv/actions",
        "/v1/hyperv/facts",
      ].includes(path)
    )
      throw new Error("Runtime Agent route is unsupported");
    if (timing === undefined)
      throw new TypeError("Runtime exchange requires its caller timing");
    if (typeof timing === "number") assertTimeout(timing);
    const signal =
      typeof timing === "object" && "signal" in timing
        ? timing.signal
        : undefined;
    const exchangeDeadline =
      typeof timing === "number"
        ? Date.now() + timing
        : "deadlineMs" in timing
          ? timing.deadlineMs
          : undefined;
    if (
      exchangeDeadline !== undefined &&
      !Number.isSafeInteger(exchangeDeadline)
    )
      throw new RangeError("Invalid Runtime action deadline");
    if (signal?.aborted) throw new RuntimeAgentTransportError(true);
    const budget =
      exchangeDeadline === undefined
        ? undefined
        : exchangeDeadline - Date.now();
    if (budget !== undefined && budget < 1)
      throw new RuntimeAgentTransportError(true);
    const credentials =
      budget !== undefined && budget <= MAX_RUNTIME_TIMER_MS
        ? await this.loadCredentials(budget)
        : await this.config.loadCredentials();
    if (signal?.aborted) throw new RuntimeAgentTransportError(true);
    const body = Buffer.from(JSON.stringify(payload));
    const target = new URL(path, this.baseUrl);
    const dialHost = this.config.dialHost;
    const authority = target.hostname.replace(/^\[|\]$/g, "");
    const remainingMs =
      exchangeDeadline === undefined
        ? undefined
        : exchangeDeadline - Date.now();
    if (remainingMs !== undefined && remainingMs < 1)
      throw new RuntimeAgentTransportError(true);
    const exchange = (socket?: Duplex) =>
      new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
        const fail = (error: NodeJS.ErrnoException) =>
          reject(
            error instanceof RuntimeAgentTransportError
              ? error
              : new RuntimeAgentTransportError(
                  transientTransportCodes.has(error.code ?? ""),
                  error.code === "CERT_HAS_EXPIRED" ? error.code : undefined,
                ),
          );
        const request = https.request(
          target,
          {
            method: "POST",
            ...(socket
              ? {
                  // https.request must not borrow a pooled direct connection.
                  createConnection: () =>
                    connectTls({
                      socket,
                      host: authority,
                      servername: isIP(authority) ? "" : authority,
                      checkServerIdentity: (_host, cert) =>
                        checkServerIdentity(authority, cert),
                      ca: credentials.ca,
                      cert: credentials.cert,
                      key: credentials.key,
                    }),
                }
              : dialHost === undefined
                ? {}
                : {
                    hostname: dialHost,
                    servername: isIP(authority) === 0 ? authority : "",
                    checkServerIdentity: (_host, cert) =>
                      checkServerIdentity(authority, cert),
                    agent: false,
                  }),
            ca: credentials.ca,
            cert: credentials.cert,
            key: credentials.key,
            headers: {
              authorization: `Bearer ${credentials.token}`,
              ...(dialHost === undefined ? {} : { host: target.host }),
              "content-type": "application/json",
              "content-length": body.byteLength,
            },
            // Node's global Agent otherwise adds its own five-second socket timer.
            timeout:
              remainingMs !== undefined && remainingMs <= 2_147_483_647
                ? remainingMs
                : 0,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.byteLength;
              if (
                size >
                (path === "/v1/hyperv/actions" ? 3 * 1024 * 1024 : 256 * 1024)
              ) {
                const error = new Error("Runtime Agent response too large");
                fail(error);
                request.destroy(error);
              } else chunks.push(chunk);
            });
            res.on("error", fail);
            res.on("close", () => {
              if (!res.complete) fail(new RuntimeAgentTransportError(true));
            });
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        const onTimeout = () =>
          request.destroy(new RuntimeAgentTransportError(true));
        let deadline: ReturnType<typeof setTimeout> | undefined;
        function waitForDeadline(until: number): void {
          const remaining = until - Date.now();
          if (remaining <= 0) onTimeout();
          else
            deadline = setTimeout(
              () => waitForDeadline(until),
              Math.min(remaining, 2_147_483_647),
            );
        }
        request.once("close", () => {
          clearTimeout(deadline);
          signal?.removeEventListener("abort", onTimeout);
        });
        request.on("timeout", onTimeout);
        request.on("error", fail);
        if (signal) {
          request.setSocketKeepAlive(true);
          signal.addEventListener("abort", onTimeout, { once: true });
        }
        if (exchangeDeadline !== undefined) waitForDeadline(exchangeDeadline);
        request.end(body);
      });
    let response;
    const action = this.networkStream && streamOperation(path, payload);
    if (this.networkStream && action) {
      const deadline =
        signal ??
        AbortSignal.timeout(
          Math.min(remainingMs ?? MAX_RUNTIME_TIMER_MS, MAX_RUNTIME_TIMER_MS),
        );
      try {
        response = await this.networkStream(action, deadline, exchange);
      } catch (error) {
        if (error instanceof RuntimeAgentTransportError) throw error;
        throw new RuntimeAgentTransportError(true);
      }
    } else {
      response = await exchange();
    }
    if (response.status < 200 || response.status >= 300) {
      let diagnostic: RuntimeFailure | undefined;
      if (response.status === 409) {
        try {
          const parsed = RuntimeConflictSchema.safeParse(
            JSON.parse(response.body.toString("utf8")),
          );
          if (parsed.success) diagnostic = parsed.data.error;
        } catch {
          /* An empty or malformed error body remains an HTTP failure. */
        }
      }
      throw new RuntimeAgentResponseError(response.status, diagnostic);
    }
    try {
      return JSON.parse(response.body.toString("utf8"));
    } catch {
      throw new Error("Runtime Agent returned invalid JSON");
    }
  }

  /** Uses the exchange budget for credential reads as well as the HTTPS socket. */
  private async loadCredentials(
    timeoutMs: number,
  ): Promise<RuntimeNetworkCredentials> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.config.loadCredentials(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new RuntimeAgentTransportError(true)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

function assertTimeout(timeoutMs: number): void {
  // Node timers truncate durations above their signed 32-bit limit.
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_RUNTIME_TIMER_MS
  )
    throw new RangeError("Runtime Agent timeout is outside the timer range");
}

/** HTTPS/mTLS adapter. Credentials are read from mounted files and never placed in URLs or logs. */
export class RuntimeNetworkHttpClient implements RuntimeNetworkPort {
  private readonly timeoutMs: number;
  private readonly transport: RuntimeAgentHttpTransport;

  constructor(config: RuntimeNetworkClientConfig) {
    this.timeoutMs = config.timeoutMs ?? 10_000;
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > 30_000
    )
      throw new RangeError(
        "Runtime Agent timeout must be between 1 and 30000ms",
      );
    this.transport = new RuntimeAgentHttpTransport(
      {
        ...config,
        timeoutMs: this.timeoutMs,
      },
      config.networkStream,
    );
  }

  ensure(
    command: Extract<RuntimeNetworkCommand, { kind: "network.ensure" }>,
  ): Promise<RuntimeNetworkResult> {
    return this.send(command, "network.ensure");
  }
  inspect(
    command: Extract<RuntimeNetworkCommand, { kind: "network.inspect" }>,
    signal?: AbortSignal,
  ): Promise<RuntimeNetworkResult> {
    return this.send(command, "network.inspect", signal);
  }
  revoke(
    command: Extract<RuntimeNetworkCommand, { kind: "network.revoke" }>,
  ): Promise<RuntimeNetworkResult> {
    return this.send(command, "network.revoke");
  }
  remove(
    command: Extract<RuntimeNetworkCommand, { kind: "network.remove" }>,
  ): Promise<RuntimeNetworkResult> {
    return this.send(command, "network.remove");
  }

  async checkoutMaintenance(
    request: RuntimeDockerCheckoutMaintenanceRequest,
    signal?: AbortSignal,
  ): Promise<RuntimeDockerCheckoutMaintenanceResult> {
    const parsed = RuntimeDockerCheckoutMaintenanceRequestSchema.parse(request);
    // Native qualification can contain multiple real captures; one finite attempt.
    const result = RuntimeDockerCheckoutMaintenanceResultSchema.parse(
      await this.transport.exchangeJson(
        "/v1/docker-checkout-maintenance",
        parsed,
        signal ? { signal } : 120000,
      ),
    );
    if (
      result.requestId !== parsed.requestId ||
      result.installationId !== parsed.installationId ||
      result.runtimeIdentityId !== parsed.runtimeIdentityId ||
      result.nativeEngineId !== parsed.nativeEngineId ||
      result.action !== parsed.action ||
      JSON.stringify(result.storage) !== JSON.stringify(parsed.storage)
    )
      throw Error("Docker checkout maintenance response identity mismatch");
    if (
      result.action === "checkout.reclaim" &&
      parsed.action === "checkout.reclaim" &&
      result.grantId !== parsed.grantId
    )
      throw Error("Docker checkout maintenance grant mismatch");
    return result;
  }

  async checkoutWorkspace(
    request: RuntimeDockerCheckoutRequest,
    signal?: AbortSignal,
  ): Promise<RuntimeDockerCheckoutResult> {
    const parsed = RuntimeDockerCheckoutRequestSchema.parse(request);
    const result = RuntimeDockerCheckoutResultSchema.parse(
      await this.exchangeJson("/v1/docker-checkout", parsed, signal),
    );
    if (
      result.requestId !== parsed.requestId ||
      result.installationId !== parsed.installationId ||
      result.runtimeIdentityId !== parsed.runtimeIdentityId ||
      result.nativeEngineId !== parsed.nativeEngineId ||
      result.action !== parsed.action ||
      JSON.stringify(result.storage) !== JSON.stringify(parsed.storage)
    )
      throw Error("Checkout workspace response identity mismatch");
    return result;
  }

  async engineWorkspace(
    request: RuntimeEngineWorkspaceRequest,
    signal?: AbortSignal,
  ): Promise<RuntimeEngineWorkspaceResult> {
    const parsed = runtimeEngineWorkspaceRequestSchema.parse(request);
    const result = runtimeEngineWorkspaceResultSchema.parse(
      await this.exchangeJson("/v1/engine-workspaces", parsed, signal),
    );
    if (
      result.requestId !== parsed.requestId ||
      result.installationId !== parsed.installationId ||
      result.runtimeIdentityId !== parsed.runtimeIdentityId ||
      result.nativeEngineId !== parsed.nativeEngineId ||
      result.action !== parsed.action ||
      (result.action !== "probe" &&
        parsed.action !== "probe" &&
        (result.name !== parsed.owner.name ||
          result.backingId !== parsed.storage.backingId))
    )
      throw new Error("Runtime workspace response identity mismatch");
    return result;
  }

  async storageFacts(
    request: Omit<RuntimeStorageRequest, "inventory"> & { inventory?: boolean },
    signal?: AbortSignal,
  ): Promise<ReceivedRuntimeStorageFacts> {
    const parsed = runtimeStorageRequestSchema.parse(request);
    const result = runtimeStorageResultSchema.parse(
      await this.exchangeJson("/v1/storage-facts", parsed, signal),
    );
    if (
      result.requestId !== parsed.requestId ||
      result.installationId !== parsed.installationId ||
      result.runtimeIdentityId !== parsed.runtimeIdentityId ||
      result.nativeEngineId !== parsed.nativeEngineId
    )
      throw new Error("Runtime storage facts identity mismatch");
    if (
      result.mounts.length !== parsed.mounts.length ||
      parsed.mounts.some(
        (m) =>
          result.mounts.filter((r) => r.grantId === m.grantId).length !== 1,
      )
    )
      throw new Error("Runtime storage facts incomplete");
    // TLS/bearer authentication, the request nonce and a bounded complete HTTP
    // exchange prove this live sample. Agent wall-clock skew cannot age/future
    // date a controller admission record. Preserve its timestamp for diagnosis.
    return { ...result, receivedAtMs: Date.now() };
  }
  async exchangeJson(
    path: RuntimeAgentJsonPath,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.transport.exchangeJson(
      path,
      payload,
      signal ? { signal } : this.timeoutMs,
    );
  }

  private async send(
    command: RuntimeNetworkCommand,
    kind: RuntimeNetworkCommand["kind"],
    signal?: AbortSignal,
  ): Promise<RuntimeNetworkResult> {
    const parsed = runtimeNetworkCommandSchema.parse(command);
    if (parsed.kind !== kind)
      throw new Error("Runtime Agent command/action mismatch");
    const json = await this.exchangeJson("/v1/network-actions", parsed, signal);
    const result = runtimeNetworkResultSchema.parse(json);
    assertRuntimeNetworkResponse(parsed, result);
    return result;
  }
}

export function assertRuntimeNetworkResponse(
  command: RuntimeNetworkCommand,
  result: RuntimeNetworkResult,
): void {
  if (
    result.commandId !== command.commandId ||
    result.operationId !== command.operationId ||
    result.allocationId !== command.allocationId ||
    result.generation !== command.generation
  )
    throw new Error("Runtime Agent response does not match the command");

  if (command.kind === "network.inspect" && result.status === "unknown") {
    if (result.nativeEngineId !== null || result.rulesetHash !== null)
      throw new Error("Unverified Runtime Agent response included evidence");
    return;
  }

  if (result.nativeEngineId !== command.plan.nativeEngineId)
    throw new Error("Runtime Agent response Engine identity mismatch");
  const expected =
    command.kind === "network.ensure"
      ? { status: "installed", rulesetHash: command.plan.expectedRulesetHash }
      : command.kind === "network.inspect"
        ? { status: "present", rulesetHash: command.plan.expectedRulesetHash }
        : command.kind === "network.revoke"
          ? {
              status: "revoked",
              rulesetHash: hashRuntimeNetworkRules(command.plan, true),
            }
          : { status: "removed", rulesetHash: null };
  if (
    result.status !== expected.status ||
    result.rulesetHash !== expected.rulesetHash
  )
    throw new Error("Runtime Agent response status or ruleset hash mismatch");
}
