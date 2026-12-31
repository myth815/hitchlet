import type { ArtifactRegistryCredential } from "@hitchlet/contracts";
import { z } from "zod";

/** Token issuer response. */
interface RegistryTokenReply {
  /** Distribution token. */
  readonly token?: string | undefined;
  /** Alternative token spelling. */
  readonly access_token?: string | undefined;
}

const bearerReply: z.ZodType<RegistryTokenReply> = z.object({
  token: z.string().optional(),
  access_token: z.string().optional(),
});

/** Stable registry failure reason that can be returned without upstream credential details. */
export class ArtifactRegistryError extends Error {
  /**
   * Describes a registry failure without embedding upstream response content.
   * @param reason - Stable identifier for the failure.
   */
  public constructor(
    public readonly reason:
      | "registry_auth_required"
      | "registry_unavailable"
      | "artifact_missing"
      | "artifact_invalid"
      | "artifact_unsupported"
      | "artifact_tag_conflict",
    /** True only for an observed temporary transport/upstream unavailability. */
    public readonly observedUnavailable: boolean = false,
  ) {
    super(reason);
    this.name = "ArtifactRegistryError";
  }
}

/** A bounded OCI request session scoped to one repository and operation. */
export class OciRegistrySession {
  /** Bearer or Basic authorization scoped to the requested repository. */
  private authorization: string | undefined;

  /**
   * Establishes a request session scoped to one registry and repository.
   * @param origin - Registry origin.
   * @param repository - Target repository.
   * @param credential - Optional origin-bound credential.
   * @param fetcher - HTTP transport.
   * @param write - Whether to ask the token issuer for push access.
   */
  public constructor(
    protected readonly origin: string,
    private readonly repository: string,
    private readonly credential: ArtifactRegistryCredential | undefined,
    private readonly fetcher: typeof fetch,
    private readonly write: boolean = false,
  ) {}

  /**
   * Builds a path for the current Distribution repository.
   * @param suffix - Registry operation path.
   * @returns A repository-relative Distribution API path.
   */
  public path(suffix: string): string {
    return `/v2/${this.repository}${suffix}`;
  }

  /**
   * Handles one registry challenge and retries with a scoped credential.
   * @param location - Relative path or a verified same-origin upload URL.
   * @param init - Request method, headers and optional replayable body.
   * @param openBody - Opens a fresh stream when a file upload must be retried after authentication.
   * @returns The registry response.
   */
  public async request(
    location: string | URL,
    init: RequestInit = {},
    openBody?: () => ReadableStream<Uint8Array>,
  ): Promise<Response> {
    const url: URL = new URL(location, this.origin);
    if (url.origin !== this.origin || url.username || url.password) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const headers: Headers = new Headers(init.headers);
    if (this.authorization) {
      headers.set("Authorization", this.authorization);
    }
    const timeout: number = init.body instanceof Blob ? 600_000 : 20_000;
    const signal: AbortSignal | null =
      init.signal === null
        ? null
        : (init.signal ?? AbortSignal.timeout(timeout));
    const redirect: RequestRedirect =
      init.redirect ??
      (init.method === "PUT" || init.method === "POST" ? "error" : "follow");
    const send = (attemptSignal: AbortSignal | null) =>
      this.send(url, {
        ...init,
        headers,
        redirect,
        signal: attemptSignal,
        ...(openBody ? { body: openBody(), duplex: "half" as const } : {}),
      });
    const firstUpload = openBody ? new AbortController() : undefined;
    const firstSignal = firstUpload
      ? signal
        ? AbortSignal.any([firstUpload.signal, signal])
        : firstUpload.signal
      : signal;
    const response = await send(firstSignal);
    const challenge: string | null = response.headers.get("www-authenticate");
    if (
      response.status !== 401 ||
      !challenge ||
      url.pathname === "/v2/" ||
      (response.url && new URL(response.url).origin !== this.origin)
    ) {
      return response;
    }
    await response.body?.cancel();
    firstUpload?.abort();
    this.authorization = await this.authorize(challenge, signal);
    headers.set("Authorization", this.authorization);
    return send(signal);
  }

  /**
   * Exchanges credentials with the registry token issuer.
   * @param challenge - Standard Distribution Bearer or Basic challenge.
   * @returns Authorization for subsequent requests to the origin.
   */
  private async authorize(
    challenge: string,
    signal: AbortSignal | null,
  ): Promise<string> {
    const basic: string | undefined = this.credential
      ? "Basic " +
        Buffer.from(
          `${this.credential.username}:${this.credential.password}`,
        ).toString("base64")
      : undefined;
    if (/^Basic\s/iu.test(challenge) && basic) {
      return basic;
    }
    if (!/^Bearer\s/iu.test(challenge)) {
      throw new ArtifactRegistryError("registry_auth_required");
    }
    const fields: Record<string, string> = Object.fromEntries(
      [...challenge.matchAll(/([a-z]+)="([^"]+)"/gu)].map(
        (item: RegExpMatchArray): string[] => [item[1] ?? "", item[2] ?? ""],
      ),
    );
    if (!fields.realm) {
      throw new ArtifactRegistryError("registry_auth_required");
    }
    const realm: URL = new URL(fields.realm);
    const dockerHubIssuer: boolean =
      this.origin === "https://registry-1.docker.io" &&
      realm.origin === "https://auth.docker.io";
    if (
      realm.username ||
      realm.password ||
      (realm.origin !== this.origin &&
        (realm.protocol !== "https:" || (basic && !dockerHubIssuer)))
    ) {
      throw new ArtifactRegistryError("registry_auth_required");
    }
    if (fields.service) {
      realm.searchParams.set("service", fields.service);
    }
    realm.searchParams.set(
      "scope",
      this.repository
        ? `repository:${this.repository}:${this.write ? "pull,push" : "pull"}`
        : "registry:catalog:*",
    );
    const response: Response = await this.send(realm, {
      ...(basic ? { headers: { Authorization: basic } } : {}),
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
        : AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ArtifactRegistryError("registry_auth_required");
    }
    const parsed: z.ZodSafeParseResult<RegistryTokenReply> =
      bearerReply.safeParse(await response.json());
    const token: string | undefined = parsed.success
      ? (parsed.data.token ?? parsed.data.access_token)
      : undefined;
    if (!token) {
      throw new ArtifactRegistryError("registry_auth_required");
    }
    return "Bearer " + token;
  }

  /**
   * Sends a request without exposing network exceptions to API callers.
   * @param url - Registry or token URL.
   * @param init - HTTP request configuration.
   * @returns HTTP response.
   */
  private async send(url: URL, init: RequestInit): Promise<Response> {
    try {
      return await this.fetcher(url, init);
    } catch (error) {
      // Do not treat TLS, redirect policy, credentials, malformed requests or
      // operator configuration as a temporary site failure.
      const reason = error instanceof Error ? error : undefined;
      const code = (value: unknown) =>
        value && typeof value === "object" && "code" in value
          ? String(value.code)
          : "";
      const transient = new Set([
        "ECONNREFUSED",
        "ECONNRESET",
        "ENETUNREACH",
        "EHOSTUNREACH",
        "ENOTFOUND",
        "EAI_AGAIN",
        "ETIMEDOUT",
        "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_HEADERS_TIMEOUT",
        "UND_ERR_SOCKET",
      ]);
      const timedOut = reason?.name === "TimeoutError";
      const observed = !init.signal?.aborted
        ? transient.has(code(reason)) ||
          transient.has(code(reason?.cause)) ||
          timedOut
        : init.signal.reason instanceof Error &&
          init.signal.reason.name === "TimeoutError";
      throw new ArtifactRegistryError("registry_unavailable", observed);
    }
  }
}
