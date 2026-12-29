import {
  dockerImageReferencePath,
  supportsDockerDistributionPlatform,
} from "@hitchlet/images";
import {
  DockerRequestError,
  failureCategory,
  type DockerFailure,
} from "./docker-request-error.js";
import type { DockerEngineTransport } from "./docker-transport.js";
import type {
  DockerImageRelay,
  DockerImageTarget,
} from "./docker-image-relay.js";

type ImageTiming =
  | { timeoutMs: number; signal?: never }
  | { signal: AbortSignal; timeoutMs?: never };
function nativeAttempt(timeoutMs: number, signal?: AbortSignal): ImageTiming {
  return signal
    ? { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) }
    : { timeoutMs };
}

type RegistryRoute = Readonly<{
  ref: string;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}>;
export type VerifiedDockerImage = Readonly<{
  ref: string;
  id: string;
  details: Record<string, unknown>;
}>;
type ImageStage = Extract<DockerFailure["stage"], "manifest" | "image_inspect">;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  return undefined;
}

function verificationFailure(stage: ImageStage): DockerRequestError {
  return new DockerRequestError({
    provider: "docker",
    stage,
    category: "configuration_mismatch",
    reasonCode: "container_frozen_contract_mismatch",
  });
}

function pinnedPath(
  target: DockerImageTarget,
  ref: string,
  stage: ImageStage,
): string {
  if (!ref.endsWith("@" + target.digest)) throw verificationFailure(stage);
  try {
    return dockerImageReferencePath(ref);
  } catch {
    throw verificationFailure(stage);
  }
}

/** Matches a native dockerd dial error for the actual requested registry. */
function nativeRegistryUnreachable(ref: string, message: string): boolean {
  const [head, ...path] = ref.split("/");
  const host =
    head && path.length > 0 && (head === "localhost" || /[.:]/u.test(head))
      ? head
      : "docker.io";
  const source =
    host === "docker.io" || host === "index.docker.io"
      ? "registry-1.docker.io"
      : host;
  const request =
    /^(?:failed to resolve reference "[^"\r\n]+": failed to do request: )?(?:Get|Head) "(https?:\/\/[^"\r\n]+)": dial tcp:? ([^\r\n]+)$/u.exec(
      message,
    );
  if (!request?.[1] || !request[2]) return false;
  try {
    const url = new URL(request[1]);
    return (
      url.host === new URL(url.protocol + "//" + source).host &&
      !url.username &&
      !url.password &&
      url.pathname.startsWith("/v2/") &&
      /(?:^lookup [^\r\n]+: (?:no such host|server misbehaving)|: connect: (?:connection refused|network is unreachable|no route to host|connection timed out)|: i\/o timeout)$/u.test(
        request[2],
      )
    );
  } catch {
    return false;
  }
}

class NativeRegistryFailure extends DockerRequestError {
  constructor(
    stage: ImageStage,
    statusCode: number,
    message: string,
    readonly mayRelay: boolean,
  ) {
    super({
      provider: "docker",
      stage,
      category: failureCategory(message, "http_error"),
      statusCode,
      ...(/no space left on device|\bENOSPC\b/iu.test(message) && {
        reasonCode: "runtime_disk_full",
      }),
    });
  }
}

function transportFailure(
  stage: ImageStage,
  error: unknown,
): DockerRequestError {
  return new DockerRequestError({
    provider: "docker",
    stage,
    category: failureCategory(error, "transport_error"),
  });
}

function parseObject(
  body: string,
  stage: ImageStage,
  statusCode: number,
): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    const object = record(value);
    if (object) return object;
  } catch {
    // Only the bounded diagnostic is exposed.
  }
  throw new DockerRequestError({
    provider: "docker",
    stage,
    statusCode,
    category: "invalid_response",
  });
}

async function responseBody(
  response: Response,
  stage: ImageStage,
): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw transportFailure(stage, error);
  }
}

/** Native OCI evidence and route selection shared by provision and image cache. */
export class DockerImages {
  constructor(
    private readonly transport: DockerEngineTransport,
    private readonly relay?: DockerImageRelay,
  ) {}

  references(target: DockerImageTarget): readonly string[] {
    if (!this.relay) return [target.ref];
    const local = this.relay.reference(target);
    return local === target.ref ? [target.ref] : [target.ref, local];
  }

  async withRegistry<T>(
    target: DockerImageTarget,
    relaySignal: () => AbortSignal,
    use: (registry: RegistryRoute) => Promise<T>,
  ): Promise<T> {
    pinnedPath(target, target.ref, "manifest");
    const relay = this.relay;
    if (!relay?.requiresRelay?.(target)) {
      try {
        return await use({ ref: target.ref });
      } catch (error) {
        if (
          !relay ||
          !(error instanceof NativeRegistryFailure && error.mayRelay) ||
          relay.mayRelay?.(target) === false
        )
          throw error;
      }
    }
    if (!relay) throw verificationFailure("manifest");
    const expected = relay.reference(target);
    pinnedPath(target, expected, "manifest");
    const signal = relaySignal();
    signal.throwIfAborted();
    return relay.withRegistry(target, signal, (ref, headers) => {
      if (ref !== expected) throw verificationFailure("manifest");
      return use({
        ref,
        signal,
        ...(headers === undefined ? {} : { headers }),
      });
    });
  }

  async verify(
    target: DockerImageTarget,
    registry: RegistryRoute,
    timeoutMs: number,
  ): Promise<void> {
    const stage = "manifest";
    const path = pinnedPath(target, registry.ref, stage);
    const response = await this.send(
      "GET",
      "distribution/" + path + "/json",
      nativeAttempt(timeoutMs, registry.signal),
      stage,
      { Accept: "application/json", ...registry.headers },
    );
    if (!response.ok)
      throw await this.registryError(registry.ref, response, stage);
    const value = parseObject(
      await responseBody(response, stage),
      stage,
      response.status,
    );
    const descriptor = record(value.Descriptor);
    if (
      descriptor?.digest !== target.digest ||
      !supportsDockerDistributionPlatform(
        descriptor.mediaType,
        value.Platforms,
        target.architecture,
      )
    )
      throw verificationFailure(stage);
  }

  async inspect(
    target: DockerImageTarget,
    timeoutMs: number,
    expectedId?: unknown,
    signal?: AbortSignal,
  ): Promise<VerifiedDockerImage | undefined> {
    const canonical = await this.inspectExact(
      target,
      target.ref,
      timeoutMs,
      signal,
    );
    if (
      canonical &&
      (typeof expectedId !== "string" || canonical.id === expectedId)
    )
      return canonical;
    if (!this.relay) return canonical;
    const ref = this.relay.reference(target);
    if (ref === target.ref) return canonical;
    const local = await this.inspectExact(target, ref, timeoutMs, signal);
    return local && local.id === expectedId ? local : (canonical ?? local);
  }

  async inspectExact(
    target: DockerImageTarget,
    ref: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<VerifiedDockerImage | undefined> {
    const stage = "image_inspect";
    const path = pinnedPath(target, ref, stage);
    const response = await this.send(
      "GET",
      "images/" + path + "/json",
      nativeAttempt(timeoutMs, signal),
      stage,
      { Accept: "application/json" },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (!response.ok)
      throw await this.registryError(ref, response, stage, false);
    const details = parseObject(
      await responseBody(response, stage),
      stage,
      response.status,
    );
    if (
      typeof details.Id !== "string" ||
      !details.Id ||
      !Array.isArray(details.RepoDigests) ||
      !details.RepoDigests.includes(ref) ||
      details.Architecture !== target.architecture ||
      details.Os !== "linux"
    )
      throw verificationFailure(stage);
    return { ref, id: details.Id, details };
  }

  async pull(registry: RegistryRoute, timing: ImageTiming): Promise<void> {
    const stage = "image_inspect";
    const response = await this.send(
      "POST",
      "images/create?fromImage=" + encodeURIComponent(registry.ref),
      registry.signal ? { signal: registry.signal } : timing,
      stage,
      registry.headers,
    );
    if (!response.ok)
      throw await this.registryError(registry.ref, response, stage);
    if (!response.body)
      throw new DockerRequestError({
        provider: "docker",
        stage,
        category: "invalid_response",
        statusCode: response.status,
      });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      try {
        return await reader.read();
      } catch (error) {
        throw transportFailure(stage, error);
      }
    };
    try {
      for (;;) {
        const next = await read();
        if (next.done) break;
        const lines = (
          pending + decoder.decode(next.value, { stream: true })
        ).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines)
          this.checkProgress(line, registry.ref, response.status);
      }
      this.checkProgress(
        pending + decoder.decode(),
        registry.ref,
        response.status,
      );
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private async send(
    method: string,
    path: string,
    timing: ImageTiming,
    stage: ImageStage,
    headers?: Readonly<Record<string, string>>,
  ): Promise<Response> {
    try {
      return await this.transport.send({
        method,
        path,
        ...timing,
        ...(headers === undefined ? {} : { headers }),
      });
    } catch (error) {
      throw transportFailure(stage, error);
    }
  }

  private async registryError(
    ref: string,
    response: Response,
    stage: ImageStage,
    registryRequest = true,
  ): Promise<NativeRegistryFailure> {
    const body = await responseBody(response, stage);
    let message: unknown;
    try {
      message = record(JSON.parse(body))?.message;
    } catch {
      // A nonstandard error response is insufficient proof for switching sources.
    }
    return new NativeRegistryFailure(
      stage,
      response.status,
      typeof message === "string" ? message : body,
      registryRequest &&
        response.status === 500 &&
        typeof message === "string" &&
        nativeRegistryUnreachable(ref, message),
    );
  }

  private checkProgress(line: string, ref: string, status: number): void {
    if (!line.trim()) return;
    const event = parseObject(line, "image_inspect", status);
    const detail = record(event.errorDetail)?.message;
    if (event.errorDetail || typeof event.error === "string") {
      const message = typeof detail === "string" ? detail : event.error;
      throw new NativeRegistryFailure(
        "image_inspect",
        status,
        typeof message === "string" ? message : "",
        typeof message === "string" && nativeRegistryUnreachable(ref, message),
      );
    }
  }
}
