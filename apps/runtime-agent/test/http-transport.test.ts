import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { afterEach, expect, it } from "vitest";
import {
  loadRuntimeServerCredentials,
  requestHasBearerToken,
} from "../src/http-transport.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

function request(authorization?: string): IncomingMessage {
  return {
    headers: authorization === undefined ? {} : { authorization },
  } as IncomingMessage;
}

it("accepts only an exact bearer token on shared Runtime HTTP transports", () => {
  expect(
    requestHasBearerToken(request("Bearer fixture-token"), "fixture-token"),
  ).toBe(true);
  expect(requestHasBearerToken(request("fixture-token"), "fixture-token")).toBe(
    false,
  );
  expect(
    requestHasBearerToken(request("Bearer other-token"), "fixture-token"),
  ).toBe(false);
  expect(requestHasBearerToken(request(), "fixture-token")).toBe(false);
});

it("loads shared credentials and rejects an empty or multi-line token", async () => {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-http-transport-"));
  roots.push(root);
  const config = {
    host: "127.0.0.1",
    port: 4430,
    tokenFile: join(root, "token"),
    caFile: join(root, "ca.pem"),
    certFile: join(root, "cert.pem"),
    keyFile: join(root, "key.pem"),
  };
  await Promise.all([
    writeFile(config.tokenFile, "fixture-token\n"),
    writeFile(config.caFile, "ca"),
    writeFile(config.certFile, "cert"),
    writeFile(config.keyFile, "key"),
  ]);
  await expect(loadRuntimeServerCredentials(config)).resolves.toEqual({
    token: "fixture-token",
    ca: Buffer.from("ca"),
    cert: Buffer.from("cert"),
    key: Buffer.from("key"),
  });
  for (const token of ["", "first\nsecond\n"]) {
    await writeFile(config.tokenFile, token);
    await expect(loadRuntimeServerCredentials(config)).rejects.toThrow(
      "Runtime Agent token file is empty or invalid",
    );
  }
});
