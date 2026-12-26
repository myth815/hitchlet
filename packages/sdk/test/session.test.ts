import { describe, expect, it, vi } from "vitest";
import { ComputeClientError, HitchletClient } from "../src/index.js";

const principal = {
  consumerId: "00000000-0000-4000-8000-000000000001",
  role: "consumer" as const,
  scopes: ["ticket:read"],
  source: "session" as const,
};

function response(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("HitchletClient session surface", () => {
  it("delivers a fresh provider token to API requests and SSE connections", async () => {
    const fetcher = vi.fn<typeof fetch>();
    fetcher.mockResolvedValueOnce(response({ ...principal, source: "bearer" }));
    fetcher.mockResolvedValueOnce(
      new Response("", { headers: { "content-type": "text/event-stream" } }),
    );
    const token = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("initial-token")
      .mockResolvedValueOnce("updated-token");
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
      auth: { kind: "bearer", token },
    });

    await expect(client.session.me()).resolves.toMatchObject({
      source: "bearer",
    });
    const stream = vi.fn();
    await client.watchEvents(
      "0",
      new AbortController().signal,
      vi.fn(),
      stream,
    );
    expect(stream).toHaveBeenCalledOnce();
    expect(
      fetcher.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("Authorization"),
      ),
    ).toEqual(["Bearer initial-token", "Bearer updated-token"]);
    expect(token).toHaveBeenCalledTimes(2);
  });

  it("uses the configured cookie and CSRF provider for me and bodyless logout", async () => {
    const fetcher = vi
      .fn<(...args: Parameters<typeof fetch>) => Promise<Response>>()
      .mockResolvedValueOnce(response(principal))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = new HitchletClient("http://localhost:3000", {
      fetch: fetcher as typeof fetch,
      auth: { kind: "cookie", csrfToken: () => "csrf-value" },
    });

    await expect(client.session.me()).resolves.toEqual(principal);
    await expect(client.session.logout()).resolves.toBeUndefined();
    const [url, init] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe("http://localhost:3000/v1/auth/session");
    expect(init?.method).toBe("DELETE");
    expect(init?.credentials).toBe("include");
    expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("csrf-value");
    expect(new Headers(init?.headers).get("Idempotency-Key")).toBeNull();
    expect(init?.body).toBeUndefined();
  });

  it("does not expose a failing access token source", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
      auth: {
        kind: "bearer",
        token: async () => {
          throw new Error("private-secret");
        },
      },
    });
    const error: unknown = await client.session
      .me()
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ComputeClientError);
    expect(String(error)).not.toContain("private-secret");
    expect(JSON.stringify(error)).not.toContain("private-secret");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not expose invalid or throwing CSRF credentials", async () => {
    const sensitive = "private-csrf-material";
    for (const csrfToken of [
      `${sensitive}\r\nInjected: value`,
      () => {
        throw new Error(sensitive);
      },
    ]) {
      const fetcher = vi.fn<typeof fetch>();
      const client = new HitchletClient("http://localhost:3000", {
        fetch: fetcher,
        auth: { kind: "cookie", csrfToken },
      });
      const error = await client.session
        .logout()
        .catch((value: unknown) => value);
      expect(error).toBeInstanceOf(ComputeClientError);
      expect(String(error)).not.toContain(sensitive);
      expect(JSON.stringify(error)).not.toContain(sensitive);
      expect(fetcher).not.toHaveBeenCalled();
    }
  });
});
