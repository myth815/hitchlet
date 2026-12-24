import {
  EngineDeploymentReceiptSchema,
  EngineDeploymentViewSchema,
  MachineEnginesSchema,
  EngineInstallRequestSchema,
  EngineInstallAcceptedSchema,
  type MachineEngines,
  type EngineRetirementAction,
  EngineRetirementSchema,
  type EngineRetirement,
  EngineEnvironmentReceiptSchema,
  EngineEnvironmentReceiptsSchema,
  EngineEnvironmentRequestSchema,
  type EngineEnvironmentReceipt,
  type EngineDeploymentReceipt,
  type EngineDeploymentView,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { readRequest } from "./request.js";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Machine engine inventory, durable deployment/environment and retirement actions. */
export class InventoryEnginesCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Reads native engine instances, registered scopes and install options for a machine. */
  machineEngines(machineId: string): Promise<MachineEngines> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/engines`,
      "GET",
      undefined,
      (value) => parseResponse(MachineEnginesSchema, value),
    );
  }

  /** Starts the selected native installer and returns the durable operation ID. */
  installMachineEngine(machineId: string, optionId: string) {
    return this.http.request(
      `/v1/machines/${path(machineId)}/engines/install`,
      "POST",
      EngineInstallRequestSchema.parse({ optionId }),
      (value) => parseResponse(EngineInstallAcceptedSchema, value),
      { key: `engine-install:${machineId}:${optionId}`, retry: false },
    );
  }

  /** Reads the engine deployment attached to the selected machine. */
  engineDeployment(machineId: string): Promise<EngineDeploymentView> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/engine-deployment`,
      "GET",
      undefined,
      (value) => parseResponse(EngineDeploymentViewSchema, value),
    );
  }

  /** Starts or resumes the durable deployment on the selected machine. */
  deployEngine(machineId: string): Promise<EngineDeploymentReceipt> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/engine-deployment`,
      "POST",
      {},
      (value) => parseResponse(EngineDeploymentReceiptSchema, value),
      { key: `engine-deployment:${machineId}`, retry: false },
    );
  }

  /** Lists the original environment requests on the selected machine. */
  engineEnvironments(machineId: string): Promise<EngineEnvironmentReceipt[]> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/engine-environments`,
      "GET",
      undefined,
      (value) => parseResponse(EngineEnvironmentReceiptsSchema, value),
    );
  }

  /** Saves one environment request under its stable operation ID. */
  createEngineEnvironment(
    machineId: string,
    id: string,
    request: unknown,
  ): Promise<EngineEnvironmentReceipt> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/engine-environments/${path(id)}`,
      "PUT",
      readRequest(EngineEnvironmentRequestSchema, request),
      (value) => parseResponse(EngineEnvironmentReceiptSchema, value),
      { key: id, retry: false },
    );
  }

  /** Continues the saved environment request without recreating the Engine or Ticket. */
  retryEngineEnvironment(
    machineId: string,
    id: string,
  ): Promise<EngineEnvironmentReceipt> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/engine-environments/${path(id)}/retry`,
      "POST",
      {},
      (value) => parseResponse(EngineEnvironmentReceiptSchema, value),
      { key: id, retry: false },
    );
  }

  /** Reads independent retirement of this exact engine. */
  engineRetirement(nodeId: string): Promise<EngineRetirement | null> {
    return this.http.request(
      `/v1/nodes/${path(nodeId)}/engine-retirement`,
      "GET",
      undefined,
      (value) => parseResponse(EngineRetirementSchema.nullable(), value),
    );
  }

  /** Pauses new reservations and begins returning the selected engine. */
  retireEngine(
    nodeId: string,
    action?: EngineRetirementAction,
  ): Promise<EngineRetirement> {
    return this.http.request(
      `/v1/nodes/${path(nodeId)}/engine-retirement`,
      "POST",
      action ? { action } : {},
      (value) => parseResponse(EngineRetirementSchema, value),
      {
        key: `engine-retirement:${nodeId}:${action ?? "default"}`,
        retry: false,
      },
    );
  }
}
