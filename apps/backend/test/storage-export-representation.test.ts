import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { registerStorageRoutes } from "../src/entrypoints/http/storage-routes.js";
import type { IdentifyRequest } from "../src/entrypoints/http/http-authenticator.js";
import type { ConsumerStorage } from "../src/workflows/manage-storage/consumer-storage.js";
it("HTTP exposes an explicit portable representation, not a Registry path or token", async () => {
  const app = Fastify(),
    owner = randomUUID(),
    version = randomUUID();
  const identify = (async () => ({
    consumerId: owner,
    role: "owner",
    scopes: ["tickets:read"],
  })) as unknown as IdentifyRequest;
  const storage = {
    async export(actual: string, resource: unknown) {
      expect(actual).toBe(owner);
      expect(resource).toEqual({ kind: "version", versionId: version });
      return {
        metadata: {
          fileName: "retained.tar",
          contentType: "application/x-tar",
          representation: "native-closure",
          acceptRanges: false,
        },
        body: new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1, 2]));
            c.close();
          },
        }),
      };
    },
  } as unknown as ConsumerStorage;
  registerStorageRoutes(app, identify, storage);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/v1/storage/versions/" + version + "/export",
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-hitchlet-storage-representation"]).toBe(
      "native-closure",
    );
    expect(response.headers["content-disposition"]).toContain("retained.tar");
  } finally {
    await app.close();
  }
});
