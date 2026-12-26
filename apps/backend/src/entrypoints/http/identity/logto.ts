import * as oidc from "openid-client";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

const httpsUrl = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
});
const id = z.string().min(1);
const machine = z
  .object({
    consumerId: z.uuid(),
    scopes: z.array(id),
  })
  .strict();

export const LogtoSettings = z
  .object({
    issuer: httpsUrl,
    origin: httpsUrl.refine((value) => new URL(value).origin === value),
    clientId: id,
    clientSecret: id,
    audience: httpsUrl,
    humans: z.record(id, z.uuid()),
    machines: z.record(id, machine),
  })
  .strict()
  .refine(
    ({ clientId, audience, machines }) =>
      clientId !== audience && !Object.hasOwn(machines, clientId),
  );

const challenge = z.object({
  verifier: id,
  state: id,
  nonce: id,
  expires: z.number(),
  returnTo: z.string(),
});

export type Logto = ReturnType<typeof configureLogto>;

export function configureLogto(settings: z.infer<typeof LogtoSettings>) {
  const issuer = new URL(settings.issuer);
  const callback = new URL("/v1/auth/callback", settings.origin);
  let discovery: Promise<oidc.Configuration> | undefined;

  function configuration() {
    return (discovery ??= oidc
      .discovery(issuer, settings.clientId, settings.clientSecret)
      .then((config) => {
        oidc.enableNonRepudiationChecks(config);
        return config;
      })
      .catch((error: unknown) => {
        discovery = undefined;
        throw error;
      }));
  }

  const jwks = createRemoteJWKSet(
    new URL(issuer.href.replace(/\/$/u, "") + "/jwks"),
  );

  function returnPath(path: string): string {
    if (!path.startsWith("/") || path.startsWith("//")) return "/";
    const url = new URL(path, settings.origin);
    if (url.origin !== settings.origin || url.pathname.startsWith("/v1/"))
      return "/";
    return url.pathname + url.search + url.hash;
  }

  return {
    origin: settings.origin,
    async begin(returnTo: string) {
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const authorization = oidc.buildAuthorizationUrl(await configuration(), {
        redirect_uri: callback.href,
        scope: "openid",
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      const transaction = JSON.stringify({
        verifier,
        state,
        nonce,
        expires: Date.now() + 600_000,
        returnTo: returnPath(returnTo),
      });
      return { authorization, transaction };
    },
    async complete(query: string, transaction: string) {
      const pending = challenge.parse(JSON.parse(transaction));
      if (pending.expires <= Date.now()) throw new Error("Login expired");
      const url = new URL(callback);
      url.search = query;
      const tokens = await oidc.authorizationCodeGrant(
        await configuration(),
        url,
        {
          pkceCodeVerifier: pending.verifier,
          expectedState: pending.state,
          expectedNonce: pending.nonce,
        },
      );
      const subject = tokens.claims()?.sub;
      const consumerId =
        subject && Object.hasOwn(settings.humans, subject)
          ? settings.humans[subject]
          : undefined;
      return { consumerId, returnTo: returnPath(pending.returnTo) };
    },
    async machine(token: string) {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer: settings.issuer,
          audience: settings.audience,
          requiredClaims: ["sub", "exp", "client_id"],
        });
        // A Logto client-credentials token's subject is the issuing M2M client.
        const { sub, client_id: clientId } = payload;
        if (!sub || sub !== clientId || !Object.hasOwn(settings.machines, sub))
          return;
        return { ...settings.machines[sub]!, principalId: sub };
      } catch {
        return undefined;
      }
    },
  };
}
