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
  const audience = "https://fixture-hitchlet.example.test/api";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "fixture",
    alg: "RS256",
    use: "sig",
  };
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) => {
      if (String(input) === issuer + "/jwks")
        return Promise.resolve(Response.json({ keys: [key] }));
      return fetch(input, init);
    });
  onTestFinished(() => {
    mock.mockRestore();
  });

  return {
    configFile,
    async writeMachines(machines: Readonly<Record<string, Machine>>) {
      await writeFile(
        configFile,
        JSON.stringify({
          issuer,
          origin: "https://fixture-hitchlet.example.test",
          audience,
          clientId: "fixture-web",
          clientSecret: "fixture-web-secret",
          humans: {},
          machines,
        }),
        { mode: 0o600 },
      );
    },
    token(clientId: string) {
      return new SignJWT({ client_id: clientId })
        .setProtectedHeader({ alg: "RS256", kid: key.kid })
        .setSubject(clientId)
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    },
  };
}
