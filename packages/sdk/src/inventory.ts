import {
  EngineDeploymentReceiptSchema,
  EngineDeploymentViewSchema,
  type EngineDeploymentReceipt,
  type EngineDeploymentView,
  PublicCloudAccountSchema,
  PublicCloudAccountsViewSchema,
  SavePublicCloudAccountSchema,
  type PublicCloudAccount,
  type PublicCloudAccountsView,
  type SavePublicCloudAccount,
  HostEnrollmentInvitationSchema,
  HostEnrollmentSshSchema,
  HostEnrollmentStartSchema,
  HostEnrollmentStatusSchema,
  type HostEnrollmentSsh,
  type HostEnrollmentStart,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import {
  AdminSchemas as S,
  type TartConnectionInput,
  type MachineInput,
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
/** Registration/configuration uses fixed references, one-shot writes and the shared contracts. Keep each key until its journal receipt is known. */
export class InventoryCommands {
  constructor(private readonly http: HttpTransport) {}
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
  connections() {
    return this.http.request(
      "/v1/provider-connections",
      "GET",
      undefined,
      (v) => parseResponse(S.ProviderConnectionViewSchema.array(), v),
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
  /** Starts one enrollment identified by the caller-provided operation UUID. */
  startHostEnrollment(body: HostEnrollmentStart) {
    return this.http.request(
      "/v1/host-enrollments",
      "POST",
      HostEnrollmentStartSchema.parse(body),
      (value) => parseResponse(HostEnrollmentInvitationSchema, value),
      { key: body.id, retry: false },
    );
  }
  /** Reads progress without retrieving SSH credentials or the invitation. */
  hostEnrollment(id: string) {
    return this.http.request(
      "/v1/host-enrollments/" + path(id),
      "GET",
      undefined,
      (value) => parseResponse(HostEnrollmentStatusSchema, value),
    );
  }
  /** Supplies a first-connection SSH credential for this attempt only. */
  runHostEnrollment(id: string, input: HostEnrollmentSsh) {
    return this.http.request(
      "/v1/host-enrollments/" + path(id) + "/run",
      "POST",
      HostEnrollmentSshSchema.parse(input),
      (value) => parseResponse(HostEnrollmentStatusSchema, value),
      { key: "host-enrollment:" + id + ":run", retry: false },
    );
  }
  /** Rechecks the dedicated SSH connection and updates the hardware inventory. */
  verifyHostEnrollment(id: string) {
    return this.http.request(
      "/v1/host-enrollments/" + path(id) + "/verify",
      "POST",
      {},
      (value) => parseResponse(HostEnrollmentStatusSchema, value),
      { key: "host-enrollment:" + id + ":verify", retry: false },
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
