/** Consumer Storage HTTP documentation only. Runtime routes and SDK own behavior. */
const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const binary = { schema: { type: "string", format: "binary" } };
const security = [{ bearerAuth: [] }, { sessionCookie: [] }];
const read =
  "Requires an authenticated active Consumer with tickets:read. Identifiers and resources are owner-scoped; missing and foreign records are indistinguishable (404).";
const write =
  "Requires an authenticated active non-viewer Consumer with tickets:write. Session writes require CSRF; same Idempotency-Key and target recover the original request, not an additional effect. Resources are owner-scoped.";
const id = (name: string) => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
});
const query = (
  name: string,
  schema: object,
  description?: string,
  required = false,
) => ({
  name,
  in: "query",
  required,
  schema,
  ...(description && { description }),
});
const cursor = query(
  "cursor",
  { type: "string", minLength: 1, maxLength: 2048 },
  "Opaque cursor from the previous page.",
);
const limit = query("limit", { type: "integer", minimum: 1, maximum: 200 });
const page = [cursor, limit];
const range = {
  name: "Range",
  in: "header",
  required: false,
  schema: { type: "string", pattern: "^bytes=(?:[0-9]+-[0-9]*|-[0-9]+)$" },
  description:
    "One byte range only. Valid only for file downloads or export; malformed or multiple ranges return 400.",
};
const writeHeaders = [
  {
    name: "Idempotency-Key",
    in: "header",
    required: true,
    schema: { type: "string", minLength: 1, maxLength: 200 },
    description: "Retain this key for the same operation on the same resource.",
  },
  {
    name: "X-CSRF-Token",
    in: "header",
    required: false,
    schema: { type: "string" },
    description:
      "Required for a browser session write; bearer authentication does not require this header.",
  },
];
const cache = {
  "Cache-Control": {
    required: true,
    schema: { type: "string", const: "no-store" },
  },
};
const response = (description: string, name: string) => ({
  description,
  headers: cache,
  content: json(name),
});
const error = (description: string) => ({
  description,
  content: json("ApiErrorResponse"),
});
const errors = {
  "400": error("Invalid path, query, range syntax or write body."),
  "401": error("Authentication required or no longer valid."),
  "403": error(
    "Missing required scope, write role or session CSRF authorization.",
  ),
  "404": error("Resource or operation not visible to this owner."),
  "409": error("Storage conflict or operation requires reconciliation."),
  "422": error(
    "storage_content_unsupported: this content representation or provider capability is unsupported, not an authorization failure.",
  ),
  "503": error(
    "storage_unavailable: a supported source or complete readable replica is currently unavailable; retryable.",
  ),
};
const rangeError = {
  ...error("storage_range_unsupported or storage_range_not_satisfiable."),
  headers: {
    "Content-Range": {
      required: false,
      schema: { type: "string", pattern: "^bytes \\*/[0-9]+$" },
      description: "Returned when the total length is known.",
    },
  },
};
const contentDisposition = {
  schema: { type: "string" },
  description: "UTF-8 attachment filename. Only binary downloads include it.",
};
const length = {
  schema: { type: "integer", minimum: 0 },
  description: "Exact transferred byte count when known.",
};
const representation = {
  required: true,
  schema: ref("StorageExportRepresentation"),
  description:
    "Required for TAR exports. filesystem is a logical file archive; native-closure is a portable provider-native object closure; raw-disks is a portable raw-disk archive. Never present on ordinary application/octet-stream files.",
};
function binaryHeaders(archive: boolean, partial: boolean, mixed = false) {
  return {
    ...cache,
    "Content-Disposition": { ...contentDisposition, required: !mixed },
    "Accept-Ranges": {
      required: !mixed,
      schema: partial
        ? { type: "string", const: "bytes" }
        : { type: "string", enum: ["bytes", "none"] },
    },
    "Content-Length": { ...length, required: partial },
    ...(partial && {
      "Content-Range": {
        required: true,
        schema: { type: "string", pattern: "^bytes [0-9]+-[0-9]+/[0-9]+$" },
        description: "Exact served interval and complete object length.",
      },
    }),
    ...(archive && { "X-Hitchlet-Storage-Representation": representation }),
  };
}
const emptyBody = {
  required: false,
  content: {
    "application/json": {
      schema: { type: "object", additionalProperties: false, maxProperties: 0 },
    },
  },
};
function get(
  summary: string,
  name: string,
  parameters: object[] = [],
  description = read,
) {
  return {
    summary,
    description,
    security,
    parameters,
    responses: { "200": response(summary, name), ...errors },
  };
}
function mutation(
  summary: string,
  parameters: object[],
  responses: object,
  description = write,
) {
  return {
    summary,
    description,
    security,
    parameters: [...parameters, ...writeHeaders],
    requestBody: emptyBody,
    responses: { ...responses, ...errors },
  };
}

export function storageApiPaths() {
  const root = "/v1/storage";
  const paths: Record<string, object> = {
    [root + "/versions"]: {
      get: get(
        "List owner-retained immutable disk versions",
        "StorageVersionPage",
        [
          ...page,
          query("kind", { type: "string", enum: ["system", "workspace"] }),
          query(
            "slotId",
            { type: "string", format: "uuid" },
            "Workspace slot filter; cannot be combined with kind=system.",
          ),
        ],
      ),
    },
    [root + "/checkouts"]: {
      get: get("List owner-retained checkouts", "CheckoutPage", page),
    },
    [root + "/usage"]: {
      get: get(
        "Read the owner's retained and reserved Storage usage",
        "StorageUsage",
      ),
    },
    [root + "/references"]: {
      get: get(
        "List the owner's durable Storage references",
        "StorageReferencePage",
        [
          ...page,
          query(
            "versionId",
            { type: "string", format: "uuid" },
            "Mutually exclusive with checkoutId.",
          ),
          query(
            "checkoutId",
            { type: "string", format: "uuid" },
            "Mutually exclusive with versionId.",
          ),
        ],
      ),
    },
    [root + "/references/{referenceId}"]: {
      delete: mutation(
        "Release one exact owner reference",
        [id("referenceId")],
        {
          "200": response(
            "Completed release or completed original replay",
            "StorageOperationView",
          ),
          "202": response(
            "Release accepted; retained dependencies and physical effects are reconciled separately",
            "StorageOperationView",
          ),
        },
      ),
    },
    [root + "/operations/{operationId}"]: {
      get: get(
        "Read the original Storage operation and state",
        "StorageOperationView",
        [id("operationId")],
      ),
    },
    [root + "/operations/{operationId}/save-receipt"]: {
      get: get(
        "Read the committed receipt for the original save",
        "StorageSaveReceipt",
        [id("operationId")],
        read +
          " A null receipt means the authorized save has not committed; other operation kinds are not found.",
      ),
    },
    [root + "/operations/{operationId}/retry"]: {
      post: mutation(
        "Reconcile the original partial or unknown Storage operation",
        [id("operationId")],
        {
          "200": response(
            "Original operation already completed",
            "StorageOperationView",
          ),
          "202": response(
            "Original operation is pending, running, partial or unknown",
            "StorageOperationView",
          ),
        },
        write +
          " Recovery preserves the same operation ID and existing evidence. Failed operations return 409 and require reconciliation; no new effect is implied.",
      ),
    },
  };
  for (const kind of ["version", "checkout"] as const) {
    const checkout = kind === "checkout",
      param = checkout ? "checkoutId" : "versionId",
      prefix =
        root + "/" + (checkout ? "checkouts" : "versions") + "/{" + param + "}";
    const resourceParameter = id(param);
    paths[prefix] = {
      get: get(
        "Read the exact owner-retained " + kind,
        checkout ? "CheckoutView" : "StorageVersionView",
        [resourceParameter],
      ),
    };
    paths[prefix + "/files"] = {
      get: {
        summary:
          "Read a directory or download one ordinary file from a retained disk",
        description:
          read +
          " Directory reads use pagination and no Range. Files require a normalized relative path and do not use pagination. Registry-only native closures do not imply an available readonly filesystem view.",
        security,
        parameters: [
          resourceParameter,
          query(
            "kind",
            { type: "string", enum: ["directory", "file"] },
            "Choose a directory listing or one ordinary file.",
            true,
          ),
          query(
            "path",
            { type: "string" },
            "Relative logical path. Required for file; absent for directory root.",
          ),
          ...page,
          ...(checkout
            ? [
                query(
                  "slotKind",
                  { type: "string", enum: ["system", "workspace"] },
                  "Checkout reads must select one logical disk.",
                  true,
                ),
                query(
                  "slotId",
                  { type: "string", format: "uuid" },
                  "Required exactly when slotKind=workspace; forbidden for system.",
                ),
              ]
            : []),
          range,
        ],
        responses: {
          "200": {
            description:
              "Directory JSON or complete ordinary file bytes; attachment headers apply only to file bytes.",
            headers: binaryHeaders(false, false, true),
            content: {
              ...json("StorageDirectoryRead"),
              "application/octet-stream": binary,
            },
          },
          "206": {
            description:
              "Exact ordinary file range; no archive representation header.",
            headers: binaryHeaders(false, true),
            content: { "application/octet-stream": binary },
          },
          ...errors,
          "416": rangeError,
        },
      },
    };
    paths[prefix + "/export"] = {
      get: {
        summary:
          "Stream the complete retained resource in its verified portable TAR representation",
        description:
          read +
          " Export can return filesystem, native-closure or raw-disks. Read the required representation header; do not treat a native closure or a raw disk as a filesystem listing. Runtime memory snapshots, borrowed mounts and management credentials are not public archive content.",
        security,
        parameters: [resourceParameter, range],
        responses: {
          "200": {
            description: "Complete portable TAR stream",
            headers: binaryHeaders(true, false),
            content: { "application/x-tar": binary },
          },
          "206": {
            description: "Exact byte range of a stable portable TAR stream",
            headers: binaryHeaders(true, true),
            content: { "application/x-tar": binary },
          },
          ...errors,
          "416": rangeError,
        },
      },
    };
    paths[prefix + "/derive"] = {
      post: mutation(
        "Create an independent retention reference to the same immutable resource",
        [resourceParameter],
        {
          "201": response(
            "Retention reference; no writable branch or compute is created",
            "StorageReferenceView",
          ),
        },
      ),
    };
    paths[prefix + "/archive"] = {
      post: mutation(
        "Archive the exact retained resource",
        [resourceParameter],
        {
          "200": response(
            "Completed verified destination closure or original replay",
            "StorageOperationView",
          ),
          "202": response(
            "Archive accepted; completion requires receiver-verified destination closure",
            "StorageOperationView",
          ),
        },
      ),
    };
  }
  return paths;
}
