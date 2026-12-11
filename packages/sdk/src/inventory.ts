import {
  EngineDeploymentReceiptSchema,
  EngineDeploymentViewSchema,
  MachineEnginesSchema,
  EngineInstallRequestSchema,
  EngineInstallAcceptedSchema,
  type MachineEngines,
  type EngineRetirementAction,
  EngineRetirementSchema,
  VmEngineSetupViewSchema,
  VmEngineSetupReceiptSchema,
  type VmEngineSetupView,
  type VmEngineSetupReceipt,
  type EngineRetirement,
  EngineEnvironmentReceiptSchema,
  EngineEnvironmentReceiptsSchema,
  EngineEnvironmentRequestSchema,
  type EngineEnvironmentReceipt,
  type EngineDeploymentReceipt,
  type EngineDeploymentView,
  PublicCloudAccountSchema,
  PublicCloudAccountsViewSchema,
  SavePublicCloudAccountSchema,
  type PublicCloudAccount,
  type PublicCloudAccountsView,
  type SavePublicCloudAccount,
  HostEnrollmentOriginSchema,
  HostEnrollmentSetupSchema,
  ControllerAddressInputSchema,
  ControllerAddressSettingsSchema,
  HostRetirementRequestSchema,
  HostRetirementSchema,
  HostRetirementsSchema,
  type HostRetirementMode,
  DeviceInventorySchema,
  DevicePowerRequestSchema,
  InstancePowerRequestSchema,
  DevicePowerReceiptSchema,
  DevicePowerViewSchema,
  type DevicePowerAction,
  type PowerSettingsUpdate,
  PowerSettingsUpdateSchema,
  PowerSettingsViewSchema,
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
  PlugScanSiteSchema,
  PlugScanSettingsViewSchema,
  type PlugScanSettings,
  type PlugInput,
  type PlugBinding,
  DeviceDockerAttachSchema,
  DeviceDockerBindingSchema,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import {
  AdminSchemas as S,
  type TartConnectionInput,
  type MachineInput,
  type MachineUsageMode,
  type NodeInput,
  type NodeRuntimeConfigInput,
  type TartNodeRuntimeConfigInput,
  type NodeCapabilityAttestationInput,
  type NetworkProfileInput,
  type NetworkProfileRevisionInput,
  type StorageProfileInput,
  type StorageProfileRevisionInput,
  type ImageDraftInput,
  type ImageVersionDraftInput,
  type DraftArtifactInput,
  ManagementDenyUpdateSchema,
  type ManagementDenyUpdate,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Validates a command's Controller address using the same origin contract as enrollment. */
export function parseHostEnrollmentOrigin(value: string): string | undefined {
  const result = HostEnrollmentOriginSchema.safeParse(value.trim());
  return result.success ? new URL(result.data).origin : undefined;
}

export function parsePlugScanSubnets(value: string): string[] | undefined {
  const result = PlugScanSettingsSchema.shape.subnets.safeParse(
    value
      .trim()
      .split(/[\s,，]+/)
      .filter(Boolean),
  );
  return result.success ? (result.data ?? undefined) : undefined;
}

/** Normalizes the machine alias with the same contract used by the rename request. */
export function parseMachineDisplayName(value: string): string | undefined {
  const result = S.MachineDisplayNameUpdateSchema.safeParse({ name: value });
  return result.success ? result.data.name : undefined;
}

/** Registration/configuration uses fixed references, one-shot writes and the shared contracts. Keep each key until its journal receipt is known. */
export class InventoryCommands {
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

  /** Reads cloud configuration and available provider adapters. */
  cloudAccounts(): Promise<PublicCloudAccountsView> {
    return this.http.request("/v1/cloud-accounts", "GET", undefined, (value) =>
      parseResponse(PublicCloudAccountsViewSchema, value),
    );
  }

  /** Saves a cloud account without placing its credentials in prepared request storage. */
  saveCloudAccount(
    id: string,
    body: SavePublicCloudAccount,
  ): Promise<PublicCloudAccount> {
    return this.http.request(
      "/v1/cloud-accounts/" + path(id),
      "PUT",
      SavePublicCloudAccountSchema.parse(body),
      (value) => parseResponse(PublicCloudAccountSchema, value),
      { key: `public-cloud:${id}:${body.version}`, retry: false },
    );
  }

  updateNetworkDeny(body: ManagementDenyUpdate, key: string) {
    return this.http.request(
      "/v1/admin/network-deny",
      "PUT",
      ManagementDenyUpdateSchema.parse(body),
      (v) => parseResponse(S.AdminInstallationViewSchema, v),
      { key, retry: false },
    );
  }
  installation() {
    return this.http.request("/v1/admin/installation", "GET", undefined, (v) =>
      parseResponse(S.AdminInstallationViewSchema, v),
    );
  }
  controllerAddress() {
    return this.http.request(
      "/v1/admin/controller-address",
      "GET",
      undefined,
      (value) => parseResponse(ControllerAddressSettingsSchema, value),
    );
  }
  saveControllerAddress(origin: string | null) {
    return this.http.request(
      "/v1/admin/controller-address",
      "PUT",
      ControllerAddressInputSchema.parse({ origin }),
      (value) => parseResponse(ControllerAddressSettingsSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  connections() {
    return this.http.request(
      "/v1/provider-connections",
      "GET",
      undefined,
      (v) => parseResponse(S.ProviderConnectionViewSchema.array(), v),
    );
  }
  /** Reads the native engine setup before connecting a VM Runtime. */
  vmEngineSetup(machineId: string): Promise<VmEngineSetupView> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/vm-engine-setup`,
      "GET",
      undefined,
      (value) => parseResponse(VmEngineSetupViewSchema, value),
    );
  }

  /** Continues the native setup on this system's enrolled device. */
  prepareVmEngine(machineId: string): Promise<VmEngineSetupReceipt> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/vm-engine-setup`,
      "POST",
      {},
      (value) => parseResponse(VmEngineSetupReceiptSchema, value),
      { key: `vm-engine-setup:${machineId}`, retry: false },
    );
  }

  vmDeviceTransports(machineId: string) {
    return this.http.request(
      `/v1/machines/${path(machineId)}/vm-device-transports`,
      "GET",
      undefined,
      (value) => parseResponse(S.VmDeviceTransportsSchema, value),
    );
  }
  switchVmDeviceTransport(
    connectionId: string,
    machineId: string,
    key = randomKey(),
  ) {
    return this.http.request(
      `/v1/provider-connections/${path(connectionId)}/device-transport`,
      "POST",
      S.VmDeviceTransportInputSchema.parse({ machineId }),
      (value) => parseResponse(S.VmDeviceTransportReceiptSchema, value),
      { key, retry: false },
    );
  }
  adoptVmDeviceTransport(
    connectionId: string,
    machineId: string,
    enrollmentId: string,
  ) {
    return this.http.request(
      `/v1/provider-connections/${path(connectionId)}/device-transport`,
      "POST",
      S.VmDeviceTransportInputSchema.parse({
        machineId,
        adoptEnrollmentId: enrollmentId,
      }),
      (value) => parseResponse(S.VmDeviceTransportReceiptSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  discoverTart(body: TartConnectionInput, key: string) {
    return this.http.request(
      "/v1/provider-connections",
      "POST",
      S.TartConnectionInputSchema.parse(body),
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
      { key, retry: false },
    );
  }
  discoverHyperV(
    body: import("@hitchlet/contracts/admin").HyperVConnectionInput,
    key: string,
  ) {
    return this.http.request(
      "/v1/provider-connections",
      "POST",
      S.HyperVConnectionInputSchema.parse(body),
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
      { key, retry: false },
    );
  }
  configureHyperVRuntime(
    id: string,
    body: import("@hitchlet/contracts/admin").HyperVNodeRuntimeConfigInput,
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
  discovery(id: string) {
    return this.http.request(
      `/v1/provider-discovery/${path(id)}`,
      "GET",
      undefined,
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
    );
  }
  retryDiscovery(id: string, key: string) {
    return this.http.request(
      `/v1/provider-discovery/${path(id)}/retry`,
      "POST",
      {},
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
      { key, retry: false },
    );
  }
  /** Reads the reusable platform scripts for direct host registration. */
  hostEnrollmentSetup() {
    return this.http.request(
      "/v1/host-enrollments/setup",
      "GET",
      undefined,
      (value) => parseResponse(HostEnrollmentSetupSchema, value),
    );
  }
  /** Lists SSH enrollment and retirement records visible to the administrator. */
  hostRetirements() {
    return this.http.request(
      "/v1/host-retirements",
      "GET",
      undefined,
      (value) => parseResponse(HostRetirementsSchema, value),
    );
  }
  /** Stops admitting new work and either drains or detaches the managed host. */
  retireHost(machineId: string, mode: HostRetirementMode) {
    return this.http.request(
      "/v1/machines/" + path(machineId) + "/retire",
      "POST",
      HostRetirementRequestSchema.parse({ mode }),
      (value) => parseResponse(HostRetirementSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  attachDeviceDocker(machineId: string, engineId: string) {
    return this.http.request(
      "/v1/machines/" + path(machineId) + "/device-docker",
      "POST",
      DeviceDockerAttachSchema.parse({ engineId }),
      (value) => parseResponse(DeviceDockerBindingSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  smartPlugs(machineId?: string) {
    return this.http.request(
      "/v1/private-cloud/smart-plugs" +
        (machineId ? "?machineId=" + path(machineId) : ""),
      "GET",
      undefined,
      (v) => parseResponse(PlugListSchema, v),
    );
  }
  plugScanSettings(siteId = "local") {
    const site = PlugScanSiteSchema.parse({ siteId });
    return this.http.request(
      "/v1/private-cloud/smart-plugs/scan-settings?siteId=" +
        encodeURIComponent(site.siteId),
      "GET",
      undefined,
      (v) => parseResponse(PlugScanSettingsViewSchema, v),
    );
  }
  updatePlugScanSettings(settings: PlugScanSettings) {
    return this.http.request(
      "/v1/private-cloud/smart-plugs/scan-settings",
      "PUT",
      PlugScanSettingsSchema.parse(settings),
      (v) => parseResponse(PlugScanSettingsViewSchema, v),
      { key: randomKey(), retry: false },
    );
  }
  discoverPlugs(input: { siteId?: string; address?: string } = {}) {
    return this.http.request(
      "/v1/private-cloud/smart-plugs/discover",
      "POST",
      PlugScanSchema.parse(input),
      (v) => parseResponse(PlugDiscoverySchema, v),
      { key: randomKey(), retry: false },
    );
  }
  private plugWrite(url: string, method: "POST" | "PUT", input: object) {
    return this.http.request(
      url,
      method,
      input,
      (v) => parseResponse(PlugListSchema, v),
      { key: randomKey(), retry: false },
    );
  }
  registerPlug(input: PlugInput) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs",
      "POST",
      PlugInputSchema.parse(input),
    );
  }
  editPlug(
    id: string,
    input: Omit<PlugInput, "siteId" | "deviceId" | "provider">,
  ) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id),
      "PUT",
      PlugEditSchema.parse(input),
    );
  }
  refreshPlug(id: string) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id) + "/refresh",
      "POST",
      {},
    );
  }
  removePlug(id: string, expectedBindingId: string | null) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id) + "/remove",
      "POST",
      PlugRemovalSchema.parse({ expectedBindingId }),
    );
  }
  abandonPlug(id: string, bindingId: string, operationId: string) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id) + "/abandon",
      "POST",
      PlugAbandonSchema.parse({ bindingId, operationId }),
    );
  }
  bindPlug(machineId: string, input: PlugBinding) {
    return this.plugWrite(
      "/v1/machines/" + path(machineId) + "/smart-plug",
      "PUT",
      PlugBindingSchema.parse(input),
    );
  }
  powerSettings(machineId: string) {
    return this.http.request(
      `/v1/machines/${path(machineId)}/power-settings`,
      "GET",
      undefined,
      (value) => parseResponse(PowerSettingsViewSchema, value),
    );
  }
  updatePowerSettings(machineId: string, settings: PowerSettingsUpdate) {
    // A caller can edit a read view. Neither observation is user configuration.
    const {
      wolOptions: _routes,
      reportedAcRecovery: _ac,
      ...update
    }: PowerSettingsUpdate & {
      wolOptions?: unknown;
      reportedAcRecovery?: unknown;
    } = settings;
    return this.http.request(
      `/v1/machines/${path(machineId)}/power-settings`,
      "PUT",
      PowerSettingsUpdateSchema.parse(update),
      (value) => parseResponse(PowerSettingsViewSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  powerSamples(machineId: string, minutes: number) {
    return this.http.request(
      `/v1/machines/${path(machineId)}/power-samples?minutes=${minutes}`,
      "GET",
      undefined,
      (value) => parseResponse(PowerSamplesSchema, value),
    );
  }
  devicePower(
    machineId: string,
    scope: "machines" | "environments" = "machines",
  ) {
    return this.http.request(
      `/v1/${scope}/${path(machineId)}/device-power`,
      "GET",
      undefined,
      (value) => parseResponse(DevicePowerViewSchema, value),
    );
  }

  requestDevicePower(
    machineId: string,
    action: DevicePowerAction,
    scope: "machines" | "environments" = "machines",
    expectedBindingId?: string | null,
  ) {
    return this.http.request(
      `/v1/${scope}/${path(machineId)}/device-power`,
      "POST",
      (scope === "machines"
        ? DevicePowerRequestSchema
        : InstancePowerRequestSchema
      ).parse({
        action,
        ...(scope === "machines" && expectedBindingId !== undefined
          ? { expectedBindingId }
          : {}),
      }),
      (value) => parseResponse(DevicePowerReceiptSchema, value),
      { key: randomKey(), retry: false },
    );
  }

  deviceInventory(id: string) {
    return this.http.request(
      "/v1/machines/" + path(id) + "/device-inventory",
      "GET",
      undefined,
      (value) => parseResponse(DeviceInventorySchema, value),
    );
  }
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
  storageProfiles() {
    return this.http.request("/v1/storage-profiles", "GET", undefined, (v) =>
      parseResponse(S.AdminProfileViewSchema.array(), v),
    );
  }
  createNetwork(body: NetworkProfileInput, key: string) {
    return this.http.request(
      "/v1/network-profiles",
      "POST",
      S.NetworkProfileInputSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, retry: false },
    );
  }
  reviseNetwork(
    id: string,
    body: NetworkProfileRevisionInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/network-profiles/${path(id)}/revisions`,
      "POST",
      S.NetworkProfileRevisionSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
  createStorage(body: StorageProfileInput, key: string) {
    return this.http.request(
      "/v1/storage-profiles",
      "POST",
      S.StorageProfileInputSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, retry: false },
    );
  }
  reviseStorage(
    id: string,
    body: StorageProfileRevisionInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/storage-profiles/${path(id)}/revisions`,
      "POST",
      S.StorageProfileRevisionSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
  createDraft(body: ImageDraftInput, key: string) {
    return this.http.request(
      "/v1/images",
      "POST",
      S.ImageDraftSchema.parse(body),
      (v) => parseResponse(S.DraftCreationReceiptSchema, v),
      { key, retry: false },
    );
  }
  createVersion(id: string, body: ImageVersionDraftInput, key: string) {
    return this.http.request(
      `/v1/images/${path(id)}/versions`,
      "POST",
      S.ImageVersionDraftSchema.parse(body),
      (v) => parseResponse(S.DraftCreationReceiptSchema, v),
      { key, retry: false },
    );
  }
  addArtifact(id: string, body: DraftArtifactInput, key: string) {
    return this.http.request(
      `/v1/image-versions/${path(id)}/artifacts`,
      "POST",
      S.DraftArtifactSchema.parse(body),
      (v) => parseResponse(S.ArtifactReceiptSchema, v),
      { key, retry: false },
    );
  }
  prewarm(nodeId: string, artifactId: string, key: string) {
    return this.http.request(
      `/v1/nodes/${path(nodeId)}/image-cache/prewarm`,
      "POST",
      S.CacheArtifactSchema.parse({ artifactId }),
      (v) => parseResponse(S.CachePlanReceiptSchema, v),
      { key, retry: false },
    );
  }
  evict(nodeId: string, artifactId: string, key: string) {
    return this.http.request(
      `/v1/nodes/${path(nodeId)}/image-cache/gc`,
      "POST",
      S.CacheArtifactSchema.parse({ artifactId }),
      (v) => parseResponse(S.CachePlanReceiptSchema, v),
      { key, retry: false },
    );
  }
}
