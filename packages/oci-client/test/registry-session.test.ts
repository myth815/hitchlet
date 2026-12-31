import { expect, it, vi } from "vitest";
import { OciRegistrySession } from "../src/index.js";

const origin = "https://origin.example";
const source = { username: "tester", password: "fixture" };

it("keeps origin credentials away from an untrusted token issuer", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Bearer realm="https://other.example/token"',
      },
    }),
  );
  const session = new OciRegistrySession(origin, "tools/ue", source, fetcher);
  await expect(
    session.request(session.path("/manifests/version")),
  ).rejects.toMatchObject({ reason: "registry_auth_required" });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(
    new Headers(fetcher.mock.calls[0]?.[1]?.headers).has("Authorization"),
  ).toBe(false);
});

it("supports anonymous Bearer pulls for a public repository", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer realm="https://auth.example/token",service="registry"',
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ access_token: "public-token" }))
    .mockResolvedValueOnce(new Response("image"));
  const session = new OciRegistrySession(
    origin,
    "tools/sdk",
    undefined,
    fetcher,
  );
  expect(
    await (await session.request(session.path("/manifests/test"))).text(),
  ).toBe("image");
  expect(
    new URL(String(fetcher.mock.calls[1]?.[0])).searchParams.get("scope"),
  ).toBe("repository:tools/sdk:pull");
  expect(
    new Headers(fetcher.mock.calls[1]?.[1]?.headers).has("Authorization"),
  ).toBe(false);
  expect(
    new Headers(fetcher.mock.calls[2]?.[1]?.headers).get("Authorization"),
  ).toBe("Bearer public-token");
});
it("distinguishes observed network outages from TLS, auth and cancellation failure", async () => {
  const errors = [
    ["ECONNREFUSED", true],
    ["UND_ERR_CONNECT_TIMEOUT", true],
    ["CERT_HAS_EXPIRED", false],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", false],
  ] as const;
  for (const [code, observedUnavailable] of errors) {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(
      new TypeError("fetch rejected", {
        cause: Object.assign(new Error("sanitized fixture"), { code }),
      }),
    );
    const session = new OciRegistrySession(
      origin,
      "tools/sdk",
      undefined,
      fetcher,
    );
    await expect(
      session.request(session.path("/manifests/test")),
    ).rejects.toMatchObject({
      reason: "registry_unavailable",
      observedUnavailable,
    });
  }
  const controller = new AbortController();
  controller.abort();
  const cancelled = new OciRegistrySession(
    origin,
    "tools/sdk",
    undefined,
    vi.fn<typeof fetch>().mockRejectedValueOnce(controller.signal.reason),
  );
  await expect(
    cancelled.request(cancelled.path("/manifests/test"), {
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({
    reason: "registry_unavailable",
    observedUnavailable: false,
  });
});
