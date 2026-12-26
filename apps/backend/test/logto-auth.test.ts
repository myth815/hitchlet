import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { HitchletClient } from "@hitchlet/sdk";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";

it("keeps browser authentication separate from the original Consumer across a controller reopen", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "hitchlet-oidc-test-"));
  let storage = await openStorage(dataDir);
  const issuer = "https://identity.example.test/oidc";
  const origin = "https://hitchlet.example.test";
  const audience = "https://api.hitchlet.example.test";
  const clientId = "hitchlet-web";
  const humanSubject = "dev-user";
  const machine = "runner";
  const otherMachine = "runner-other";
  const keyId = "test-key";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: keyId,
    alg: "RS256",
    use: "sig",
  };
  const sign = (
    sub: string,
    aud: string,
    claims: Record<string, unknown> = {},
  ) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: keyId })
      .setSubject(sub)
      .setIssuer(issuer)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(privateKey);
  let nonce = "";
  let challenge = "";

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      switch (String(input)) {
        case issuer + "/.well-known/openid-configuration":
          return Response.json({
            issuer,
            authorization_endpoint: issuer + "/auth",
            token_endpoint: issuer + "/token",
            jwks_uri: issuer + "/jwks",
            code_challenge_methods_supported: ["S256"],
            id_token_signing_alg_values_supported: ["RS256"],
          });
        case issuer + "/jwks":
          return Response.json({ keys: [jwk] });
        case issuer + "/token": {
          const data = new URLSearchParams(String(init?.body));
          expect(data.get("code")).toBe("fixture-code");
          expect(data.get("redirect_uri")).toBe(origin + "/v1/auth/callback");
          expect(
            createHash("sha256")
              .update(data.get("code_verifier")!)
              .digest("base64url"),
          ).toBe(challenge);
          return Response.json({
            id_token: await sign(humanSubject, clientId, { nonce }),
            access_token: "unused-oidc-token",
            token_type: "Bearer",
            expires_in: 60,
          });
        }
        default:
          throw new Error("Unexpected identity endpoint");
      }
    }),
  );

  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const seed = await initializeSimulatorLedger(storage);
    const otherConsumerId = randomUUID();
    await storage.run(
      `INSERT INTO consumers(id,name,kind,role,status,authorization_json,quota_json,created_at_ms,updated_at_ms)
      SELECT ?, 'Other Consumer',kind,role,status,authorization_json,quota_json,created_at_ms,updated_at_ms
      FROM consumers WHERE id=?`,
      [otherConsumerId, seed.consumerId],
    );
    const configFile = join(dataDir, "identity.json");
    const scopes = [
      "tickets:read",
      "tickets:write",
      "images:read",
      "events:read",
    ];
    await writeFile(
      configFile,
      JSON.stringify({
        issuer,
        origin,
        clientId,
        audience,
        clientSecret: "fixture-web-client-secret",
        humans: { [humanSubject]: seed.adminId },
        machines: {
          [machine]: { consumerId: seed.consumerId, scopes },
          [otherMachine]: { consumerId: otherConsumerId, scopes },
        },
      }),
      { mode: 0o600 },
    );
    const config = loadConfig({
      DATA_DIR: dataDir,
      HITCHLET_LOGTO_FILE: configFile,
      SIMULATOR_DATA_DIR: join(dataDir, "simulator"),
      EXECUTION_MODE: "simulator",
      LOG_LEVEL: "silent",
    });
    const controller = (app = await buildApp(config, { storage }));

    expect(
      (await controller.inject({ method: "POST", url: "/v1/auth/session" }))
        .statusCode,
    ).toBe(404);
    const login = await controller.inject({
      url: "/v1/auth/login?returnTo=%2Ftickets",
    });
    expect(login.statusCode).toBe(303);
    const redirect = new URL(login.headers.location!);
    expect(redirect.origin).toBe(new URL(issuer).origin);
    nonce = redirect.searchParams.get("nonce")!;
    challenge = redirect.searchParams.get("code_challenge")!;
    const state = redirect.searchParams.get("state")!;
    const pending = String(login.headers["set-cookie"]);
    expect(pending).toContain("Secure; HttpOnly; SameSite=Lax");
    const transaction = pending.split(";")[0]!;
    const denied = await controller.inject({
      url: "/v1/auth/callback?code=fixture-code&state=unexpected",
      headers: { cookie: transaction },
    });
    expect(denied.headers.location).toBe(origin + "/?signIn=failed");

    const signedIn = await controller.inject({
      url:
        "/v1/auth/callback?code=fixture-code&state=" +
        encodeURIComponent(state),
      headers: { cookie: transaction },
    });
    expect(signedIn.headers.location).toBe(origin + "/tickets");
    const cookie = signedIn.cookies
      .filter((item) => item.name.startsWith("hitchlet_"))
      .map((item) => item.name + "=" + item.value)
      .join("; ");
    const csrf = signedIn.cookies.find(
      (item) => item.name === "hitchlet_csrf",
    )!.value;
    expect(
      (
        await controller.inject({ url: "/v1/auth/me", headers: { cookie } })
      ).json(),
    ).toMatchObject({
      consumerId: seed.adminId,
      role: "admin",
      source: "session",
    });
    const admin = (
      await controller.inject({
        url: "/v1/admin/consumers",
        headers: { cookie },
      })
    )
      .json()
      .find((item: { id: string }) => item.id === seed.adminId);
    const disable = await controller.inject({
      method: "PUT",
      url: "/v1/admin/consumers/" + seed.adminId,
      headers: { cookie, "x-csrf-token": csrf },
      payload: {
        expectedVersion: admin.version,
        name: admin.name,
        kind: admin.kind,
        role: admin.role,
        status: "disabled",
        authorization: admin.authorization,
        quota: admin.quota,
      },
    });
    expect(disable.statusCode).toBe(412);
    expect(
      (
        await controller.inject({
          method: "DELETE",
          url: "/v1/auth/session",
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await controller.inject({
          method: "DELETE",
          url: "/v1/auth/session",
          headers: { cookie, "x-csrf-token": csrf },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (await controller.inject({ url: "/v1/auth/me", headers: { cookie } }))
        .statusCode,
    ).toBe(401);

    const connect = (token: () => Promise<string>) =>
      new HitchletClient(origin, {
        auth: { kind: "bearer", token },
        async fetch(input, init) {
          const path = new URL(String(input));
          const response = await app!.inject({
            method:
              init?.method === "POST"
                ? "POST"
                : init?.method === "PATCH"
                  ? "PATCH"
                  : "GET",
            url: path.pathname + path.search,
            headers: Object.fromEntries(new Headers(init?.headers)),
            ...(typeof init?.body === "string" ? { payload: init.body } : {}),
          });
          return new Response(response.body || null, {
            status: response.statusCode,
            headers: Object.fromEntries(
              Object.entries(response.headers).filter(
                (pair): pair is [string, string] => typeof pair[1] === "string",
              ),
            ),
          });
        },
      });

    const client = connect(() =>
      sign(machine, audience, { client_id: machine }),
    );
    expect(await client.session.me()).toMatchObject({
      consumerId: seed.consumerId,
      source: "bearer",
    });
    await expect(
      connect(() => sign(machine, origin, { client_id: machine })).session.me(),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      connect(() =>
        sign("someone", audience, { client_id: machine }),
      ).session.me(),
    ).rejects.toMatchObject({ statusCode: 401 });
    const accepted = await client.tickets.acquire(
      {
        image: { versionId: seed.imageVersionId },
        resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        networkProfileId: seed.networkProfileId,
        lease: { requestedSeconds: 900 },
      },
      { idempotencyKey: "original-machine-request" },
    );
    const other = connect(() =>
      sign(otherMachine, audience, { client_id: otherMachine }),
    );
    await expect(other.tickets.get(accepted.ticket.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      other.tickets.end(accepted.ticket.id, {
        idempotencyKey: "different-consumer-end",
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await controller.close();
    app = undefined;
    await storage.close();
    storage = await openStorage(dataDir);
    app = await buildApp(config, { storage });
    expect(await client.session.me()).toMatchObject({
      consumerId: seed.consumerId,
    });
    expect(await client.tickets.get(accepted.ticket.id)).toMatchObject({
      id: accepted.ticket.id,
    });
    await expect(
      client.tickets.end(accepted.ticket.id, {
        idempotencyKey: "original-machine-end",
      }),
    ).resolves.toBeDefined();
  } finally {
    vi.unstubAllGlobals();
    await app?.close();
    await storage.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
