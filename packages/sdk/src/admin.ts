import { parseResponse } from "./response.js";
import {
  PowerExecutionSchema,
  PowerExecutionViewSchema,
  PowerExecutionStartSchema,
  PowerExecutionCommandSchema,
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
  AdminSchemas,
  PowerSchemas,
  type AdminImageValidationRequest,
  PreparedManagementRequestSchema,
  managementRequestContract,
  type PreparedManagementRequest,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";
import { InventoryCommands } from "./inventory.js";
import { ManagementCommands } from "./management.js";
import {
  HyperVUbuntuDockerRequestSchema,
  HyperVUbuntuRequestSchema,
  HyperVUbuntuViewSchema,
  type HyperVUbuntuDockerRequest,
  type HyperVUbuntuRequest,
} from "@hitchlet/contracts/admin";

/** Narrow management API backed by the controller's shared runtime schemas. */
export class AdminCommands {
  readonly inventory: InventoryCommands;
  readonly management: ManagementCommands;
  constructor(private readonly http: HttpTransport) {
    this.inventory = new InventoryCommands(http);
    this.management = new ManagementCommands(http);
  }
  /** Request an Ubuntu VM as the Hitchlet Consumer with a stable allocation ID. */
  prepareHyperVUbuntu(allocationId: string, input: HyperVUbuntuRequest) {
    return this.http.request(
      hypervUbuntuPath(allocationId),
      "PUT",
      HyperVUbuntuRequestSchema.parse(input),
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
      { key: `hyperv-ubuntu:${allocationId}:prepare` },
    );
  }
  /** Read provisioning, root claim, child pool and release progress. */
  hyperVUbuntu(allocationId: string) {
    return this.http.request(
      hypervUbuntuPath(allocationId),
      "GET",
      undefined,
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
    );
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
    return this.http.request(
      hypervUbuntuPath(allocationId) + "/docker-runtime",
      "PUT",
      HyperVUbuntuDockerRequestSchema.parse(input),
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
      { key: `hyperv-ubuntu:${allocationId}:attach` },
    );
  }
  /** Drain the reported child pool and request native release of its parent. */
  releaseHyperVUbuntu(allocationId: string) {
    return this.http.request(
      hypervUbuntuPath(allocationId) + "/release",
      "POST",
      {},
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
      { key: `hyperv-ubuntu:${allocationId}:release` },
    );
  }
  /** Explicit original-body/key replay. One-time credential/access endpoints are rejected by the shared whitelist. */
  resumeManagement(command: PreparedManagementRequest) {
    const parsed = PreparedManagementRequestSchema.parse(command),
      contract = managementRequestContract(parsed.method, parsed.path)!;
    return this.http.request(
      parsed.path,
      parsed.method,
      parsed.body,
      (v) => parseResponse(contract.response, v),
      {
        key: parsed.idempotencyKey,
        retry: false,
        ...(parsed.expectedVersion === undefined
          ? {}
          : { expectedVersion: parsed.expectedVersion }),
      },
    );
  }
  /** Lists only administrative credential metadata; bearer values and hashes never appear. */
  credentials(consumerId?: string) {
    return this.http.request(
      `/v1/system/credentials${consumerId ? `?consumerId=${encodeURIComponent(consumerId)}` : ""}`,
      "GET",
      undefined,
      (v) => parseResponse(CredentialListSchema, v),
    );
  }
  /** Deliberately limited to operational summaries; no tokens, source paths, raw sessions or secret files. */
  diagnostics() {
    return this.http.request("/v1/system/diagnostics", "GET", undefined, (v) =>
      parseResponse(DiagnosticsSchema, v),
    );
  }
  /** Reads local and Runtime capacity gates without initiating maintenance work. */
  systemHealth() {
    return this.http.request("/v1/system/health", "GET", undefined, (v) =>
      parseResponse(SystemHealthSchema, v),
    );
  }
  /** Lists verified online snapshots; restoring requires the offline CLI. */
  backups() {
    return this.http.request("/v1/system/backups", "GET", undefined, (v) =>
      parseResponse(BackupListSchema, v),
    );
  }
  /** Reuse the key after a lost response to retrieve the original backup result. */
  backup(key: string = crypto.randomUUID()) {
    return this.http.request(
      "/v1/system/backups",
      "POST",
      BackupCreateSchema.parse({}),
      (v) => parseResponse(BackupViewSchema, v),
      { key, retry: false },
    );
  }
  /** Stops new requests/reservations/prewarm while preserving cleanup and renewals. */
  pauseAdmission(reason: string) {
    return this.http.request(
      "/v1/system/admission/pause",
      "POST",
      AdmissionPauseSchema.parse({ reason }),
      (v) => parseResponse(SystemHealthSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** Explicit reopening succeeds only after healthy disk and approved recovery. */
  resumeAdmission(reason: string) {
    return this.http.request(
      "/v1/system/admission/resume",
      "POST",
      AdmissionPauseSchema.parse({ reason }),
      (v) => parseResponse(SystemHealthSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** Approves reconciled or isolated allocations; leaves admission paused for final review. */
  approveRecovery(body: import("@hitchlet/contracts/admin").RecoveryApproval) {
    return this.http.request(
      "/v1/system/recovery/approve",
      "POST",
      RecoveryApprovalSchema.parse(body),
      (v) => parseResponse(SystemHealthSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** One-time token response. A lost response requires explicit administrative recovery, never automatic retry. */
  rotateCredential(
    body: import("@hitchlet/contracts/admin").CredentialRotationRequest,
  ) {
    return this.http.request(
      "/v1/system/credentials/rotate",
      "POST",
      CredentialRotationSchema.parse(body),
      (v) => parseResponse(CredentialReceiptSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  powerExecutions(machineId: string) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-executions`,
      "GET",
      undefined,
      (v) => parseResponse(PowerExecutionViewSchema, v),
      {},
    );
  }
  startPowerExecution(
    machineId: string,
    body: import("@hitchlet/contracts/admin").PowerExecutionStart,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-executions`,
      "POST",
      PowerExecutionStartSchema.parse(body),
      (v) => parseResponse(PowerExecutionSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  commandPowerExecution(
    machineId: string,
    cycleId: string,
    body: import("@hitchlet/contracts/admin").PowerExecutionCommand,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-executions/${encodeURIComponent(cycleId)}/command`,
      "POST",
      PowerExecutionCommandSchema.parse(body),
      (v) => parseResponse(PowerExecutionSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** Management-only power projection; executable is always false in D22a. */
  powerConfiguration(machineId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power`,
      "GET",
      undefined,
      (v) => parseResponse(PowerSchemas.PowerConfigurationSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  /** Evaluates a proposed policy without persisting it or starting a power cycle. */
  previewPowerPolicy(
    machineId: string,
    body: import("@hitchlet/contracts/admin").PowerConfigurationUpdate,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-policy/dry-run`,
      "POST",
      PowerSchemas.PowerConfigurationUpdateSchema.parse(body),
      (v) => parseResponse(PowerSchemas.PowerPolicyPreviewSchema, v),
      {
        key: crypto.randomUUID(),
        retry: false,
        ...(isCancelled ? { isCancelled } : {}),
      },
    );
  }
  /** CAS write; an unknown response must be resolved by reading configuration, never automatic retry. */
  updatePowerPolicy(
    machineId: string,
    body: import("@hitchlet/contracts/admin").PowerConfigurationUpdate,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-policy`,
      "PUT",
      PowerSchemas.PowerConfigurationUpdateSchema.parse(body),
      (v) => parseResponse(PowerSchemas.PowerConfigurationSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  /** Records only unsupported/unverified conclusions. This never certifies hardware. */
  updatePowerCapabilities(
    machineId: string,
    body: import("@hitchlet/contracts/admin").PowerCapabilityUpdate,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-capabilities`,
      "PUT",
      PowerSchemas.PowerCapabilityUpdateSchema.parse(body),
      (v) => parseResponse(PowerSchemas.PowerConfigurationSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  /** One exclusive device identity per machine; fixed secret reference only, never plaintext. */
  updateSmartPlugBinding(
    machineId: string,
    body: import("@hitchlet/contracts/admin").SmartPlugBindingUpdate,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/smart-plug-binding`,
      "PUT",
      PowerSchemas.SmartPlugBindingUpdateSchema.parse(body),
      (v) => parseResponse(PowerSchemas.PowerConfigurationSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  /** Lists persistent sandbox cycles, separate from real Machine state and Agent receipts. */
  powerPreviews(machineId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-previews`,
      "GET",
      undefined,
      (v) => parseResponse(PowerSchemas.PowerPreviewStateSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  /** Retrieves a sandbox cycle after restart or an uncertain management response. */
  powerPreview(
    machineId: string,
    previewId: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-previews/${encodeURIComponent(previewId)}`,
      "GET",
      undefined,
      (v) => parseResponse(PowerSchemas.PowerPreviewStateSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  /** Starts one isolated intent; fault incidents have stable IDs and cannot be cut twice. */
  startPowerPreview(
    machineId: string,
    body: import("@hitchlet/contracts/admin").PowerPreviewStart,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-previews`,
      "POST",
      PowerSchemas.PowerPreviewStartSchema.parse(body),
      (v) => parseResponse(PowerSchemas.PowerPreviewStateSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  /** CAS appends a synthetic event; cancellation retains an existing restoration duty. */
  advancePowerPreview(
    machineId: string,
    previewId: string,
    body: import("@hitchlet/contracts/admin").PowerPreviewAdvance,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/power-previews/${encodeURIComponent(previewId)}/advance`,
      "POST",
      PowerSchemas.PowerPreviewAdvanceSchema.parse(body),
      (v) => parseResponse(PowerSchemas.PowerPreviewStateSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  nodes(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/nodes",
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.NodeViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  machines(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/machines",
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.MachineDependencyViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  machineDryRun(machineId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/dry-run`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.MachineDependencyViewSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  maintenanceHolds(machineId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds`,
      "GET",
      undefined,
      (v) =>
        parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  maintenanceHold(
    machineId: string,
    holdId: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds/${encodeURIComponent(holdId)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  acquireMaintenanceHold(
    machineId: string,
    holdId: string,
    body: { reason: string },
    key: string,
    isCancelled?: () => boolean,
  ) {
    const input = AdminSchemas.MaintenanceHoldInputSchema.parse(body);
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds/${encodeURIComponent(holdId)}`,
      "PUT",
      input,
      (v) => parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  releaseMaintenanceHold(
    machineId: string,
    holdId: string,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds/${encodeURIComponent(holdId)}/release`,
      "POST",
      AdminSchemas.MaintenanceHoldReleaseSchema.parse({}),
      (v) => parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  previewHumanUsePolicy(
    machineId: string,
    body: {
      expectedVersion: number;
      policy: import("@hitchlet/contracts/admin").HumanUsePolicy;
    },
    isCancelled?: () => boolean,
  ) {
    const input = AdminSchemas.MachinePolicyUpdateSchema.parse(body);
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/human-use-policy/dry-run`,
      "POST",
      input,
      (v) => parseResponse(AdminSchemas.MachinePolicyDryRunSchema, v),
      {
        key: crypto.randomUUID(),
        retry: false,
        ...(isCancelled ? { isCancelled } : {}),
      },
    );
  }
  updateHumanUsePolicy(
    machineId: string,
    body: {
      expectedVersion: number;
      policy: import("@hitchlet/contracts/admin").HumanUsePolicy;
    },
    key: string,
    isCancelled?: () => boolean,
  ) {
    const input = AdminSchemas.MachinePolicyUpdateSchema.parse(body);
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/human-use-policy`,
      "PUT",
      input,
      (v) => parseResponse(AdminSchemas.MachinePolicyReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  updateNodeAdmissionMode(
    nodeId: string,
    body: import("@hitchlet/contracts/admin").NodeAdmissionModeUpdate,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/nodes/${encodeURIComponent(nodeId)}/admission-mode`,
      "PUT",
      AdminSchemas.NodeAdmissionModeSchema.parse(body),
      (v) => parseResponse(AdminSchemas.NodeAdmissionModeReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  /** Safe historical revision metadata; no source roots or credentials. */
  profileRevisions(
    kind: "network" | "storage",
    profileId: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/${kind}-profiles/${encodeURIComponent(profileId)}/revisions`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.ProfileRevisionViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  /** Read-only preview does not lock the impact set. Execution checks it again. */
  previewGrantRevocation(
    body: import("@hitchlet/contracts/admin").ProfileGrantRevokeRequest,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      "/v1/admin/profile-grants/revoke/preview",
      "POST",
      AdminSchemas.ProfileGrantRevokeRequestSchema.parse(body),
      (v) => parseResponse(AdminSchemas.RevocationImpactSchema, v),
      {
        key: crypto.randomUUID(),
        retry: false,
        ...(isCancelled ? { isCancelled } : {}),
      },
    );
  }
  /** Persists a permanent fence and termination intents; does not await native cleanup. */
  revokeGrants(
    body: import("@hitchlet/contracts/admin").ProfileGrantRevokeRequest,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      "/v1/admin/profile-grants/revoke",
      "POST",
      AdminSchemas.ProfileGrantRevokeRequestSchema.parse(body),
      (v) => parseResponse(AdminSchemas.ProfileGrantRevocationSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  networkProfiles(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/network-profiles",
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminProfileViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  imageVersions(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/admin/image-versions",
      "GET",
      undefined,
      (v) =>
        parseResponse(AdminSchemas.AdminImageVersionSummarySchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  draftVersion(id: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/admin/image-versions/${encodeURIComponent(id)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.DraftVersionViewSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  validationHistory(versionId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/admin/image-versions/${encodeURIComponent(versionId)}/validations`,
      "GET",
      undefined,
      (v) =>
        parseResponse(AdminSchemas.AdminValidationHistoryItemSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  imageAliases(imageId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/admin/images/${encodeURIComponent(imageId)}/aliases`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminImageAliasViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  cacheOperationReceipt(
    nodeId: string,
    operationId: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/nodes/${encodeURIComponent(nodeId)}/image-cache/operations/${encodeURIComponent(operationId)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminCacheOperationReceiptSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  scheduleValidation(
    versionId: string,
    body: AdminImageValidationRequest,
    key: string,
    isCancelled?: () => boolean,
  ) {
    const request = AdminSchemas.ImageValidationRequestSchema.parse(body);
    return this.http.request(
      `/v1/image-versions/${encodeURIComponent(versionId)}/validate`,
      "POST",
      request,
      (v) => parseResponse(AdminSchemas.ValidationScheduleReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  validation(id: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/image-validations/${encodeURIComponent(id)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminValidationViewSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  cancelValidation(id: string, key: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/image-validations/${encodeURIComponent(id)}/cancel`,
      "POST",
      {},
      (v) => parseResponse(AdminSchemas.AdminValidationViewSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  publish(
    versionId: string,
    expectedEntityVersion: number,
    key: string,
    isCancelled?: () => boolean,
  ) {
    const body = AdminSchemas.ImagePublishRequestSchema.parse({
      expectedEntityVersion,
    });
    return this.http.request(
      `/v1/image-versions/${encodeURIComponent(versionId)}/publish`,
      "POST",
      body,
      (v) => parseResponse(AdminSchemas.ImagePublishReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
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
    const body = AdminSchemas.ImageAliasRequestSchema.parse({
      versionId,
      expectedVersion,
    });
    return this.http.request(
      `/v1/images/${encodeURIComponent(imageId)}/aliases/${encodeURIComponent(AdminSchemas.ImageAliasNameSchema.parse(alias))}`,
      "PUT",
      body,
      (v) => parseResponse(AdminSchemas.ImageAliasReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
}

function hypervUbuntuPath(allocationId: string): string {
  return "/v1/infrastructure/hyperv-ubuntu/" + encodeURIComponent(allocationId);
}
