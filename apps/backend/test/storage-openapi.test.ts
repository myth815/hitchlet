import { expect, it } from "vitest";
import { openApiDocument } from "../src/entrypoints/http/openapi.js";

type Parameter = { name: string; in: string; required: boolean };
type ResponseDoc = {
  headers?: Record<string, { required?: boolean; schema: object }>;
  content?: Record<string, { schema: object }>;
  description: string;
};
type OperationDoc = {
  security: unknown;
  parameters: Parameter[];
  responses: Record<string, ResponseDoc>;
  description: string;
};
const doc = openApiDocument() as unknown as {
  paths: Record<string, Record<string, OperationDoc>>;
  components: { schemas: Record<string, any> };
};
const storage = Object.fromEntries(
  Object.entries(doc.paths).filter(([path]) => path.startsWith("/v1/storage/")),
);
const header = "X-Hitchlet-Storage-Representation";
it("documents every consumer Storage route with owner isolation and correct write credentials", () => {
  const expected = [
    "/v1/storage/versions",
    "/v1/storage/checkouts",
    "/v1/storage/usage",
    "/v1/storage/references",
    "/v1/storage/references/{referenceId}",
    "/v1/storage/operations/{operationId}",
    "/v1/storage/operations/{operationId}/save-receipt",
    "/v1/storage/operations/{operationId}/retry",
  ];
  for (const [prefix, id] of [
    ["versions", "versionId"],
    ["checkouts", "checkoutId"],
  ]) {
    const path = "/v1/storage/" + prefix + "/{" + id + "}";
    expected.push(
      path,
      ...["files", "export", "derive", "archive"].map((x) => path + "/" + x),
    );
  }
  expect(Object.keys(storage).sort()).toEqual(expected.sort());
  for (const methods of Object.values(storage))
    for (const [method, op] of Object.entries(methods)) {
      expect(op.security).toEqual([{ bearerAuth: [] }, { sessionCookie: [] }]);
      expect(op.responses["401"]).toBeDefined();
      expect(op.responses["404"]!.description).toContain("owner");
      const key = op.parameters.find((p) => p.name === "Idempotency-Key");
      if (method === "get") expect(key).toBeUndefined();
      else {
        expect(key).toMatchObject({ in: "header", required: true });
        expect(op.parameters).toContainEqual(
          expect.objectContaining({ name: "X-CSRF-Token", required: false }),
        );
      }
    }
  expect(
    storage["/v1/storage/operations/{operationId}/retry"]!.post!.description,
  ).toContain("Failed operations return 409");
});
it("requires explicit archive representation on both TAR statuses and forbids it on ordinary files", () => {
  for (const kind of ["versions/{versionId}", "checkouts/{checkoutId}"]) {
    const prefix = "/v1/storage/" + kind;
    const files = storage[prefix + "/files"]!.get!,
      exported = storage[prefix + "/export"]!.get!;
    for (const status of ["200", "206"]) {
      expect(exported.responses[status]!.headers?.[header]).toMatchObject({
        required: true,
        schema: { $ref: "#/components/schemas/StorageExportRepresentation" },
      });
      expect(
        exported.responses[status]!.content?.["application/x-tar"],
      ).toBeDefined();
      expect(files.responses[status]!.headers?.[header]).toBeUndefined();
      expect(
        files.responses[status]!.content?.["application/octet-stream"],
      ).toBeDefined();
    }
    expect(files.responses["200"]!.content?.["application/json"]).toBeDefined();
    expect(
      exported.responses["206"]!.headers?.["Content-Range"]?.required,
    ).toBe(true);
    expect(
      exported.responses["206"]!.headers?.["Content-Length"]?.required,
    ).toBe(true);
    expect(exported.responses["422"]!.description).toContain(
      "storage_content_unsupported",
    );
    expect(exported.responses["503"]!.description).toContain(
      "storage_unavailable",
    );
  }
  const resolve = (schema: any): any =>
    schema?.$ref
      ? resolve(doc.components.schemas[schema.$ref.split("/").at(-1)!])
      : schema;
  expect(
    resolve(doc.components.schemas.StorageExportRepresentation).enum,
  ).toEqual(["filesystem", "native-closure", "raw-disks"]);
  expect(
    resolve(doc.components.schemas.StorageStreamMetadata).properties
      .representation,
  ).toBeDefined();
});
