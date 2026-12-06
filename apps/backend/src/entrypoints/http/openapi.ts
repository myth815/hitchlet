import {
  PowerExecutionStartSchema,
  PowerExecutionCommandSchema,
  PowerExecutionSchema,
  PowerExecutionViewSchema,
  HostPowerEventSchema,
  HostPowerDirectiveSchema,
  HyperVUbuntuDockerRequestSchema,
  HyperVUbuntuRequestSchema,
  HyperVUbuntuViewSchema,
} from "@hitchlet/contracts/admin";
import {
  DiagnosticsSchema,
  CredentialListSchema,
  SystemHealthSchema,
  AdmissionPauseSchema,
  BackupViewSchema,
  BackupListSchema,
  BackupCreateSchema,
  CredentialRotationSchema,
  CredentialReceiptSchema,
  RecoveryApprovalSchema,
} from "@hitchlet/contracts/admin";
import {
  ConsoleCredentialRequestSchema,
  ConsoleCredentialViewSchema,
  ConsoleCommandSchema,
  ConsoleResultSchema,
  VsCodeMountRequestSchema,
  VsCodeMountReceiptSchema,
} from "@hitchlet/contracts";
import { toPublicJsonSchema } from "@hitchlet/contracts";
import { z } from "zod";
import {
  hostPairingRequestSchema,
  hostPairingReceiptSchema,
  hostEnrollRequestSchema,
  hostEnrollReceiptSchema,
  hostBootRequestSchema,
  hostBootReceiptSchema,
  hostHeartbeatSchema,
  hostHeartbeatReceiptSchema,
  hostSessionViewSchema,
  hostAgentViewSchema,
  hostRevokeRequestSchema,
  hostSnapshotViewSchema,
} from "@hitchlet/contracts/internal";
import { PowerSchemas } from "@hitchlet/contracts/admin";
import { AdminSchemas } from "../management-http/admin-protocol.js";
import { managementApiPaths } from "../management-http/management-openapi.js";

export function openApiDocument(consumerTickets: boolean = false) {
  const converted = toPublicJsonSchema() as {
    properties: Record<string, unknown>;
    $defs?: Record<string, unknown>;
  };
  const rewriteRefs = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewriteRefs);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "$ref" &&
        typeof item === "string" &&
        item.startsWith("#/$defs/")
          ? item.replace("#/$defs/", "#/components/schemas/")
          : rewriteRefs(item),
      ]),
    );
  };
  const schemas = rewriteRefs({
    ...(converted.$defs ?? {}),
    ...converted.properties,
  }) as Record<string, unknown>;
  schemas.ConsoleCredentialRequest = z.toJSONSchema(
    ConsoleCredentialRequestSchema,
  );
  schemas.ConsoleCredentialView = z.toJSONSchema(ConsoleCredentialViewSchema);
  schemas.ConsoleCommand = z.toJSONSchema(ConsoleCommandSchema);
  schemas.ConsoleResult = z.toJSONSchema(ConsoleResultSchema);
  schemas.VsCodeMountRequest = z.toJSONSchema(VsCodeMountRequestSchema);
  schemas.VsCodeMountReceipt = z.toJSONSchema(VsCodeMountReceiptSchema);
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: unknown) => ({ "application/json": { schema } });
  const response = (description: string, schema?: unknown) => ({
    description,
    ...(schema ? { content: json(schema) } : {}),
  });
  const errors = {
    "401": response("Authentication required", ref("ApiErrorResponse")),
    "403": response("Forbidden", ref("ApiErrorResponse")),
    "404": response("Not found", ref("ApiErrorResponse")),
    "409": response("Conflict", ref("ApiErrorResponse")),
    "412": response("Version conflict", ref("ApiErrorResponse")),
    "422": response("Invalid request", ref("ApiErrorResponse")),
    "429": response("Admission limit", ref("ApiErrorResponse")),
    "503": response("Recovery or storage unavailable", ref("ApiErrorResponse")),
  };
  const errorsExceptConflict = {
    "401": errors["401"],
    "403": errors["403"],
    "404": errors["404"],
    "412": errors["412"],
    "422": errors["422"],
    "429": errors["429"],
    "503": errors["503"],
  };
  const security = [{ bearerAuth: [] }, { sessionCookie: [] }];
  const parameter = (
    name: string,
    location: "path" | "query" | "header",
    schema: unknown,
    required = true,
  ) => ({ name, in: location, required, schema });
  const pathId = (name: string) =>
    parameter(name, "path", { type: "string", format: "uuid" });
  const ifMatch = () =>
    parameter("If-Match", "header", {
      type: "string",
      pattern: '^\\"?[1-9][0-9]*\\"?$',
    });
  const body = (name: string) => ({ required: true, content: json(ref(name)) });
  const operation = (
    summary: string,
    successCode: string,
    successSchema: string,
    extra: Record<string, unknown> = {},
  ) => ({
    summary,
    security,
    responses: {
      [successCode]: response(summary, ref(successSchema)),
      ...errors,
    },
    ...extra,
  });
  const adminOperation = (
    summary: string,
    successCode = "200",
    requestSchema: z.ZodType | undefined,
    responseSchema: z.ZodType,
    parameters: Record<string, unknown>[] = [],
  ) => ({
    summary,
    description: "Requires a full-scope administrator bearer or session.",
    security,
    ...(parameters.length ? { parameters } : {}),
    ...(requestSchema
      ? {
          requestBody: {
            required: true,
            content: json(z.toJSONSchema(requestSchema)),
          },
        }
      : {}),
    responses: {
      [successCode]: response(summary, z.toJSONSchema(responseSchema)),
      ...errors,
    },
  });
  const collaboratorHoldOperation = (
    summary: string,
    successCode = "200",
    requestSchema: z.ZodType | undefined,
    responseSchema: z.ZodType,
    parameters: Record<string, unknown>[] = [],
  ) => ({
    ...adminOperation(
      summary,
      successCode,
      requestSchema,
      responseSchema,
      parameters,
    ),
    description:
      "Requires an active authenticated Consumer with the matching tickets scope. Write operations are limited to a machine with an existing authorized Node; read-by-ID and release are limited to the Hold owner.",
  });
  return {
    openapi: "3.1.0",
    info: { title: "Hitchlet API", version: "1.0.0" },
    paths: {
      ...managementApiPaths(),
      "/v1/machines/{machineId}/power-executions": {
        get: adminOperation(
          "Read independent native power qualification and execution history",
          "200",
          undefined,
          PowerExecutionViewSchema,
          [pathId("machineId")],
        ),
        post: adminOperation(
          "Start guarded native normal shutdown; explicit qualification is installation opt-in",
          "200",
          PowerExecutionStartSchema,
          PowerExecutionSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/power-executions/{cycleId}/command": {
        post: adminOperation(
          "CAS cancel or bounded WOL request",
          "200",
          PowerExecutionCommandSchema,
          PowerExecutionSchema,
          [pathId("machineId"), pathId("cycleId")],
        ),
      },
      "/v1/agents/{agentId}/power": {
        post: {
          ...adminOperation(
            "Authenticated native Host prepare/commit/accepted exchange",
            "200",
            HostPowerEventSchema,
            HostPowerDirectiveSchema,
            [pathId("agentId")],
          ),
          security: [{ hostCredential: [] }],
        },
      },
      "/v1/machines/{machineId}/power": {
        get: adminOperation(
          "Read power configuration and real-execution blockers",
          "200",
          undefined,
          PowerSchemas.PowerConfigurationSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/power-policy/dry-run": {
        post: adminOperation(
          "Preview isolated power policy without saving",
          "200",
          PowerSchemas.PowerConfigurationUpdateSchema,
          PowerSchemas.PowerPolicyPreviewSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/power-policy": {
        put: adminOperation(
          "CAS save dry-run power policy",
          "200",
          PowerSchemas.PowerConfigurationUpdateSchema,
          PowerSchemas.PowerConfigurationSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/power-capabilities": {
        put: adminOperation(
          "CAS save unsupported/unverified capability conclusions; cannot verify hardware",
          "200",
          PowerSchemas.PowerCapabilityUpdateSchema,
          PowerSchemas.PowerConfigurationSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/smart-plug-binding": {
        put: adminOperation(
          "CAS bind exclusive plug identity and fixed secret reference",
          "200",
          PowerSchemas.SmartPlugBindingUpdateSchema,
          PowerSchemas.PowerConfigurationSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/power-previews": {
        get: adminOperation(
          "List isolated persistent simulations",
          "200",
          undefined,
          PowerSchemas.PowerPreviewStateSchema.array(),
          [pathId("machineId")],
        ),
        post: adminOperation(
          "Start isolated persistent simulation; never executes power",
          "201",
          PowerSchemas.PowerPreviewStartSchema,
          PowerSchemas.PowerPreviewStateSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/power-previews/{previewId}": {
        get: adminOperation(
          "Read isolated simulation",
          "200",
          undefined,
          PowerSchemas.PowerPreviewStateSchema,
          [pathId("machineId"), pathId("previewId")],
        ),
      },
      "/v1/machines/{machineId}/power-previews/{previewId}/advance": {
        post: adminOperation(
          "CAS advance synthetic power event; never a real receipt",
          "200",
          PowerSchemas.PowerPreviewAdvanceSchema,
          PowerSchemas.PowerPreviewStateSchema,
          [pathId("machineId"), pathId("previewId")],
        ),
      },
      "/v1/agents/pairings": {
        post: adminOperation(
          "Create or replace a disabled Host single-use pairing",
          "201",
          hostPairingRequestSchema,
          hostPairingReceiptSchema,
        ),
      },
      "/v1/agents/enroll": {
        post: {
          ...adminOperation(
            "Consume a five-minute Machine-bound pairing",
            "201",
            hostEnrollRequestSchema,
            hostEnrollReceiptSchema,
          ),
          security: [],
          description:
            "Single-use pairing credential. The returned Host credential is shown once; no-store.",
        },
      },
      "/v1/agents/{agentId}/session": {
        get: {
          ...adminOperation(
            "Read current Host control and sender epochs",
            "200",
            undefined,
            hostSessionViewSchema,
            [pathId("agentId")],
          ),
          security: [{ hostCredential: [] }],
          description:
            "Host bearer only; consumer and Runtime credentials are rejected.",
        },
      },
      "/v1/agents/{agentId}/boot": {
        post: {
          ...adminOperation(
            "Fence a new Host process with session epoch CAS",
            "200",
            hostBootRequestSchema,
            hostBootReceiptSchema,
            [pathId("agentId")],
          ),
          security: [{ hostCredential: [] }],
          description:
            "Host bearer only. Historical boot IDs cannot be revived.",
        },
      },
      "/v1/agents/{agentId}/heartbeat": {
        post: {
          ...adminOperation(
            "Persist an authenticated physical Host observation",
            "200",
            hostHeartbeatSchema,
            hostHeartbeatReceiptSchema,
            [pathId("agentId")],
          ),
          security: [{ hostCredential: [] }],
          description:
            "Host bearer only; binds installation, Machine, boot, epoch, sequence and time. Duplicate receipt does not refresh observation age.",
        },
      },
      "/v1/agents/{agentId}": {
        get: adminOperation(
          "Read non-secret Host registration",
          "200",
          undefined,
          hostAgentViewSchema,
          [pathId("agentId")],
        ),
      },
      "/v1/agents/{agentId}/revoke": {
        post: {
          ...adminOperation(
            "Revoke Host credentials with session CAS and reason audit",
            "204",
            hostRevokeRequestSchema,
            z.null(),
            [pathId("agentId")],
          ),
          responses: { "204": response("Host credential revoked"), ...errors },
        },
      },
      "/v1/machines/{machineId}/snapshot": {
        get: adminOperation(
          "Read latest Host evidence; stale or revoked observations are unknown",
          "200",
          undefined,
          hostSnapshotViewSchema.nullable(),
          [pathId("machineId")],
        ),
      },
      "/v1/admin/installation": {
        get: adminOperation(
          "Read non-secret installation and platform network-deny metadata",
          "200",
          undefined,
          AdminSchemas.AdminInstallationViewSchema,
        ),
      },
      "/v1/auth/session": {
        post: {
          summary:
            "Exchange a full-scope bearer credential for a browser session",
          security: [{ bearerAuth: [] }],
          responses: {
            "201": response("Session created", ref("AuthenticatedPrincipal")),
            "401": errors["401"],
            "403": errors["403"],
            "429": errors["429"],
            "422": errors["422"],
          },
        },
        delete: {
          summary: "Revoke the current browser session",
          security: [{ sessionCookie: [] }],
          parameters: [parameter("X-CSRF-Token", "header", { type: "string" })],
          responses: {
            "204": response("Session revoked"),
            "401": errors["401"],
            "403": errors["403"],
          },
        },
      },
      "/v1/auth/me": {
        get: operation(
          "Get the authenticated principal",
          "200",
          "AuthenticatedPrincipal",
        ),
      },
      "/v1/environments": {
        get: operation(
          "List accessible environments",
          "200",
          "EnvironmentPage",
          {
            parameters: [
              parameter(
                "scope",
                "query",
                { type: "string", enum: ["own", "managed"], default: "own" },
                false,
              ),
              parameter(
                "filter",
                "query",
                { type: "string", enum: ["active", "vm", "container"] },
                false,
              ),
              parameter("cursor", "query", { type: "string" }, false),
              parameter(
                "limit",
                "query",
                { type: "integer", minimum: 1, maximum: 200 },
                false,
              ),
            ],
            description:
              "Requires tickets:read. Consumers with disabled admission retain their own environments. Managed scope requires an active full administrator. With no filter, includes archived allocations. Active includes allocations whose cleanup has not completed.",
          },
        ),
      },
      "/v1/environments/{environmentId}": {
        get: operation(
          "Get an accessible allocation and its lifecycle",
          "200",
          "EnvironmentView",
          {
            parameters: [pathId("environmentId")],
            description:
              "Requires tickets:read. Owners can read their existing allocations. Active management roles can read other tenant allocations under their Ticket grants; active full administrators can also read infrastructure and topology.",
          },
        ),
      },
      "/v1/tickets": {
        get: operation(
          "List own tickets",
          "200",
          consumerTickets ? "ConsumerTicketSummaryPage" : "TicketSummaryPage",
          {
            parameters: [
              parameter("cursor", "query", { type: "string" }, false),
              parameter(
                "limit",
                "query",
                { type: "integer", minimum: 1, maximum: 200 },
                false,
              ),
              parameter("phase", "query", { type: "string" }, false),
            ],
          },
        ),
        post: operation(
          "Acquire a ticket",
          "202",
          consumerTickets ? "ConsumerAcquireReceipt" : "AcquireReceipt",
          {
            parameters: [
              parameter("Idempotency-Key", "header", { type: "string" }),
            ],
            requestBody: body("AcquireRequest"),
          },
        ),
      },
      "/v1/tickets/{ticketId}": {
        get: operation(
          "Get own ticket",
          "200",
          consumerTickets ? "ConsumerTicketView" : "TicketView",
          {
            parameters: [
              parameter("ticketId", "path", { type: "string", format: "uuid" }),
              parameter("If-None-Match", "header", { type: "string" }, false),
            ],
            responses: {
              "200": response(
                "Ticket snapshot",
                ref(consumerTickets ? "ConsumerTicketView" : "TicketView"),
              ),
              "304": response("Ticket has not changed"),
              ...errors,
            },
          },
        ),
        patch: operation("End own ticket", "202", "ConsumerTicketView", {
          parameters: [
            pathId("ticketId"),
            parameter("Idempotency-Key", "header", { type: "string" }),
          ],
          requestBody: body("ConsumerTicketEndRequest"),
          responses: {
            "200": response("Ticket has ended", ref("ConsumerTicketView")),
            "202": response("Ticket is closing", ref("ConsumerTicketView")),
            ...errors,
          },
        }),
      },
      "/v1/tickets/{ticketId}/ready-inventory": {
        get: operation(
          "Read own persisted ready inventory",
          "200",
          "TicketReadyInventory",
          {
            description:
              "Same active lease/generation, complete persisted ready manifest. No fresh native inspection or lifecycle effect.",
            parameters: [
              parameter("ticketId", "path", { type: "string", format: "uuid" }),
              parameter("leaseId", "query", { type: "string", format: "uuid" }),
              parameter("generation", "query", { type: "integer", minimum: 1 }),
              ...["allocationId", "manifestId", "manifestHash"].map((name) =>
                parameter(name, "query", { type: "string" }, false),
              ),
              parameter(
                "controlVersion",
                "query",
                { type: "integer", minimum: 1 },
                false,
              ),
            ],
          },
        ),
      },
      "/v1/tickets/{ticketId}/cleanup-proof": {
        get: operation(
          "Read own completed cleanup proof",
          "200",
          "TicketCleanupProof",
          {
            description:
              "Read-only tickets:read query. Actual lease/generation required; no lifecycle effect or Admin scope. Version 1.0 certifies ready-manifest cleanup; version 1.1 certifies pre-ready cleanup from the original create journal and final receipts. Incomplete or unknown effects are not a proof.",
            parameters: [
              parameter("ticketId", "path", { type: "string", format: "uuid" }),
              parameter("leaseId", "query", { type: "string", format: "uuid" }),
              parameter("generation", "query", { type: "integer", minimum: 1 }),
              ...[
                "allocationId",
                "cleanupOperationId",
                "manifestId",
                "manifestHash",
              ].map((name) =>
                parameter(name, "query", { type: "string" }, false),
              ),
              parameter(
                "cleanupControlVersion",
                "query",
                { type: "integer", minimum: 1 },
                false,
              ),
            ],
          },
        ),
      },
      ...(!consumerTickets
        ? {
            "/v1/tickets/{ticketId}/release": {
              post: operation("Release a ticket", "202", "TicketView", {
                parameters: [
                  parameter("ticketId", "path", {
                    type: "string",
                    format: "uuid",
                  }),
                  parameter("Idempotency-Key", "header", { type: "string" }),
                ],
                requestBody: body("ReleaseRequest"),
                responses: {
                  "200": response("Already released", ref("TicketView")),
                  "202": response("Reclaim in progress", ref("TicketView")),
                  ...errors,
                },
              }),
            },
            "/v1/tickets/{ticketId}/cancel": {
              post: operation("Cancel a ticket", "202", "TicketView", {
                parameters: [
                  parameter("ticketId", "path", {
                    type: "string",
                    format: "uuid",
                  }),
                  parameter("Idempotency-Key", "header", { type: "string" }),
                ],
                requestBody: body("CancelRequest"),
                responses: {
                  "200": response("Already released", ref("TicketView")),
                  "202": response(
                    "Cancellation or reclaim is in progress",
                    ref("TicketView"),
                  ),
                  ...errors,
                },
              }),
            },
          }
        : {}),
      "/v1/tickets/{ticketId}/revoke": {
        post: operation("Revoke a ticket as operator", "202", "TicketView", {
          parameters: [
            parameter("ticketId", "path", { type: "string", format: "uuid" }),
            parameter("Idempotency-Key", "header", { type: "string" }),
          ],
          requestBody: body("RevokeRequest"),
          responses: {
            "200": response("Already released", ref("TicketView")),
            "202": response(
              "Revocation or reclaim is in progress",
              ref("TicketView"),
            ),
            ...errors,
          },
        }),
      },
      ...(!consumerTickets
        ? {
            "/v1/tickets/{ticketId}/renew": {
              post: operation(
                "Propose a lease renewal",
                "200",
                "RenewReceipt",
                {
                  parameters: [
                    parameter("ticketId", "path", {
                      type: "string",
                      format: "uuid",
                    }),
                    parameter("Idempotency-Key", "header", { type: "string" }),
                  ],
                  requestBody: body("RenewRequest"),
                  responses: {
                    "200": response("Confirmed renewal", ref("RenewReceipt")),
                    "202": response("Pending renewal", ref("RenewOutcome")),
                    "409": response("Rejected renewal", ref("RenewOutcome")),
                    ...errorsExceptConflict,
                  },
                },
              ),
            },
            "/v1/tickets/{ticketId}/renewals/{renewalId}": {
              get: operation(
                "Get a renewal decision",
                "200",
                "LeaseRenewalView",
                {
                  parameters: [
                    parameter("ticketId", "path", {
                      type: "string",
                      format: "uuid",
                    }),
                    parameter("renewalId", "path", {
                      type: "string",
                      format: "uuid",
                    }),
                  ],
                },
              ),
            },
          }
        : {}),
      "/v1/tickets/{ticketId}/console-credentials": {
        post: operation(
          "Prepare existing workspace interactive access",
          "200",
          "ConsoleCredentialView",
          {
            parameters: [
              pathId("ticketId"),
              parameter("Idempotency-Key", "header", { type: "string" }),
            ],
            requestBody: body("ConsoleCredentialRequest"),
          },
        ),
        get: operation(
          "Read or recover existing workspace interactive access",
          "200",
          "ConsoleCredentialView",
          {
            parameters: [
              pathId("ticketId"),
              {
                name: "generation",
                in: "query",
                required: true,
                schema: { type: "integer", minimum: 1 },
              },
            ],
          },
        ),
      },
      "/v1/tickets/{ticketId}/console": {
        post: operation(
          "Operate the owner claimed VM console",
          "200",
          "ConsoleResult",
          {
            parameters: [pathId("ticketId")],
            requestBody: body("ConsoleCommand"),
          },
        ),
      },
      "/v1/tickets/{ticketId}/access": {
        post: operation("Get Simulator access material", "200", "AccessGrant", {
          parameters: [
            parameter("ticketId", "path", { type: "string", format: "uuid" }),
            parameter("Idempotency-Key", "header", { type: "string" }),
          ],
          requestBody: body("AccessCommandRequest"),
        }),
      },
      "/v1/tickets/{ticketId}/tools/vscode": {
        post: operation(
          "Mount the VS Code tool package in the original lease",
          "200",
          "VsCodeMountReceipt",
          {
            parameters: [
              pathId("ticketId"),
              parameter("Idempotency-Key", "header", { type: "string" }),
            ],
            requestBody: body("VsCodeMountRequest"),
          },
        ),
      },
      "/v1/tickets/{ticketId}/events": {
        get: operation("List own ticket events", "200", "ResourceEventPage", {
          parameters: [
            parameter("ticketId", "path", { type: "string", format: "uuid" }),
            parameter(
              "after",
              "query",
              { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" },
              false,
            ),
            parameter(
              "limit",
              "query",
              { type: "integer", minimum: 1, maximum: 200 },
              false,
            ),
          ],
        }),
      },
      "/v1/events": {
        get: operation("List own events", "200", "ResourceEventPage", {
          parameters: [
            parameter(
              "after",
              "query",
              { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" },
              false,
            ),
            parameter(
              "limit",
              "query",
              { type: "integer", minimum: 1, maximum: 200 },
              false,
            ),
            parameter(
              "ticketId",
              "query",
              { type: "string", format: "uuid" },
              false,
            ),
          ],
        }),
      },
      "/v1/events/stream": {
        get: {
          summary: "Stream authorized events with resumable EventCursor",
          security,
          parameters: [
            parameter(
              "Last-Event-ID",
              "header",
              { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" },
              false,
            ),
            parameter(
              "after",
              "query",
              { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" },
              false,
            ),
            parameter(
              "ticketId",
              "query",
              { type: "string", format: "uuid" },
              false,
            ),
          ],
          responses: {
            "200": {
              description: "Server-sent ResourceEvent envelopes",
              content: { "text/event-stream": { schema: { type: "string" } } },
            },
            ...errors,
          },
        },
      },
      "/v1/images": {
        get: operation("List authorized images", "200", "ImageSummaryPage", {
          parameters: [
            parameter("cursor", "query", { type: "string" }, false),
            parameter(
              "limit",
              "query",
              { type: "integer", minimum: 1, maximum: 200 },
              false,
            ),
          ],
        }),
        post: adminOperation(
          "Register a digest-pinned draft image",
          "201",
          AdminSchemas.ImageDraftSchema,
          AdminSchemas.DraftCreationReceiptSchema,
        ),
      },
      "/v1/images/{imageId}/versions": {
        post: adminOperation(
          "Register another immutable architecture/version under an existing image",
          "201",
          AdminSchemas.ImageVersionDraftSchema,
          AdminSchemas.DraftCreationReceiptSchema,
          [pathId("imageId")],
        ),
      },
      "/v1/admin/image-versions/{versionId}": {
        get: adminOperation(
          "Read an internal draft image version and artifacts",
          "200",
          undefined,
          AdminSchemas.DraftVersionViewSchema,
          [pathId("versionId")],
        ),
      },
      "/v1/admin/image-versions": {
        get: adminOperation(
          "List image version summaries across draft and publication states",
          "200",
          undefined,
          z.array(AdminSchemas.AdminImageVersionSummarySchema),
        ),
      },
      "/v1/admin/image-versions/{versionId}/validations": {
        get: adminOperation(
          "List validation history for an image version",
          "200",
          undefined,
          z.array(AdminSchemas.AdminValidationHistoryItemSchema),
          [pathId("versionId")],
        ),
      },
      "/v1/admin/images/{imageId}/aliases": {
        get: adminOperation(
          "Read current image aliases and CAS versions",
          "200",
          undefined,
          z.array(AdminSchemas.AdminImageAliasViewSchema),
          [pathId("imageId")],
        ),
      },
      "/v1/nodes/{nodeId}/image-cache/operations/{operationId}": {
        get: adminOperation(
          "Read a safe receipt for one image-cache operation",
          "200",
          undefined,
          AdminSchemas.AdminCacheOperationReceiptSchema,
          [pathId("nodeId"), pathId("operationId")],
        ),
      },
      "/v1/image-versions/{versionId}": {
        get: operation(
          "Get an authorized image version",
          "200",
          "ImageVersionView",
          {
            parameters: [
              parameter("versionId", "path", {
                type: "string",
                format: "uuid",
              }),
            ],
          },
        ),
      },
      "/v1/provider-connections": {
        get: adminOperation(
          "List verified Portainer and Tart connection revisions",
          "200",
          undefined,
          z.array(AdminSchemas.ProviderConnectionViewSchema),
        ),
        post: adminOperation(
          "Persist and run a read-only Portainer or authenticated Tart facts discovery",
          "202",
          AdminSchemas.ProviderConnectionInputSchema,
          AdminSchemas.ProviderOperationReceiptSchema,
        ),
      },
      "/v1/provider-discovery/{operationId}/retry": {
        post: adminOperation(
          "Retry a persisted Portainer discovery",
          "200",
          undefined,
          AdminSchemas.ProviderOperationReceiptSchema,
          [pathId("operationId")],
        ),
      },
      "/v1/provider-discovery/{operationId}": {
        get: adminOperation(
          "Read a safe Portainer discovery operation receipt",
          "200",
          undefined,
          AdminSchemas.ProviderOperationReceiptSchema,
          [pathId("operationId")],
        ),
      },
      "/v1/provider-connections/{connectionId}/revisions": {
        post: adminOperation(
          "Probe and persist a same-Engine connection revision",
          "202",
          AdminSchemas.PortainerConnectionInputSchema,
          AdminSchemas.ProviderOperationReceiptSchema,
          [pathId("connectionId")],
        ),
      },
      "/v1/provider-connection-proposals/{operationId}/retry": {
        post: adminOperation(
          "Retry a persisted same-Engine connection revision proposal",
          "200",
          undefined,
          AdminSchemas.ProviderOperationReceiptSchema,
          [pathId("operationId")],
        ),
      },
      "/v1/provider-connection-proposals/{operationId}": {
        get: adminOperation(
          "Read a safe connection revision operation receipt",
          "200",
          undefined,
          AdminSchemas.ProviderOperationReceiptSchema,
          [pathId("operationId")],
        ),
      },
      "/v1/provider-connections/{connectionId}/activate-revision": {
        post: adminOperation(
          "CAS-activate a verified connection revision",
          "200",
          AdminSchemas.ConnectionActivationSchema,
          AdminSchemas.ConnectionActivationReceiptSchema,
          [pathId("connectionId"), ifMatch()],
        ),
      },
      "/v1/machines": {
        get: adminOperation(
          "List machine, Node, pool dependencies and human-use dry-run explanations",
          "200",
          undefined,
          z.array(AdminSchemas.MachineDependencyViewSchema),
        ),
        post: adminOperation(
          "Register a conservative manual machine budget",
          "201",
          AdminSchemas.MachineInputSchema,
          AdminSchemas.MachineReceiptSchema,
        ),
      },
      "/v1/admin/profile-grants/revoke/preview": {
        post: adminOperation(
          "Preview revision revocation without mutation; unsupported VM/infrastructure dependencies disable execution",
          "200",
          AdminSchemas.ProfileGrantRevokeRequestSchema,
          AdminSchemas.RevocationImpactSchema,
        ),
      },
      "/v1/admin/profile-grants/revoke": {
        post: adminOperation(
          "Atomically CAS-revoke an immutable grant and persist termination intents; Idempotency-Key required, cleanup completes asynchronously",
          "200",
          AdminSchemas.ProfileGrantRevokeRequestSchema,
          AdminSchemas.ProfileGrantRevocationSchema,
          [
            parameter("Idempotency-Key", "header", {
              type: "string",
              minLength: 1,
              maxLength: 200,
            }),
          ],
        ),
      },
      "/v1/machines/{machineId}/dry-run": {
        get: adminOperation(
          "Evaluate current machine admission policy without side effects",
          "200",
          undefined,
          AdminSchemas.MachineDependencyViewSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/human-use-policy/dry-run": {
        post: adminOperation(
          "Preview proposed human-use policy and current dependencies without mutation",
          "200",
          AdminSchemas.MachinePolicyUpdateSchema,
          AdminSchemas.MachinePolicyDryRunSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/human-use-policy": {
        put: adminOperation(
          "CAS-update human-use thresholds and root pool reserves",
          "200",
          AdminSchemas.MachinePolicyUpdateSchema,
          AdminSchemas.MachinePolicyReceiptSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/maintenance-holds/{holdId}": {
        put: collaboratorHoldOperation(
          "Create or idempotently reassert an owner-bound collaborator maintenance Hold; it has no expiry and protects power while leaving normal Compute admission rules intact",
          "200",
          AdminSchemas.MaintenanceHoldInputSchema,
          AdminSchemas.MaintenanceHoldReceiptSchema,
          [pathId("machineId"), pathId("holdId")],
        ),
        get: collaboratorHoldOperation(
          "Read an owner-bound collaborator maintenance Hold, including its released state",
          "200",
          undefined,
          AdminSchemas.MaintenanceHoldReceiptSchema,
          [pathId("machineId"), pathId("holdId")],
        ),
      },
      "/v1/machines/{machineId}/maintenance-holds": {
        get: collaboratorHoldOperation(
          "List only the authenticated owner’s active collaborator maintenance Holds for this machine",
          "200",
          undefined,
          AdminSchemas.MaintenanceHoldReceiptSchema.array(),
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/maintenance-holds/{holdId}/release": {
        post: collaboratorHoldOperation(
          "Explicitly release an owner-bound collaborator maintenance Hold; repeated release returns the same receipt",
          "200",
          AdminSchemas.MaintenanceHoldReleaseSchema,
          AdminSchemas.MaintenanceHoldReceiptSchema,
          [pathId("machineId"), pathId("holdId")],
        ),
      },
      "/v1/nodes/{nodeId}/admission-mode": {
        put: adminOperation(
          "CAS-select observed Host admission only when current authenticated Host/policy, live Node, unexpired capability evidence and current Engine revision all pass a SQLite-fenced check; otherwise select the explicitly approved static trial; never attests capabilities",
          "200",
          AdminSchemas.NodeAdmissionModeSchema,
          AdminSchemas.NodeAdmissionModeReceiptSchema,
          [pathId("nodeId")],
        ),
      },
      "/v1/infrastructure/hyperv-ubuntu/{allocationId}": {
        put: adminOperation(
          "Reserve and provision a Hyper-V Ubuntu base",
          "202",
          HyperVUbuntuRequestSchema,
          HyperVUbuntuViewSchema,
          [pathId("allocationId")],
        ),
        get: adminOperation(
          "Read the base, root claims and Docker child pool",
          "200",
          undefined,
          HyperVUbuntuViewSchema,
          [pathId("allocationId")],
        ),
      },
      "/v1/infrastructure/hyperv-ubuntu/{allocationId}/release": {
        post: adminOperation(
          "Drain the Docker child pool and release the base",
          "202",
          undefined,
          HyperVUbuntuViewSchema,
          [pathId("allocationId")],
        ),
      },
      "/v1/infrastructure/hyperv-ubuntu/{allocationId}/docker-runtime": {
        put: adminOperation(
          "Bind the verified guest Engine and create a backed child pool",
          "200",
          HyperVUbuntuDockerRequestSchema,
          HyperVUbuntuViewSchema,
          [pathId("allocationId")],
        ),
      },
      "/v1/nodes": {
        get: adminOperation(
          "List registered nodes",
          "200",
          undefined,
          z.array(AdminSchemas.NodeViewSchema),
        ),
        post: adminOperation(
          "Register a Portainer node with admission disabled",
          "201",
          AdminSchemas.NodeInputSchema,
          AdminSchemas.NodeReceiptSchema,
        ),
      },
      "/v1/nodes/{nodeId}/runtime-config": {
        put: adminOperation(
          "Register Runtime Agent and fixed network/access configuration",
          "200",
          AdminSchemas.NodeRuntimeConfigSchema,
          AdminSchemas.NodeRuntimeConfigReceiptSchema,
          [pathId("nodeId"), ifMatch()],
        ),
      },
      "/v1/nodes/{nodeId}/tart-runtime-config": {
        put: adminOperation(
          "Register Tart Runtime Agent and management-deny configuration",
          "200",
          AdminSchemas.TartNodeRuntimeConfigSchema,
          AdminSchemas.NodeRuntimeConfigReceiptSchema,
          [pathId("nodeId"), ifMatch()],
        ),
      },
      "/v1/nodes/{nodeId}/capability-attestations": {
        post: adminOperation(
          "Import or refresh an independent Node capability report, bind it to the current Engine/connection/architecture, and enable a new Node only for constant-online manual admission; refreshing a Node already in observed-host mode preserves that mode, while formal promotion remains a separate fenced mode update",
          "200",
          AdminSchemas.NodeCapabilityAttestationSchema,
          AdminSchemas.NodeCapabilityAttestationReceiptSchema,
          [pathId("nodeId"), ifMatch()],
        ),
      },
      "/v1/network-profiles": {
        get: adminOperation(
          "List network profile revisions",
          "200",
          undefined,
          z.array(AdminSchemas.AdminProfileViewSchema),
        ),
        post: adminOperation(
          "Create a network profile and immutable revision",
          "201",
          AdminSchemas.NetworkProfileInputSchema,
          AdminSchemas.ProfileWriteReceiptSchema,
        ),
      },
      "/v1/storage-profiles": {
        get: adminOperation(
          "List storage profile revisions",
          "200",
          undefined,
          z.array(AdminSchemas.AdminProfileViewSchema),
        ),
        post: adminOperation(
          "Create a storage profile and immutable revision",
          "201",
          AdminSchemas.StorageProfileInputSchema,
          AdminSchemas.ProfileWriteReceiptSchema,
        ),
      },
      "/v1/network-profiles/{profileId}/revisions": {
        get: adminOperation(
          "List immutable network revision history including revoked grants",
          "200",
          undefined,
          AdminSchemas.ProfileRevisionViewSchema.array(),
          [pathId("profileId")],
        ),
        post: adminOperation(
          "Create and CAS-activate a network profile revision",
          "201",
          AdminSchemas.NetworkProfileRevisionSchema,
          AdminSchemas.ProfileWriteReceiptSchema,
          [pathId("profileId"), ifMatch()],
        ),
      },
      "/v1/storage-profiles/{profileId}/revisions": {
        get: adminOperation(
          "List immutable storage revision history including revoked grants",
          "200",
          undefined,
          AdminSchemas.ProfileRevisionViewSchema.array(),
          [pathId("profileId")],
        ),
        post: adminOperation(
          "Create and CAS-activate a storage profile revision",
          "201",
          AdminSchemas.StorageProfileRevisionSchema,
          AdminSchemas.ProfileWriteReceiptSchema,
          [pathId("profileId"), ifMatch()],
        ),
      },
      "/v1/image-versions/{versionId}/artifacts": {
        post: adminOperation(
          "Register an immutable draft artifact",
          "201",
          AdminSchemas.DraftArtifactSchema,
          AdminSchemas.ArtifactReceiptSchema,
          [pathId("versionId")],
        ),
      },
      "/v1/image-versions/{versionId}/validate": {
        post: adminOperation(
          "Schedule a fixed-contract internal validation run",
          "202",
          AdminSchemas.ImageValidationRequestSchema,
          AdminSchemas.ValidationScheduleReceiptSchema,
          [pathId("versionId")],
        ),
      },
      "/v1/image-versions/{versionId}/publish": {
        post: adminOperation(
          "Publish matching, cleaned validation evidence",
          "200",
          AdminSchemas.ImagePublishRequestSchema,
          AdminSchemas.ImagePublishReceiptSchema,
          [pathId("versionId")],
        ),
      },
      "/v1/images/{imageId}/aliases/{alias}": {
        put: adminOperation(
          "Move a published image alias",
          "200",
          AdminSchemas.ImageAliasRequestSchema,
          AdminSchemas.ImageAliasReceiptSchema,
          [
            pathId("imageId"),
            parameter(
              "alias",
              "path",
              z.toJSONSchema(AdminSchemas.ImageAliasNameSchema),
            ),
          ],
        ),
      },
      "/v1/image-validations/{validationId}/cancel": {
        post: adminOperation(
          "Cancel and reclaim an internal validation",
          "200",
          undefined,
          AdminSchemas.AdminValidationViewSchema,
          [pathId("validationId")],
        ),
      },
      "/v1/image-validations/{validationId}": {
        get: adminOperation(
          "Read an internal image validation run",
          "200",
          undefined,
          AdminSchemas.AdminValidationViewSchema,
          [pathId("validationId")],
        ),
      },
      "/v1/nodes/{nodeId}/image-cache/prewarm": {
        post: adminOperation(
          "Persist an exact-artifact cache pull intent",
          "202",
          AdminSchemas.CacheArtifactSchema,
          AdminSchemas.CachePlanReceiptSchema,
          [pathId("nodeId")],
        ),
      },
      "/v1/system/credentials": {
        get: adminOperation(
          "List credential metadata without hashes or token values",
          "200",
          undefined,
          CredentialListSchema,
          [
            {
              name: "consumerId",
              in: "query",
              required: false,
              schema: { type: "string", minLength: 1 },
            },
          ],
        ),
      },
      "/v1/system/diagnostics": {
        get: adminOperation(
          "Read credential-free operational summary",
          "200",
          undefined,
          DiagnosticsSchema,
          [],
        ),
      },
      "/v1/system/health": {
        get: adminOperation(
          "Read disk/admission/recovery state",
          "200",
          undefined,
          SystemHealthSchema,
          [],
        ),
      },
      "/v1/system/backups": {
        get: adminOperation(
          "List verified backups",
          "200",
          undefined,
          BackupListSchema,
          [],
        ),
        post: adminOperation(
          "Create consistent online backup",
          "200",
          BackupCreateSchema,
          BackupViewSchema,
          [],
        ),
      },
      "/v1/system/admission/pause": {
        post: adminOperation(
          "Pause new work; cleanup remains enabled",
          "200",
          AdmissionPauseSchema,
          SystemHealthSchema,
          [],
        ),
      },
      "/v1/system/admission/resume": {
        post: adminOperation(
          "Explicitly reopen after disk and recovery checks",
          "200",
          AdmissionPauseSchema,
          SystemHealthSchema,
          [],
        ),
      },
      "/v1/system/recovery/approve": {
        post: adminOperation(
          "Approve completed isolated recovery; remains paused",
          "200",
          RecoveryApprovalSchema,
          SystemHealthSchema,
          [],
        ),
      },
      "/v1/system/credentials/rotate": {
        post: adminOperation(
          "Rotate credential and revoke its sessions; one-time no-store secret",
          "200",
          CredentialRotationSchema,
          CredentialReceiptSchema,
          [],
        ),
      },
      "/v1/nodes/{nodeId}/image-cache/gc": {
        post: adminOperation(
          "Persist an unreferenced cache eviction intent",
          "202",
          AdminSchemas.CacheArtifactSchema,
          AdminSchemas.CachePlanReceiptSchema,
          [pathId("nodeId")],
        ),
      },
    },
    components: {
      schemas,
      securitySchemes: {
        hostCredential: {
          type: "http",
          scheme: "bearer",
          description: "Independent physical Host credential, hch_ prefix",
        },
        bearerAuth: { type: "http", scheme: "bearer" },
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: "hitchlet_session",
        },
      },
    },
  };
}
