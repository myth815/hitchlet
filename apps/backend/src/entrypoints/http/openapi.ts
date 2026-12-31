import {
  EngineDeploymentReceiptSchema,
  EngineDeploymentViewSchema,
  EngineRetirementSchema,
  EngineRetirementRequestSchema,
  MachineEnginesSchema,
  EngineInstallRequestSchema,
  EngineInstallAcceptedSchema,
  VmEngineSetupViewSchema,
  VmEngineSetupReceiptSchema,
  EngineEnvironmentRequestSchema,
  EngineEnvironmentReceiptSchema,
  EngineEnvironmentReceiptsSchema,
} from "@hitchlet/contracts/admin";
import {
  LeaseMonitoringHistorySchema,
  LeaseMonitoringSchema,
  LeaseMonitoringSettingsSchema,
  SystemProfileSettingsSchema,
  SystemProfileStatusSchema,
} from "@hitchlet/contracts/lease-monitoring";
import {
  DeviceInventorySchema,
  PowerSamplesSchema,
  PlugInputSchema,
  PlugEditSchema,
  PlugBindingSchema,
  PlugAbandonSchema,
  PlugRemovalSchema,
  PlugListSchema,
  PlugDiscoverySchema,
  PlugScanSchema,
  PlugScanSettingsSchema,
  PlugScanSettingsViewSchema,
  PowerSettingsViewSchema,
  PowerSettingsUpdateSchema,
  DevicePowerRequestSchema,
  InstancePowerRequestSchema,
  DevicePowerReceiptSchema,
  InstancePowerReceiptSchema,
  DevicePowerViewSchema,
  DeviceDockerAttachSchema,
  DeviceDockerBindingSchema,
  HostEnrollmentSetupSchema,
  DeviceSshEnrollmentSchema,
  DeviceSshEnrollmentResultSchema,
  DeviceConnectionInputSchema,
  DeviceConnectionViewSchema,
  DeviceDialAddressSchema,
  ControllerAddressInputSchema,
  ControllerAddressSettingsSchema,
  HostRetirementRequestSchema,
  HostRetirementSchema,
  HostRetirementsSchema,
} from "@hitchlet/contracts/admin";
import {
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
  DockerInspectionSchema,
  LeaseRemoteChangeSchema,
  LeaseRemoteStatusSchema,
  ConsoleCredentialViewSchema,
  ConsoleCommandSchema,
  ConsoleResultSchema,
  AcquireDecisionSchema,
  TicketDelegationEntrySchema,
  TicketDelegationReceiptSchema,
  TicketDelegationRequestSchema,
  ToolPackMountRequestSchema,
  ToolPackMountReceiptSchema,
  ToolPackUnmountReceiptSchema,
  ToolPackUnmountRequestSchema,
  ExactToolPackUnmountReceiptSchema,
  LeaseMemoryExpansionRequestSchema,
  LeaseMemoryExpansionReceiptSchema,
} from "@hitchlet/contracts";
import { toPublicJsonSchema } from "@hitchlet/contracts";
import { z } from "zod";
import { AdminSchemas } from "@hitchlet/contracts/admin";
import { managementApiPaths } from "../management-http/management-openapi.js";
import { storageApiPaths } from "./storage-openapi.js";

// Standalone Zod schemas keep their own definitions, but OpenAPI resolves
// fragment references from the document root.
function anchorEmbeddedSchemaRefs<T>(document: T): T {
  const visit = (
    value: unknown,
    pointer: string,
    definitions: string,
  ): void => {
    if (!value || typeof value !== "object") return;
    const entries = value as Record<string, unknown>;
    const scope = "$defs" in entries ? pointer : definitions;
    for (const [key, item] of Object.entries(entries)) {
      if (
        key === "$ref" &&
        typeof item === "string" &&
        item.startsWith("#/$defs/")
      ) {
        entries[key] = `${scope}${item.slice(1)}`;
      } else {
        const segment = encodeURIComponent(
          key.replaceAll("~", "~0").replaceAll("/", "~1"),
        );
        visit(item, `${pointer}/${segment}`, scope);
      }
    }
  };
  visit(document, "#", "#");
  return document;
}

export function openApiDocument() {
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
  schemas.LeaseRemoteChange = z.toJSONSchema(LeaseRemoteChangeSchema);
  schemas.LeaseRemoteStatus = z.toJSONSchema(LeaseRemoteStatusSchema);
  schemas.DockerInspection = z.toJSONSchema(DockerInspectionSchema);
  schemas.ConsoleCredentialRequest = z.toJSONSchema(
    ConsoleCredentialRequestSchema,
  );
  schemas.ConsoleCredentialView = z.toJSONSchema(ConsoleCredentialViewSchema);
  schemas.ConsoleCommand = z.toJSONSchema(ConsoleCommandSchema);
  schemas.ConsoleResult = z.toJSONSchema(ConsoleResultSchema);
  schemas.AcquireDecision = z.toJSONSchema(AcquireDecisionSchema);
  schemas.TicketDelegationEntry = z.toJSONSchema(TicketDelegationEntrySchema);
  schemas.TicketDelegationList = {
    type: "array",
    items: { $ref: "#/components/schemas/TicketDelegationEntry" },
  };
  schemas.TicketDelegationReceipt = z.toJSONSchema(
    TicketDelegationReceiptSchema,
  );
  schemas.TicketDelegationRequest = z.toJSONSchema(
    TicketDelegationRequestSchema,
  );
  schemas.ToolPackMountRequest = z.toJSONSchema(ToolPackMountRequestSchema);
  schemas.LeaseMonitoring = z.toJSONSchema(LeaseMonitoringSchema);
  schemas.LeaseMonitoringSettings = z.toJSONSchema(
    LeaseMonitoringSettingsSchema,
  );
  schemas.LeaseMonitoringHistory = z.toJSONSchema(LeaseMonitoringHistorySchema);
  schemas.SystemProfileSettings = z.toJSONSchema(SystemProfileSettingsSchema);
  schemas.SystemProfileStatus = z.toJSONSchema(SystemProfileStatusSchema, {
    io: "input",
  });
  schemas.ToolPackMountReceipt = z.toJSONSchema(ToolPackMountReceiptSchema);
  schemas.ToolPackUnmountRequest = z.toJSONSchema(ToolPackUnmountRequestSchema);
  schemas.ToolPackUnmountReceipt = z.toJSONSchema(ToolPackUnmountReceiptSchema);
  schemas.ExactToolPackUnmountReceipt = z.toJSONSchema(
    ExactToolPackUnmountReceiptSchema,
  );
  schemas.LeaseMemoryExpansionRequest = z.toJSONSchema(
    LeaseMemoryExpansionRequestSchema,
  );
  schemas.LeaseMemoryExpansionReceipt = z.toJSONSchema(
    LeaseMemoryExpansionReceiptSchema,
  );
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: unknown) => ({ "application/json": { schema } });
  const text = (schema: unknown) => ({ "text/plain": { schema } });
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
    responseSchemaMode: "input" | "output" = "output",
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
      [successCode]: response(
        summary,
        z.toJSONSchema(responseSchema, { io: responseSchemaMode }),
      ),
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
  return anchorEmbeddedSchemaRefs({
    openapi: "3.1.0",
    info: { title: "Hitchlet API", version: "1.0.0" },
    paths: {
      ...managementApiPaths(),
      ...storageApiPaths(),
      "/v1/admin/artifact-sources": {
        get: {
          summary:
            "Read tagged artifacts directly from the configured OCI registry",
          parameters: [
            parameter("display", "query", { type: "string", enum: ["1"] }),
          ],
          responses: {
            "200": response("Artifact source catalogue"),
            "502": response("Registry catalogue unavailable"),
            ...errors,
          },
        },
      },
      "/v1/admin/artifact-sources/{sourceId}": {
        get: {
          summary: "Read the saved OCI registry connection settings",
          parameters: [parameter("sourceId", "path", { type: "string" })],
          responses: {
            "200": response("OCI registry settings or null"),
            ...errors,
          },
        },
        put: {
          summary:
            "Save versioned OCI source configuration and a write-only credential",
          parameters: [parameter("sourceId", "path", { type: "string" })],
          responses: { "200": response("Saved OCI source"), ...errors },
        },
      },
      "/v1/admin/artifact-sources/{sourceId}/check": {
        get: {
          summary: "Verify authenticated access to the registry catalogue",
          parameters: [parameter("sourceId", "path", { type: "string" })],
          responses: {
            "200": response("Source and cache connectivity"),
            ...errors,
          },
        },
      },
      "/v1/admin/artifact-sources/{sourceId}/templates/download": {
        get: {
          summary:
            "Download the verified VM template payload by manifest digest",
          parameters: [
            parameter("sourceId", "path", { type: "string" }),
            parameter("repository", "query", { type: "string" }),
            parameter("digest", "query", { type: "string" }),
          ],
          responses: {
            "200": {
              description: "VM template payload",
              content: {
                "application/octet-stream": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            ...errors,
          },
        },
      },
      "/v1/admin/artifact-sources/{sourceId}/publications": {
        post: {
          summary:
            "Publish an uploaded disk as an OCI artifact and verify the digest",
          parameters: [
            parameter("sourceId", "path", { type: "string" }),
            ifMatch(),
            parameter("X-Hitchlet-Artifact", "header", { type: "string" }),
          ],
          requestBody: {
            required: true,
            content: {
              "application/octet-stream": {
                schema: { type: "string", format: "binary" },
              },
            },
          },
          responses: {
            "201": response("Verified artifact publication"),
            ...errors,
          },
        },
      },
      "/v1/cloud-accounts": {
        get: {
          summary:
            "List public cloud account configuration and installed adapters",
          responses: {
            "200": response("Cloud accounts without credentials"),
            ...errors,
          },
        },
      },
      "/v1/cloud-accounts/{accountId}": {
        put: {
          summary:
            "Save versioned public cloud configuration and write-only credentials",
          parameters: [
            parameter("accountId", "path", { type: "string", format: "uuid" }),
          ],
          responses: {
            "200": response("Saved cloud account without credentials"),
            ...errors,
          },
        },
      },
      "/v1/host-enrollments/ssh": {
        post: adminOperation(
          "Verify the SSH host and deploy a device for Controller-initiated WSS",
          "200",
          DeviceSshEnrollmentSchema,
          DeviceSshEnrollmentResultSchema,
        ),
      },
      "/v1/host-enrollments/device-connections": {
        get: adminOperation(
          "Read configured Controller dial addresses",
          "200",
          undefined,
          DeviceDialAddressSchema.array(),
        ),
      },
      "/v1/host-enrollments/device-connections/{id}": {
        put: adminOperation(
          "Update an enrolled device address or stop dialing",
          "200",
          DeviceConnectionInputSchema,
          DeviceConnectionViewSchema,
          [pathId("id")],
        ),
      },
      "/v1/host-enrollments/setup": {
        get: adminOperation(
          "Read the Controller origin for device service registration",
          "200",
          undefined,
          HostEnrollmentSetupSchema,
        ),
      },
      "/join/{script}": {
        get: {
          summary: "Download a host cleanup script",
          security: [],
          parameters: [
            parameter("script", "path", {
              type: "string",
              enum: ["CleanMachine.sh", "CleanMachine.cmd"],
            }),
            parameter("machineId", "query", { type: "string", format: "uuid" }),
          ],
          responses: {
            "200": {
              description: "Cleanup script",
              content: text({ type: "string" }),
            },
            "404": errors["404"],
          },
        },
      },
      "/v1/host-retirements": {
        get: adminOperation(
          "List registered, draining and retired hosts",
          "200",
          undefined,
          HostRetirementsSchema,
        ),
      },
      "/v1/machines/{id}/retire": {
        post: adminOperation(
          "Stop admission and drain or force-retire a managed machine",
          "200",
          HostRetirementRequestSchema,
          HostRetirementSchema,
          [pathId("id")],
        ),
      },
      "/v1/host-enrollments/retired-grants": {
        post: {
          summary:
            "Read retired public SSH grants for an installed device identity",
          security: [],
          requestBody: {
            required: true,
            content: text({ type: "string", format: "uuid" }),
          },
          responses: {
            "200": {
              description: "Retired public grants",
              content: text({ type: "string" }),
            },
          },
        },
      },
      "/v1/machines/{id}/device-docker": {
        post: adminOperation(
          "Attach the observed Docker Engine through its enrolled device",
          "200",
          DeviceDockerAttachSchema,
          DeviceDockerBindingSchema,
          [pathId("id")],
        ),
      },
      "/v1/private-cloud/smart-plugs": {
        get: adminOperation(
          "List private smart plugs and binding choices",
          "200",
          undefined,
          PlugListSchema,
          [
            parameter(
              "machineId",
              "query",
              { type: "string", format: "uuid" },
              false,
            ),
          ],
        ),
        post: adminOperation(
          "Register by Xiaomi device ID",
          "200",
          PlugInputSchema,
          PlugListSchema,
        ),
      },
      "/v1/private-cloud/smart-plugs/scan-settings": {
        get: adminOperation(
          "Read detected and selected discovery subnets",
          "200",
          undefined,
          PlugScanSettingsViewSchema,
          [parameter("siteId", "query", { type: "string" }, false)],
        ),
        put: adminOperation(
          "Select discovery subnets or restore automatic interface detection",
          "200",
          PlugScanSettingsSchema,
          PlugScanSettingsViewSchema,
        ),
      },
      "/v1/private-cloud/smart-plugs/discover": {
        post: adminOperation(
          "Discover miIO devices",
          "200",
          PlugScanSchema,
          PlugDiscoverySchema,
        ),
      },
      "/v1/private-cloud/smart-plugs/{id}": {
        put: adminOperation(
          "Edit a smart plug",
          "200",
          PlugEditSchema,
          PlugListSchema,
          [pathId("id")],
        ),
      },
      "/v1/private-cloud/smart-plugs/{id}/refresh": {
        post: adminOperation(
          "Read a smart plug",
          "200",
          z.object({}),
          PlugListSchema,
          [pathId("id")],
        ),
      },
      "/v1/private-cloud/smart-plugs/{id}/remove": {
        post: adminOperation(
          "Remove a smart plug",
          "200",
          PlugRemovalSchema,
          PlugListSchema,
          [pathId("id")],
        ),
      },
      "/v1/private-cloud/smart-plugs/{id}/abandon": {
        post: adminOperation(
          "End an unresolved plug operation and detach",
          "200",
          PlugAbandonSchema,
          PlugListSchema,
          [pathId("id")],
        ),
      },
      "/v1/machines/{id}/smart-plug": {
        put: adminOperation(
          "Select a dedicated smart plug",
          "200",
          PlugBindingSchema,
          PlugListSchema,
          [pathId("id")],
        ),
      },
      "/v1/machines/{id}/power-settings": {
        get: adminOperation(
          "Read scheduling and power settings",
          "200",
          undefined,
          PowerSettingsViewSchema,
          [pathId("id")],
        ),
        put: adminOperation(
          "Set scheduling, energy and accessory preferences",
          "200",
          PowerSettingsUpdateSchema,
          PowerSettingsViewSchema,
          [pathId("id")],
        ),
      },
      "/v1/machines/{id}/power-samples": {
        get: adminOperation(
          "Read measured system power in watts",
          "200",
          undefined,
          PowerSamplesSchema,
          [
            pathId("id"),
            parameter("minutes", "query", {
              type: "integer",
              minimum: 1,
              maximum: 10080,
            }),
          ],
        ),
      },
      "/v1/environments/{id}/device-power": {
        get: adminOperation(
          "Read bound instance power commands",
          "200",
          undefined,
          DevicePowerViewSchema,
          [pathId("id")],
        ),
        post: adminOperation(
          "Request normal or forced shutdown, restart, or wake",
          "200",
          InstancePowerRequestSchema,
          InstancePowerReceiptSchema,
          [pathId("id")],
        ),
      },
      "/v1/machines/{id}/device-power": {
        get: adminOperation(
          "Read available OS power commands",
          "200",
          undefined,
          DevicePowerViewSchema,
          [pathId("id")],
        ),
        post: adminOperation(
          "Request shutdown, restart, wake, or restore outlet power",
          "200",
          DevicePowerRequestSchema,
          DevicePowerReceiptSchema,
          [pathId("id")],
        ),
      },
      "/v1/machines/{id}/device-inventory": {
        get: adminOperation(
          "Read the last inventory and synchronization time for a connected device",
          "200",
          undefined,
          DeviceInventorySchema,
          [pathId("id")],
        ),
      },
      "/v1/admin/controller-address": {
        get: adminOperation(
          "Read the Controller address for device enrollment",
          "200",
          undefined,
          ControllerAddressSettingsSchema,
        ),
        put: adminOperation(
          "Save the Controller address for device enrollment",
          "200",
          ControllerAddressInputSchema,
          ControllerAddressSettingsSchema,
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
      "/v1/auth/login": {
        get: {
          summary: "Start Logto browser sign-in",
          security: [],
          responses: { "303": response("Redirect to sign-in") },
        },
      },
      "/v1/auth/callback": {
        get: {
          summary: "Complete Logto browser sign-in",
          security: [],
          responses: { "303": response("Redirect to the application") },
        },
      },
      "/v1/auth/session": {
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
      "/v1/environments/{environmentId}/docker": {
        get: operation(
          "Inspect the Docker containers of an accessible environment",
          "200",
          "DockerInspection",
          {
            parameters: [pathId("environmentId")],
            description:
              "Uses environment read permissions. Returns null when runtime facts are unavailable.",
          },
        ),
      },
      "/v1/tickets": {
        get: operation("List own tickets", "200", "ConsumerTicketSummaryPage", {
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
        }),
        post: operation("Acquire a ticket", "202", "ConsumerAcquireReceipt", {
          parameters: [
            parameter("Idempotency-Key", "header", { type: "string" }),
          ],
          requestBody: body("AcquireRequest"),
        }),
      },
      "/v1/ticket-acquisitions/receipt": {
        get: operation(
          "Read the original acquisition decision",
          "200",
          "AcquireDecision",
          {
            description:
              "Read-only lookup by the original consumer Idempotency-Key and canonical requestHash (which includes the consumer automatic lease mode). Requires tickets:read. Unknown is returned only when no receipt exists for the authenticated consumer; storage failures return an error.",
            parameters: [
              parameter("Idempotency-Key", "header", { type: "string" }),
              parameter("requestHash", "query", {
                type: "string",
                pattern: "^[a-f0-9]{64}$",
              }),
            ],
          },
        ),
      },
      "/v1/ticket-acquisitions/withdraw": {
        post: operation(
          "Seal an undecided acquisition and read its original decision",
          "200",
          "AcquireDecision",
          {
            description:
              "Requires tickets:write. Recomputes the canonical fingerprint of the original request and returns accepted, rejected or closed; an undecided key is atomically sealed as closed with reason withdrawn. Never creates a Ticket in this call and never invokes the scheduler.",
            parameters: [
              parameter("Idempotency-Key", "header", { type: "string" }),
            ],
            requestBody: body("AcquireRequest"),
          },
        ),
      },
      "/v1/tickets/{ticketId}/remote-services": {
        get: operation(
          "Read Docker remote controls for the consumer's live lease",
          "200",
          "LeaseRemoteStatus",
          {
            parameters: [pathId("ticketId")],
          },
        ),
        put: operation(
          "Open or close a Docker remote service on the consumer's live lease",
          "200",
          "LeaseRemoteStatus",
          {
            parameters: [pathId("ticketId")],
            requestBody: body("LeaseRemoteChange"),
          },
        ),
      },
      "/v1/tickets/{ticketId}": {
        get: operation("Get own ticket", "200", "ConsumerTicketView", {
          parameters: [
            parameter("ticketId", "path", { type: "string", format: "uuid" }),
            parameter("If-None-Match", "header", { type: "string" }, false),
          ],
          responses: {
            "200": response("Ticket snapshot", ref("ConsumerTicketView")),
            "304": response("Ticket has not changed"),
            ...errors,
          },
        }),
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
      "/v1/tickets/{ticketId}/delegations": {
        get: operation(
          "List direct Ticket grants",
          "200",
          "TicketDelegationList",
          {
            parameters: [pathId("ticketId")],
          },
        ),
        post: operation(
          "Grant a child Ticket",
          "202",
          "TicketDelegationReceipt",
          {
            description:
              "Requires tickets:write. A disabled issuer may recover a committed grant with the original key and request.",
            parameters: [
              pathId("ticketId"),
              parameter(
                "Idempotency-Key",
                "header",
                z.toJSONSchema(
                  TicketDelegationReceiptSchema.shape.idempotencyKey,
                ),
              ),
            ],
            requestBody: body("TicketDelegationRequest"),
            responses: {
              "200": response(
                "Original child Ticket",
                ref("TicketDelegationReceipt"),
              ),
              "202": response(
                "Child Ticket queued",
                ref("TicketDelegationReceipt"),
              ),
              ...errors,
            },
          },
        ),
      },
      "/v1/tickets/{ticketId}/delegations/{childTicketId}": {
        delete: operation(
          "Recall a directly granted Ticket",
          "202",
          "TicketDelegationEntry",
          {
            parameters: [pathId("ticketId"), pathId("childTicketId")],
            responses: {
              "200": response(
                "Child Ticket released",
                ref("TicketDelegationEntry"),
              ),
              "202": response(
                "Child Ticket return requested",
                ref("TicketDelegationEntry"),
              ),
              ...errors,
            },
          },
        ),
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
      "/v1/tickets/{ticketId}/tool-packs/{toolId}": {
        post: operation(
          "Mount a registered read-only tool pack in the original lease",
          "200",
          "ToolPackMountReceipt",
          {
            parameters: [
              pathId("ticketId"),
              parameter("toolId", "path", {
                type: "string",
                pattern: "^[a-z][a-z0-9-]{0,62}$",
              }),
              parameter("Idempotency-Key", "header", { type: "string" }),
            ],
            requestBody: body("ToolPackMountRequest"),
          },
        ),
        delete: operation(
          "Unmount a registered tool pack from its original lease",
          "200",
          "ToolPackUnmountReceipt",
          {
            parameters: [
              pathId("ticketId"),
              parameter("toolId", "path", {
                type: "string",
                pattern: "^[a-z][a-z0-9-]{0,62}$",
              }),
              parameter(
                "leaseId",
                "query",
                { type: "string", format: "uuid" },
                false,
              ),
              parameter(
                "generation",
                "query",
                { type: "integer", minimum: 1 },
                false,
              ),
              parameter(
                "operationId",
                "query",
                { type: "string", format: "uuid" },
                false,
              ),
              parameter("Idempotency-Key", "header", { type: "string" }, false),
            ],
            description:
              "Use leaseId, generation and the mount operationId in the query, or send the keyed unmount request body with Idempotency-Key.",
            requestBody: { ...body("ToolPackUnmountRequest"), required: false },
            responses: {
              "200": response("Verified unmount", {
                oneOf: [
                  ref("ExactToolPackUnmountReceipt"),
                  ref("ToolPackUnmountReceipt"),
                ],
              }),
              ...errors,
            },
          },
        ),
      },
      "/v1/tickets/{ticketId}/memory": {
        put: operation(
          "Expand memory within the original Docker lease",
          "200",
          "LeaseMemoryExpansionReceipt",
          {
            parameters: [pathId("ticketId")],
            requestBody: body("LeaseMemoryExpansionRequest"),
          },
        ),
      },
      "/v1/admin/system-profiles/{scope}/{id}": {
        get: operation(
          "Read a Linux system or Docker daemon Profile",
          "200",
          "SystemProfileStatus",
          {
            parameters: [
              parameter("scope", "path", {
                type: "string",
                enum: ["host", "engine"],
              }),
              pathId("id"),
            ],
          },
        ),
        put: operation(
          "Configure a Linux system or Docker daemon Profile",
          "200",
          "SystemProfileStatus",
          {
            parameters: [
              parameter("scope", "path", {
                type: "string",
                enum: ["host", "engine"],
              }),
              pathId("id"),
              parameter("Idempotency-Key", "header", { type: "string" }),
            ],
            requestBody: body("SystemProfileSettings"),
          },
        ),
      },
      "/v1/admin/system-profiles/{scope}/{id}/samples": {
        get: operation(
          "Read history for one Linux system or Docker daemon",
          "200",
          "LeaseMonitoringHistory",
          {
            parameters: [
              parameter("scope", "path", {
                type: "string",
                enum: ["host", "engine"],
              }),
              pathId("id"),
              parameter("since", "query", { type: "integer", minimum: 0 }),
              parameter("until", "query", { type: "integer", minimum: 0 }),
            ],
          },
        ),
      },
      "/v1/tickets/{ticketId}/monitoring": {
        get: operation(
          "Read Lease performance settings and current collection state",
          "200",
          "LeaseMonitoring",
          {
            parameters: [pathId("ticketId")],
          },
        ),
        put: operation(
          "Set the owner's Lease monitoring preference",
          "200",
          "LeaseMonitoring",
          {
            parameters: [pathId("ticketId")],
            requestBody: body("LeaseMonitoringSettings"),
          },
        ),
      },
      "/v1/tickets/{ticketId}/monitoring/samples": {
        get: operation(
          "Read the Lease performance history and OOM evidence",
          "200",
          "LeaseMonitoringHistory",
          {
            parameters: [
              pathId("ticketId"),
              parameter(
                "since",
                "query",
                { type: "integer", minimum: 0 },
                false,
              ),
              parameter(
                "until",
                "query",
                { type: "integer", minimum: 0 },
                false,
              ),
            ],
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
          "List verified Docker Engine and native VM runtime connections",
          "200",
          undefined,
          z.array(AdminSchemas.ProviderConnectionViewSchema),
          [],
          // Hyper-V receipt GUID normalization preserves the same UUID wire shape.
          "input",
        ),
        post: adminOperation(
          "Discover an authenticated Hyper-V or Tart runtime",
          "202",
          AdminSchemas.ProviderConnectionInputSchema,
          AdminSchemas.ProviderOperationReceiptSchema,
        ),
      },
      "/v1/machines/{machineId}/vm-device-transports": {
        get: adminOperation(
          "List VM device transports and available recovery bindings for a machine",
          "200",
          undefined,
          AdminSchemas.VmDeviceTransportsSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/provider-connections/{connectionId}/device-transport": {
        post: adminOperation(
          "Switch a native VM runtime transport or bind a replacement device for cleanup",
          "200",
          AdminSchemas.VmDeviceTransportInputSchema,
          AdminSchemas.VmDeviceTransportReceiptSchema,
          [pathId("connectionId")],
        ),
      },
      "/v1/provider-discovery/{operationId}/retry": {
        post: adminOperation(
          "Retry an authenticated VM runtime discovery",
          "200",
          undefined,
          AdminSchemas.ProviderOperationReceiptSchema,
          [pathId("operationId")],
        ),
      },
      "/v1/provider-discovery/{operationId}": {
        get: adminOperation(
          "Read a runtime discovery receipt",
          "200",
          undefined,
          AdminSchemas.ProviderOperationReceiptSchema,
          [pathId("operationId")],
        ),
      },
      "/v1/machines": {
        get: adminOperation(
          "List machines, resource pools and engine eligibility",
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
      "/v1/machines/{machineId}/display-name": {
        put: adminOperation(
          "Set a machine's display name",
          "200",
          AdminSchemas.MachineDisplayNameUpdateSchema,
          AdminSchemas.MachineDisplayNameReceiptSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/usage-mode": {
        put: adminOperation(
          "Set a local machine's usage mode",
          "200",
          AdminSchemas.MachineUsageModeUpdateSchema,
          AdminSchemas.MachineUsageModeReceiptSchema,
          [pathId("machineId")],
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
      "/v1/machines/{machineId}/budget": {
        put: adminOperation(
          "Set the machine rental budget and system reserve",
          "200",
          AdminSchemas.MachineBudgetUpdateSchema,
          AdminSchemas.MachineBudgetReceiptSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/device-binding": {
        put: adminOperation(
          "Bind a newly enrolled device to an existing machine",
          "204",
          AdminSchemas.MachineDeviceBindingSchema,
          z.null(),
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
      "/v1/machines/{machineId}/engines": {
        get: adminOperation(
          "List discovered engine instances, verified runtime scopes and installation options",
          "200",
          undefined,
          MachineEnginesSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/engines/install": {
        post: adminOperation(
          "Start the selected installation option and return its durable operation",
          "202",
          EngineInstallRequestSchema,
          EngineInstallAcceptedSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/vm-engine-setup": {
        get: adminOperation(
          "Read the native virtualization engine setup",
          "200",
          undefined,
          VmEngineSetupViewSchema,
          [pathId("machineId")],
        ),
        post: adminOperation(
          "Prepare the native virtualization engine on the enrolled host",
          "202",
          undefined,
          VmEngineSetupReceiptSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/nodes/{nodeId}/engine-retirement": {
        get: adminOperation(
          "Read the independent Engine retirement",
          "200",
          undefined,
          EngineRetirementSchema.nullable(),
          [pathId("nodeId")],
        ),
        post: adminOperation(
          "Drain this Engine before detaching it or uninstalling its verified native installation",
          "202",
          EngineRetirementRequestSchema,
          EngineRetirementSchema,
          [pathId("nodeId")],
        ),
      },
      "/v1/machines/{machineId}/engine-deployment": {
        get: adminOperation(
          "Read the selected host's engine deployment",
          "200",
          undefined,
          EngineDeploymentViewSchema,
          [pathId("machineId")],
        ),
        post: adminOperation(
          "Deploy or adopt the selected host's Docker Engine and resume the same operation",
          "202",
          undefined,
          EngineDeploymentReceiptSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/engine-environments": {
        get: adminOperation(
          "List the administrator's saved environment requests for this host",
          "200",
          undefined,
          EngineEnvironmentReceiptsSchema,
          [pathId("machineId")],
        ),
      },
      "/v1/machines/{machineId}/engine-environments/{operationId}": {
        put: adminOperation(
          "Deploy or adopt this host's Engine and submit the saved environment request",
          "202",
          EngineEnvironmentRequestSchema,
          EngineEnvironmentReceiptSchema,
          [pathId("machineId"), pathId("operationId")],
        ),
      },
      "/v1/machines/{machineId}/engine-environments/{operationId}/retry": {
        post: adminOperation(
          "Retry the original environment request",
          "202",
          undefined,
          EngineEnvironmentReceiptSchema,
          [pathId("machineId"), pathId("operationId")],
        ),
      },
      "/v1/infrastructure/hyperv-ubuntu/{allocationId}": {
        put: adminOperation(
          "Request and provision Hyper-V Ubuntu under Hitchlet’s own Ticket and Lease",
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
          "Attach the verified guest Engine over native SSH",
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
          "Register a Docker node with admission disabled",
          "201",
          AdminSchemas.NodeInputSchema,
          AdminSchemas.NodeReceiptSchema,
        ),
      },
      "/v1/nodes/{nodeId}/engine-storage": {
        put: adminOperation(
          "Select the verified native Engine storage for newly accepted tickets",
          "200",
          AdminSchemas.EngineStorageUpdateSchema,
          AdminSchemas.EngineStorageRevisionSchema,
          [pathId("nodeId")],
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
        bearerAuth: { type: "http", scheme: "bearer" },
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: "hitchlet_session",
        },
      },
    },
  });
}
