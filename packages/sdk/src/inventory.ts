import {
  type MachineEngines,
  type EngineRetirementAction,
  type VmEngineSetupView,
  type VmEngineSetupReceipt,
  type EngineRetirement,
  type EngineEnvironmentReceipt,
  type EngineDeploymentReceipt,
  type EngineDeploymentView,
  type PublicCloudAccount,
  type PublicCloudAccountsView,
  type SavePublicCloudAccount,
  type HostRetirementMode,
  type DeviceConnectionDeclaration,
  type DeviceSshEnrollment,
  type DevicePowerAction,
  type PowerSettingsUpdate,
  type PlugScanSettings,
  type PlugInput,
  type PlugBinding,
} from "@hitchlet/contracts/admin";
import {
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
  type ManagementDenyUpdate,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";
import { InventoryConnectionsCommands } from "./inventory-connections.js";
import { InventoryDevicesCommands } from "./inventory-devices.js";
import { InventoryEnginesCommands } from "./inventory-engines.js";
import { InventoryExpansionCommands } from "./inventory-expansion.js";
import { InventoryHostCommands } from "./inventory-host.js";
import { InventoryImagesCommands } from "./inventory-images.js";
import { InventoryInstallationCommands } from "./inventory-installation.js";
import { InventoryMachinesCommands } from "./inventory-machines.js";
import { InventoryPlugsCommands } from "./inventory-plugs.js";
import { InventoryPowerCommands } from "./inventory-power.js";
import { InventoryProfilesCommands } from "./inventory-profiles.js";

export { parseHostEnrollmentOrigin } from "./inventory-host.js";
export { parsePlugScanSubnets } from "./inventory-plugs.js";
export { parseMachineDisplayName } from "./inventory-machines.js";

/** Registration/configuration uses fixed references, one-shot writes and the shared contracts. Keep each key until its journal receipt is known. */
export class InventoryCommands {
  private readonly engineCommands: InventoryEnginesCommands;
  private readonly expansionCommands: InventoryExpansionCommands;
  private readonly installationCommands: InventoryInstallationCommands;
  private readonly connectionCommands: InventoryConnectionsCommands;
  private readonly hostCommands: InventoryHostCommands;
  private readonly deviceCommands: InventoryDevicesCommands;
  private readonly plugCommands: InventoryPlugsCommands;
  private readonly powerCommands: InventoryPowerCommands;
  private readonly machineCommands: InventoryMachinesCommands;
  private readonly profileCommands: InventoryProfilesCommands;
  private readonly imageCommands: InventoryImagesCommands;
  constructor(private readonly http: HttpTransport) {
    this.engineCommands = new InventoryEnginesCommands(http);
    this.expansionCommands = new InventoryExpansionCommands(http);
    this.installationCommands = new InventoryInstallationCommands(http);
    this.connectionCommands = new InventoryConnectionsCommands(http);
    this.hostCommands = new InventoryHostCommands(http);
    this.deviceCommands = new InventoryDevicesCommands(http);
    this.plugCommands = new InventoryPlugsCommands(http);
    this.powerCommands = new InventoryPowerCommands(http);
    this.machineCommands = new InventoryMachinesCommands(http);
    this.profileCommands = new InventoryProfilesCommands(http);
    this.imageCommands = new InventoryImagesCommands(http);
  }
  /** Reads native engine instances, registered scopes and install options for a machine. */
  machineEngines(machineId: string): Promise<MachineEngines> {
    return this.engineCommands.machineEngines(machineId);
  }

  /** Starts the selected native installer and returns the durable operation ID. */
  installMachineEngine(machineId: string, optionId: string) {
    return this.engineCommands.installMachineEngine(machineId, optionId);
  }

  /** Reads the engine deployment attached to the selected machine. */
  engineDeployment(machineId: string): Promise<EngineDeploymentView> {
    return this.engineCommands.engineDeployment(machineId);
  }

  /** Starts or resumes the durable deployment on the selected machine. */
  deployEngine(machineId: string): Promise<EngineDeploymentReceipt> {
    return this.engineCommands.deployEngine(machineId);
  }

  /** Lists the original environment requests on the selected machine. */
  engineEnvironments(machineId: string): Promise<EngineEnvironmentReceipt[]> {
    return this.engineCommands.engineEnvironments(machineId);
  }

  /** Saves one environment request under its stable operation ID. */
  createEngineEnvironment(
    machineId: string,
    id: string,
    request: unknown,
  ): Promise<EngineEnvironmentReceipt> {
    return this.engineCommands.createEngineEnvironment(machineId, id, request);
  }

  /** Continues the saved environment request without recreating the Engine or Ticket. */
  retryEngineEnvironment(
    machineId: string,
    id: string,
  ): Promise<EngineEnvironmentReceipt> {
    return this.engineCommands.retryEngineEnvironment(machineId, id);
  }

  /** Reads independent retirement of this exact engine. */
  engineRetirement(nodeId: string): Promise<EngineRetirement | null> {
    return this.engineCommands.engineRetirement(nodeId);
  }

  /** Pauses new reservations and begins returning the selected engine. */
  retireEngine(
    nodeId: string,
    action?: EngineRetirementAction,
  ): Promise<EngineRetirement> {
    return this.engineCommands.retireEngine(nodeId, action);
  }

  /** Reads cloud configuration and available provider adapters. */
  cloudAccounts(): Promise<PublicCloudAccountsView> {
    return this.expansionCommands.cloudAccounts();
  }

  /** Saves a cloud account without placing its credentials in prepared request storage. */
  saveCloudAccount(
    id: string,
    body: SavePublicCloudAccount,
  ): Promise<PublicCloudAccount> {
    return this.expansionCommands.saveCloudAccount(id, body);
  }

  updateNetworkDeny(body: ManagementDenyUpdate, key: string) {
    return this.installationCommands.updateNetworkDeny(body, key);
  }
  installation() {
    return this.installationCommands.installation();
  }
  controllerAddress() {
    return this.installationCommands.controllerAddress();
  }
  saveControllerAddress(origin: string | null) {
    return this.installationCommands.saveControllerAddress(origin);
  }
  connections() {
    return this.connectionCommands.connections();
  }
  /** Reads the native engine setup before connecting a VM Runtime. */
  vmEngineSetup(machineId: string): Promise<VmEngineSetupView> {
    return this.connectionCommands.vmEngineSetup(machineId);
  }

  /** Continues the native setup on this system's enrolled device. */
  prepareVmEngine(machineId: string): Promise<VmEngineSetupReceipt> {
    return this.connectionCommands.prepareVmEngine(machineId);
  }

  vmDeviceTransports(machineId: string) {
    return this.connectionCommands.vmDeviceTransports(machineId);
  }
  switchVmDeviceTransport(
    connectionId: string,
    machineId: string,
    key?: string,
  ) {
    return this.connectionCommands.switchVmDeviceTransport(
      connectionId,
      machineId,
      key,
    );
  }
  adoptVmDeviceTransport(
    connectionId: string,
    machineId: string,
    enrollmentId: string,
  ) {
    return this.connectionCommands.adoptVmDeviceTransport(
      connectionId,
      machineId,
      enrollmentId,
    );
  }
  discoverTart(body: TartConnectionInput, key: string) {
    return this.connectionCommands.discoverTart(body, key);
  }
  discoverHyperV(
    body: import("@hitchlet/contracts/admin").HyperVConnectionInput,
    key: string,
  ) {
    return this.connectionCommands.discoverHyperV(body, key);
  }
  configureHyperVRuntime(
    id: string,
    body: import("@hitchlet/contracts/admin").HyperVNodeRuntimeConfigInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.machineCommands.configureHyperVRuntime(
      id,
      body,
      expectedVersion,
      key,
    );
  }
  discovery(id: string) {
    return this.connectionCommands.discovery(id);
  }
  retryDiscovery(id: string, key: string) {
    return this.connectionCommands.retryDiscovery(id, key);
  }
  /** Reads the reusable platform scripts for direct host registration. */
  hostEnrollmentSetup() {
    return this.hostCommands.hostEnrollmentSetup();
  }
  /** Lists SSH enrollment and retirement records visible to the administrator. */
  hostRetirements() {
    return this.hostCommands.hostRetirements();
  }
  /** Stops admitting new work and either drains or detaches the managed host. */
  retireHost(machineId: string, mode: HostRetirementMode) {
    return this.hostCommands.retireHost(machineId, mode);
  }
  deviceConnections() {
    return this.deviceCommands.deviceConnections();
  }
  enrollOverSsh(input: DeviceSshEnrollment) {
    return this.deviceCommands.enrollOverSsh(input);
  }

  saveDeviceConnection(declaration: DeviceConnectionDeclaration) {
    return this.deviceCommands.saveDeviceConnection(declaration);
  }
  attachDeviceDocker(machineId: string, engineId: string) {
    return this.deviceCommands.attachDeviceDocker(machineId, engineId);
  }
  smartPlugs(machineId?: string) {
    return this.plugCommands.smartPlugs(machineId);
  }
  plugScanSettings(siteId?: string) {
    return this.plugCommands.plugScanSettings(siteId);
  }
  updatePlugScanSettings(settings: PlugScanSettings) {
    return this.plugCommands.updatePlugScanSettings(settings);
  }
  discoverPlugs(input?: { siteId?: string; address?: string }) {
    return this.plugCommands.discoverPlugs(input);
  }
  registerPlug(input: PlugInput) {
    return this.plugCommands.registerPlug(input);
  }
  editPlug(
    id: string,
    input: Omit<PlugInput, "siteId" | "deviceId" | "provider">,
  ) {
    return this.plugCommands.editPlug(id, input);
  }
  refreshPlug(id: string) {
    return this.plugCommands.refreshPlug(id);
  }
  removePlug(id: string, expectedBindingId: string | null) {
    return this.plugCommands.removePlug(id, expectedBindingId);
  }
  abandonPlug(id: string, bindingId: string, operationId: string) {
    return this.plugCommands.abandonPlug(id, bindingId, operationId);
  }
  bindPlug(machineId: string, input: PlugBinding) {
    return this.plugCommands.bindPlug(machineId, input);
  }
  powerSettings(machineId: string) {
    return this.powerCommands.powerSettings(machineId);
  }
  updatePowerSettings(machineId: string, settings: PowerSettingsUpdate) {
    return this.powerCommands.updatePowerSettings(machineId, settings);
  }
  powerSamples(machineId: string, minutes: number) {
    return this.powerCommands.powerSamples(machineId, minutes);
  }
  devicePower(machineId: string, scope?: "machines" | "environments") {
    return this.powerCommands.devicePower(machineId, scope);
  }

  requestDevicePower(
    machineId: string,
    action: DevicePowerAction,
    scope?: "machines" | "environments",
    expectedBindingId?: string | null,
    vmEngineOperationId?: string,
  ) {
    return this.powerCommands.requestDevicePower(
      machineId,
      action,
      scope,
      expectedBindingId,
      vmEngineOperationId,
    );
  }

  deviceInventory(id: string) {
    return this.deviceCommands.deviceInventory(id);
  }
  createMachine(body: MachineInput, key: string) {
    return this.machineCommands.createMachine(body, key);
  }
  /** Changes the display label of the machine identified by its UUID. */
  renameMachine(id: string, name: string) {
    return this.machineCommands.renameMachine(id, name);
  }
  setMachineUsageMode(id: string, usageMode: MachineUsageMode) {
    return this.machineCommands.setMachineUsageMode(id, usageMode);
  }
  createNode(body: NodeInput, key: string) {
    return this.machineCommands.createNode(body, key);
  }
  configureEngineStorage(
    ...args: Parameters<InventoryMachinesCommands["configureEngineStorage"]>
  ) {
    return this.machineCommands.configureEngineStorage(...args);
  }

  configureRuntime(
    id: string,
    body: NodeRuntimeConfigInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.machineCommands.configureRuntime(
      id,
      body,
      expectedVersion,
      key,
    );
  }
  configureTartRuntime(
    id: string,
    body: TartNodeRuntimeConfigInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.machineCommands.configureTartRuntime(
      id,
      body,
      expectedVersion,
      key,
    );
  }
  /** Imports externally obtained evidence; this method does not run or certify the hardware tests. */
  attestCapabilities(
    id: string,
    body: NodeCapabilityAttestationInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.machineCommands.attestCapabilities(
      id,
      body,
      expectedVersion,
      key,
    );
  }
  storageProfiles() {
    return this.profileCommands.storageProfiles();
  }
  createNetwork(body: NetworkProfileInput, key: string) {
    return this.profileCommands.createNetwork(body, key);
  }
  reviseNetwork(
    id: string,
    body: NetworkProfileRevisionInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.profileCommands.reviseNetwork(id, body, expectedVersion, key);
  }
  createStorage(body: StorageProfileInput, key: string) {
    return this.profileCommands.createStorage(body, key);
  }
  reviseStorage(
    id: string,
    body: StorageProfileRevisionInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.profileCommands.reviseStorage(id, body, expectedVersion, key);
  }
  createDraft(body: ImageDraftInput, key: string) {
    return this.imageCommands.createDraft(body, key);
  }
  createVersion(id: string, body: ImageVersionDraftInput, key: string) {
    return this.imageCommands.createVersion(id, body, key);
  }
  addArtifact(id: string, body: DraftArtifactInput, key: string) {
    return this.imageCommands.addArtifact(id, body, key);
  }
  prewarm(nodeId: string, artifactId: string, key: string) {
    return this.imageCommands.prewarm(nodeId, artifactId, key);
  }
  evict(nodeId: string, artifactId: string, key: string) {
    return this.imageCommands.evict(nodeId, artifactId, key);
  }
}
