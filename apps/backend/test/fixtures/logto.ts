import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Storage } from "@hitchlet/sqlite";
import { roleScopes } from "@hitchlet/access";
import { writeFile } from "node:fs/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { onTestFinished, vi } from "vitest";

type Machine = Readonly<{ consumerId: string; scopes: readonly string[] }>;

/** Supplies a local issuer's JWKS while leaving the real Controller HTTP transport intact. */
export async function fixtureLogto(
  configFile: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
) {
  const issuer = "https://fixture-issuer.example.test/oidc";
  const origin = "https://fixture-hitchlet.example.test";
  const webClient = "fixture-web";
  const audience = "https://fixture-hitchlet.example.test/api";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "fixture",
    alg: "RS256",
    use: "sig",
  };
  const pending = new Map<
    string,
    { subject: string; nonce: string; challenge: string }
  >();
  const signedToken = (
    subject: string,
    audience: string,
    claims: Record<string, string>,
  ) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .setSubject(subject)
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      switch (String(input)) {
        case issuer + "/jwks":
          return Response.json({ keys: [key] });
        case issuer + "/.well-known/openid-configuration":
          return Response.json({
            issuer,
            authorization_endpoint: issuer + "/auth",
            token_endpoint: issuer + "/token",
            jwks_uri: issuer + "/jwks",
            code_challenge_methods_supported: ["S256"],
            id_token_signing_alg_values_supported: ["RS256"],
          });
        case issuer + "/token": {
          const body = new URLSearchParams(String(init?.body));
          const code = body.get("code") ?? "";
          const flow = pending.get(code);
          if (
            !flow ||
            body.get("redirect_uri") !== origin + "/v1/auth/callback" ||
            createHash("sha256")
              .update(body.get("code_verifier") ?? "")
              .digest("base64url") !== flow.challenge
          )
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          pending.delete(code);
          return Response.json({
            id_token: await signedToken(flow.subject, webClient, {
              nonce: flow.nonce,
            }),
            access_token: "fixture-unused-browser-access-token",
            token_type: "Bearer",
            expires_in: 60,
          });
        }
        default:
          return fetch(input, init);
      }
    });
  onTestFinished(() => {
    mock.mockRestore();
  });

  return {
    configFile,
    async writeMachines(
      machines: Readonly<Record<string, Machine>>,
      humans: Readonly<Record<string, string>> = {},
    ) {
      await writeFile(
        configFile,
        JSON.stringify({
          issuer,
          origin,
          audience,
          clientId: webClient,
          clientSecret: "fixture-web-secret",
          humans,
          machines,
        }),
        { mode: 0o600 },
      );
    },
    token(clientId: string) {
      return signedToken(clientId, audience, { client_id: clientId });
    },
    async session(app: FastifyInstance, subject: string) {
      const start = await app.inject("/v1/auth/login");
      const cookie = start.cookies.find(
        ({ name }) => name === "__Host-hitchlet_login",
      );
      const target = new URL(String(start.headers.location));
      const state = target.searchParams.get("state");
      const nonce = target.searchParams.get("nonce");
      const challenge = target.searchParams.get("code_challenge");
      if (!cookie || !state || !nonce || !challenge)
        throw new Error("OIDC fixture did not start a browser login");
      const code = randomUUID();
      pending.set(code, { subject, nonce, challenge });
      return app.inject({
        url: "/v1/auth/callback?" + new URLSearchParams({ code, state }),
        headers: { cookie: cookie.name + "=" + cookie.value },
      });
    },
  };
}

/** Gives machine-only tests an administrator without changing the seeded human's identity. */
export async function fixtureServiceConsumer(
  storage: Storage,
  sourceId: string,
) {
  const serviceId = randomUUID();
  await storage.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) SELECT ?,name,'service',role,authorization_json,quota_json,created_at_ms,updated_at_ms FROM consumers WHERE id=?",
      params: [serviceId, sourceId],
      expectChanges: 1,
    },
  ]);
  return serviceId;
}

export async function fixtureSeedLogto<
  T extends { adminId: string; consumerId: string },
>(storage: Storage, dir: string, seed: T) {
  const logto = await fixtureLogto(join(dir, "logto.json"));
  const serviceAdminId = await fixtureServiceConsumer(storage, seed.adminId);
  await logto.writeMachines(
    {
      administrator: {
        consumerId: serviceAdminId,
        scopes: roleScopes("admin"),
      },
      consumer: { consumerId: seed.consumerId, scopes: roleScopes("consumer") },
    },
    { administrator: seed.adminId },
  );
  return {
    ...seed,
    logto,
    serviceAdminId,
    adminToken: await logto.token("administrator"),
    consumerToken: await logto.token("consumer"),
  };
}

/** Configures one signed machine caller with the scopes exercised by its test. */
export async function fixtureMachineLogto(
  dir: string,
  consumerId: string,
  scopes: readonly string[] = roleScopes("admin"),
) {
  const logto = await fixtureLogto(join(dir, "logto.json"));
  await logto.writeMachines({ caller: { consumerId, scopes } });
  return { logtoFile: logto.configFile, token: await logto.token("caller") };
}

/** Presents the Controller's actual cookie and CSRF response as subsequent browser headers. */
export function fixtureSessionHeaders(response: {
  readonly cookies: readonly { name: string; value: string }[];
}) {
  const session = response.cookies.find(
    ({ name }) => name === "hitchlet_session",
  );
  const csrf = response.cookies.find(({ name }) => name === "hitchlet_csrf");
  if (!session?.value || !csrf?.value)
    throw new Error("OIDC fixture did not receive a browser session");
  return {
    cookie:
      session.name + "=" + session.value + "; " + csrf.name + "=" + csrf.value,
    "x-csrf-token": csrf.value,
  };
}
