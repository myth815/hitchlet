import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import {
  AdminSchemas as S,
  type MachineInput,
  type MachineUsageMode,
  type NodeInput,
  type EngineStorageUpdate,
  type NodeRuntimeConfigInput,
  type TartNodeRuntimeConfigInput,
  type HyperVNodeRuntimeConfigInput,
  type NodeCapabilityAttestationInput,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Normalizes the machine alias with the same contract used by the rename request. */
export function parseMachineDisplayName(value: string): string | undefined {
  const result = S.MachineDisplayNameUpdateSchema.safeParse({ name: value });
  return result.success ? result.data.name : undefined;
}

/** Machine/node registration and fixed-reference runtime configuration. */
export class InventoryMachinesCommands {
  constructor(private readonly http: HttpTransport) {}
  createMachine(body: MachineInput, key: string) {
    return this.http.request(
      "/v1/machines",
      "POST",
      S.MachineInputSchema.parse(body),
      (v) => parseResponse(S.MachineReceiptSchema, v),
      { key, retry: false },
    );
  }
  /** Changes the display label of the machine identified by its UUID. */
  renameMachine(id: string, name: string) {
    return this.http.request(
      `/v1/machines/${path(id)}/display-name`,
      "PUT",
      S.MachineDisplayNameUpdateSchema.parse({ name }),
      (value) => parseResponse(S.MachineDisplayNameReceiptSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  setMachineUsageMode(id: string, usageMode: MachineUsageMode) {
    return this.http.request(
      `/v1/machines/${path(id)}/usage-mode`,
      "PUT",
      S.MachineUsageModeUpdateSchema.parse({ usageMode }),
      (value) => parseResponse(S.MachineUsageModeReceiptSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  createNode(body: NodeInput, key: string) {
    return this.http.request(
      "/v1/nodes",
      "POST",
      S.NodeInputSchema.parse(body),
      (v) => parseResponse(S.NodeReceiptSchema, v),
      { key, retry: false },
    );
  }
  configureEngineStorage(id: string, body: EngineStorageUpdate, key: string) {
    return this.http.request(
      `/v1/nodes/${path(id)}/engine-storage`,
      "PUT",
      S.EngineStorageUpdateSchema.parse(body),
      (v) => parseResponse(S.EngineStorageRevisionSchema, v),
      { key },
    );
  }

  configureRuntime(
    id: string,
    body: NodeRuntimeConfigInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/nodes/${path(id)}/runtime-config`,
      "PUT",
      S.NodeRuntimeConfigSchema.parse(body),
      (v) => parseResponse(S.NodeRuntimeConfigReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
  configureTartRuntime(
    id: string,
    body: TartNodeRuntimeConfigInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/nodes/${path(id)}/tart-runtime-config`,
      "PUT",
      S.TartNodeRuntimeConfigSchema.parse(body),
      (v) => parseResponse(S.NodeRuntimeConfigReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
  configureHyperVRuntime(
    id: string,
    body: HyperVNodeRuntimeConfigInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/nodes/${path(id)}/hyperv-runtime-config`,
      "PUT",
      S.HyperVNodeRuntimeConfigSchema.parse(body),
      (v) => parseResponse(S.NodeRuntimeConfigReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
  /** Imports externally obtained evidence; this method does not run or certify the hardware tests. */
  attestCapabilities(
    id: string,
    body: NodeCapabilityAttestationInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/nodes/${path(id)}/capability-attestations`,
      "POST",
      S.NodeCapabilityAttestationSchema.parse(body),
      (v) => parseResponse(S.NodeCapabilityAttestationReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
}
