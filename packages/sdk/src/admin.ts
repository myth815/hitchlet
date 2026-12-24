import type { HttpTransport } from "./transport.js";
import { InventoryCommands } from "./inventory.js";
import { ManagementCommands } from "./management.js";
import { AdminAuthorizationCommands } from "./admin-authorization.js";
import { AdminCredentialsCommands } from "./admin-credentials.js";
import { AdminHostCommands } from "./admin-host.js";
import { AdminHyperVUbuntuCommands } from "./admin-hyperv-ubuntu.js";
import { AdminImagesCommands } from "./admin-images.js";
import { AdminMaintenanceCommands } from "./admin-maintenance.js";
import { AdminManagementResumeCommands } from "./admin-management-resume.js";
import { AdminSystemCommands } from "./admin-system.js";
import type {
  AdminImageValidationRequest,
  HyperVUbuntuDockerRequest,
  HyperVUbuntuRequest,
  PreparedManagementRequest,
} from "@hitchlet/contracts/admin";

/** Narrow management API backed by the controller's shared runtime schemas. */
export class AdminCommands {
  readonly inventory: InventoryCommands;
  readonly management: ManagementCommands;
  private readonly hyperVUbuntuCommands: AdminHyperVUbuntuCommands;
  private readonly managementResumeCommands: AdminManagementResumeCommands;
  private readonly credentialsCommands: AdminCredentialsCommands;
  private readonly systemCommands: AdminSystemCommands;
  private readonly maintenanceCommands: AdminMaintenanceCommands;
  private readonly hostCommands: AdminHostCommands;
  private readonly authorizationCommands: AdminAuthorizationCommands;
  private readonly imageCommands: AdminImagesCommands;
  constructor(private readonly http: HttpTransport) {
    this.inventory = new InventoryCommands(http);
    this.management = new ManagementCommands(http);
    this.hyperVUbuntuCommands = new AdminHyperVUbuntuCommands(http);
    this.managementResumeCommands = new AdminManagementResumeCommands(http);
    this.credentialsCommands = new AdminCredentialsCommands(http);
    this.systemCommands = new AdminSystemCommands(http);
    this.maintenanceCommands = new AdminMaintenanceCommands(http);
    this.hostCommands = new AdminHostCommands(http);
    this.authorizationCommands = new AdminAuthorizationCommands(http);
    this.imageCommands = new AdminImagesCommands(http);
  }
  /** Request an Ubuntu VM as the Hitchlet Consumer with a stable allocation ID. */
  prepareHyperVUbuntu(allocationId: string, input: HyperVUbuntuRequest) {
    return this.hyperVUbuntuCommands.prepareHyperVUbuntu(allocationId, input);
  }
  /** Read provisioning, root claim, child pool and release progress. */
  hyperVUbuntu(allocationId: string) {
    return this.hyperVUbuntuCommands.hyperVUbuntu(allocationId);
  }
  /**
   * Attaches the verified guest Engine over native SSH.
   * @param allocationId - Platform Ubuntu environment that owns the daemon.
   * @param input - Child name and system reserve.
   * @returns The parent environment and its delegated Docker capacity.
   */
  attachHyperVUbuntuDocker(
    allocationId: string,
    input: HyperVUbuntuDockerRequest,
  ) {
    return this.hyperVUbuntuCommands.attachHyperVUbuntuDocker(
      allocationId,
      input,
    );
  }
  /** Drain the reported child pool and request native release of its parent. */
  releaseHyperVUbuntu(allocationId: string) {
    return this.hyperVUbuntuCommands.releaseHyperVUbuntu(allocationId);
  }
  /** Explicit original-body/key replay. One-time credential/access endpoints are rejected by the shared whitelist. */
  resumeManagement(command: PreparedManagementRequest) {
    return this.managementResumeCommands.resumeManagement(command);
  }
  /** Lists only administrative credential metadata; bearer values and hashes never appear. */
  credentials(consumerId?: string) {
    return this.credentialsCommands.credentials(consumerId);
  }
  /** Deliberately limited to operational summaries; no tokens, source paths, raw sessions or secret files. */
  diagnostics() {
    return this.systemCommands.diagnostics();
  }
  /** Reads local and Runtime capacity gates without initiating maintenance work. */
  systemHealth() {
    return this.systemCommands.systemHealth();
  }
  /** Lists verified online snapshots; restoring requires the offline CLI. */
  backups() {
    return this.maintenanceCommands.backups();
  }
  /** Reuse the key after a lost response to retrieve the original backup result. */
  backup(key?: string) {
    return this.maintenanceCommands.backup(key);
  }
  /** Stops new requests/reservations/prewarm while preserving cleanup and renewals. */
  pauseAdmission(reason: string) {
    return this.maintenanceCommands.pauseAdmission(reason);
  }
  /** Explicit reopening succeeds only after healthy disk and approved recovery. */
  resumeAdmission(reason: string) {
    return this.maintenanceCommands.resumeAdmission(reason);
  }
  /** Approves reconciled or isolated allocations; leaves admission paused for final review. */
  approveRecovery(body: import("@hitchlet/contracts/admin").RecoveryApproval) {
    return this.maintenanceCommands.approveRecovery(body);
  }
  /** One-time token response. A lost response requires explicit administrative recovery, never automatic retry. */
  rotateCredential(
    body: import("@hitchlet/contracts/admin").CredentialRotationRequest,
  ) {
    return this.credentialsCommands.rotateCredential(body);
  }
  nodes(isCancelled?: () => boolean) {
    return this.hostCommands.nodes(isCancelled);
  }
  machines(isCancelled?: () => boolean) {
    return this.hostCommands.machines(isCancelled);
  }
  maintenanceHolds(machineId: string, isCancelled?: () => boolean) {
    return this.hostCommands.maintenanceHolds(machineId, isCancelled);
  }
  maintenanceHold(
    machineId: string,
    holdId: string,
    isCancelled?: () => boolean,
  ) {
    return this.hostCommands.maintenanceHold(machineId, holdId, isCancelled);
  }
  acquireMaintenanceHold(
    machineId: string,
    holdId: string,
    body: { reason: string },
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.hostCommands.acquireMaintenanceHold(
      machineId,
      holdId,
      body,
      key,
      isCancelled,
    );
  }
  releaseMaintenanceHold(
    machineId: string,
    holdId: string,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.hostCommands.releaseMaintenanceHold(
      machineId,
      holdId,
      key,
      isCancelled,
    );
  }
  updateMachineBudget(
    machineId: string,
    input: import("@hitchlet/contracts/admin").MachineBudgetUpdate,
  ) {
    return this.hostCommands.updateMachineBudget(machineId, input);
  }
  bindMachineDevice(machineId: string, enrollmentId: string) {
    return this.hostCommands.bindMachineDevice(machineId, enrollmentId);
  }
  profileRevisions(
    kind: "network" | "storage",
    profileId: string,
    isCancelled?: () => boolean,
  ) {
    return this.authorizationCommands.profileRevisions(
      kind,
      profileId,
      isCancelled,
    );
  }
  /** Read-only preview does not lock the impact set. Execution checks it again. */
  previewGrantRevocation(
    body: import("@hitchlet/contracts/admin").ProfileGrantRevokeRequest,
    isCancelled?: () => boolean,
  ) {
    return this.authorizationCommands.previewGrantRevocation(body, isCancelled);
  }
  /** Persists a permanent fence and termination intents; does not await native cleanup. */
  revokeGrants(
    body: import("@hitchlet/contracts/admin").ProfileGrantRevokeRequest,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.authorizationCommands.revokeGrants(body, key, isCancelled);
  }
  networkProfiles(isCancelled?: () => boolean) {
    return this.authorizationCommands.networkProfiles(isCancelled);
  }
  imageVersions(isCancelled?: () => boolean) {
    return this.imageCommands.imageVersions(isCancelled);
  }
  draftVersion(id: string, isCancelled?: () => boolean) {
    return this.imageCommands.draftVersion(id, isCancelled);
  }
  validationHistory(versionId: string, isCancelled?: () => boolean) {
    return this.imageCommands.validationHistory(versionId, isCancelled);
  }
  imageAliases(imageId: string, isCancelled?: () => boolean) {
    return this.imageCommands.imageAliases(imageId, isCancelled);
  }
  cacheOperationReceipt(
    nodeId: string,
    operationId: string,
    isCancelled?: () => boolean,
  ) {
    return this.imageCommands.cacheOperationReceipt(
      nodeId,
      operationId,
      isCancelled,
    );
  }
  scheduleValidation(
    versionId: string,
    body: AdminImageValidationRequest,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.imageCommands.scheduleValidation(
      versionId,
      body,
      key,
      isCancelled,
    );
  }
  validation(id: string, isCancelled?: () => boolean) {
    return this.imageCommands.validation(id, isCancelled);
  }
  cancelValidation(id: string, key: string, isCancelled?: () => boolean) {
    return this.imageCommands.cancelValidation(id, key, isCancelled);
  }
  publish(
    versionId: string,
    expectedEntityVersion: number,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.imageCommands.publish(
      versionId,
      expectedEntityVersion,
      key,
      isCancelled,
    );
  }
  setAlias(
    imageId: string,
    alias: string,
    versionId: string,
    expectedVersion: number,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.imageCommands.setAlias(
      imageId,
      alias,
      versionId,
      expectedVersion,
      key,
      isCancelled,
    );
  }
}
