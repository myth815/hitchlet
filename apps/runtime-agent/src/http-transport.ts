import https from "node:https";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { equalSecret } from "./canonical.js";

export type ServerConfig = Readonly<{
  host: string;
  port: number;
  tokenFile: string;
  caFile: string;
  certFile: string;
  keyFile: string;
}>;

export type RuntimeServerCredentials = Readonly<{
  token: string;
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
}>;

/** Loads the shared mTLS credential set used by Docker and VM Runtime entries. */
export async function loadRuntimeServerCredentials(
  config: ServerConfig,
): Promise<RuntimeServerCredentials> {
  const [tokenText, ca, cert, key] = await Promise.all([
    readFile(config.tokenFile, "utf8"),
    readFile(config.caFile),
    readFile(config.certFile),
    readFile(config.keyFile),
  ]);
  const token = tokenText.trim();
  if (!token || token.includes("\n"))
    throw new Error("Runtime Agent token file is empty or invalid");
  return { token, ca, cert, key };
}

/** Creates the common mTLS listener used by Docker and VM Runtime transports. */
export function createRuntimeHttpsServer(
  credentials: RuntimeServerCredentials,
  listener: (request: IncomingMessage, response: ServerResponse) => void,
): https.Server {
  return https.createServer(
    {
      key: credentials.key,
      cert: credentials.cert,
      ca: credentials.ca,
      requestCert: true,
      rejectUnauthorized: true,
    },
    listener,
  );
}

/** Exact bearer comparison shared by Runtime HTTP action transports. */
export function requestHasBearerToken(
  request: IncomingMessage,
  token: string,
): boolean {
  const authorization = request.headers.authorization ?? "";
  const received = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  return equalSecret(received, token);
}

export async function listenRuntimeServer(
  server: https.Server,
  host: string,
  port: number,
): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address() as AddressInfo;
}
