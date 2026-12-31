import { expect, it } from "vitest";
import { managementApiPaths } from "../src/entrypoints/management-http/management-openapi.js";

it("documents read-only catalog preview without a required command key", () => {
  const paths = managementApiPaths();
  expect(paths["/v1/catalog"].get.parameters).toContainEqual(
    expect.objectContaining({
      name: "projectCapabilities",
      in: "query",
      required: false,
    }),
  );
  const preview = paths["/v1/catalog/preview"].post;
  expect(preview.parameters).not.toContainEqual(
    expect.objectContaining({ name: "Idempotency-Key" }),
  );
  expect(paths["/v1/admin/consumers"].post.parameters).toContainEqual(
    expect.objectContaining({ name: "Idempotency-Key", required: true }),
  );
});
