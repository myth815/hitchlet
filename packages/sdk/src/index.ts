export { DesktopPackSchema } from "@hitchlet/contracts";
import { RemoteClient } from "./remote.js";
export type {
  DockerInspection,
  DockerContainerInspection,
} from "@hitchlet/contracts";
export type {
  DesktopPack,
  LeaseDesktopProtocol,
  RemoteProtocol,
  RemoteTarget,
  RemoteSession,
} from "@hitchlet/contracts";
export type { RemoteClient } from "./remote.js";
import { ArtifactSourceCommands } from "./artifact-sources.js";
export type {
  ArtifactSource,
  ArtifactSourceCatalogue,
  PublishArtifact,
  SaveArtifactSource,
  SourceArtifact,
} from "@hitchlet/contracts";
export type {
  ArtifactSourceDisplayCatalogue,
  ListedSourceArtifact,
} from "@hitchlet/contracts";
export { defaultArtifactSourceId } from "@hitchlet/contracts";
import { parseResponse } from "./response.js";
import { HealthResponseSchema, StorageSchemas } from "@hitchlet/contracts";
import { environmentQueries, type EnvironmentQueries } from "./environments.js";
import { imageQueries } from "./images.js";
import type {
  ComputeClient,
  ImageCatalogClient,
  StorageClient,
  TicketCapabilityClient,
  TicketClient,
  TicketDelegationClient,
  TicketEvidenceClient,
} from "@hitchlet/contracts/public";
import type { HealthResponse } from "@hitchlet/contracts/health";
import { HttpTransport, type SdkOptions } from "./transport.js";
import { TicketCapabilities } from "./tickets.js";
import { ConsumerTickets } from "./consumer-tickets.js";
import { storageRequests } from "./storage.js";
import { SystemProfilesClient } from "./system-profiles.js";
import { LeaseMonitoringClient } from "./lease-monitoring.js";
export { supportsSystemProfile } from "@hitchlet/contracts/lease-monitoring";
export type {
  LeaseMonitoring,
  LeaseMonitoringHistory,
  LeaseMonitoringSettings,
  ProfileFrame,
  SystemProfileScope,
  SystemProfileStatus,
  SystemProfileSettings,
} from "@hitchlet/contracts/lease-monitoring";
import { TicketDelegations } from "./ticket-delegations.js";
import { SessionCommands } from "./session.js";
import { AdminCommands } from "./admin.js";
import { ManagementSchemas } from "@hitchlet/contracts/admin";
import {
  AcquireRequestSchema,
  ClosedManagedNetworkSchema,
  type AcquireRequest,
} from "@hitchlet/contracts";
import {
  AdmissionLimitSchema,
  type AdmissionLimit,
} from "@hitchlet/contracts/application-errors";

export { ComputeClientError } from "./recovery.js";
export const PreparedStorageCommandSchema = StorageSchemas.preparedCommand;
export {
  TicketCleanupProofSchema,
  ReadyTicketCleanupProofSchema,
  PreReadyTicketCleanupProofSchema,
  PreparedConsumerAcquireCommandSchema,
  PreparedConsumerEndCommandSchema,
  PreparedTicketAccessSchema,
  PreparedTicketDelegationSchema,
} from "@hitchlet/contracts";
export { AdminCommands } from "./admin.js";
export { OperationFailureSchema } from "@hitchlet/contracts/admin";
export { SavePublicCloudAccountSchema } from "@hitchlet/contracts/admin";
export type {
  PublicCloudAccount,
  PublicCloudCredentialKind,
  PublicCloudProviderId,
} from "@hitchlet/contracts/admin";
export {
  EnvironmentAvailability,
  EnvironmentPhase,
  EnvironmentReturnProgress,
} from "@hitchlet/contracts/environment-lifecycle";
export { PreparedManagementRevokeSchema } from "@hitchlet/contracts/admin";
export { PreparedManagementRequestSchema } from "@hitchlet/contracts/admin";
export type { PreparedManagementRequest } from "@hitchlet/contracts/admin";
export type {
  ProfileGrantRevokeRequest,
  RevocationImpact,
  ProfileGrantRevocation,
  AuthorizedCatalog,
  ConsumerInput,
  ConsumerUpdate,
  ConsumerView,
  ManagementTicketQuery,
  AdmissionUpdate,
  OperationRetry,
  MachineInput,
  NodeRuntimeConfigInput,
  TartNodeRuntimeConfigInput,
  TartConnectionInput,
  ImageDraftInput,
  DraftArtifactInput,
  PreparedManagementRevoke,
} from "@hitchlet/contracts/admin";
export type {
  SystemHealth,
  BackupView,
  CredentialRotationRequest,
  RecoveryApproval,
  AdminImageAliasView,
  AdminImageVersionSummary,
  AdminValidationHistoryItem,
} from "@hitchlet/contracts/admin";
export type { RecoveryReference } from "./recovery.js";
export type { SdkAuth } from "./auth.js";
export type { SdkOptions, SdkRuntime } from "./transport.js";
export type * from "@hitchlet/contracts/public";

/** Consumer SDK entry point. Authentication is injected and never persisted by the SDK. */
export class HitchletClient implements ComputeClient {
  readonly leaseMonitoring: LeaseMonitoringClient;
  readonly remote: RemoteClient;
  readonly systemProfiles: SystemProfilesClient;
  readonly admin: AdminCommands;
  readonly artifactSources: ArtifactSourceCommands;
  readonly session: Pick<SessionCommands, "me" | "logout">;
  readonly tickets: TicketClient;
  readonly storage: StorageClient;
  /** Operations on an environment already assigned to the consumer. */
  readonly ticketCapabilities: TicketCapabilityClient;
  /** Delivery and closure evidence for an integration that manages attached resources. */
  readonly ticketEvidence: TicketEvidenceClient;
  /** Child grants issued by a Ticket holder. */
  readonly ticketDelegations: TicketDelegationClient;
  readonly environments: EnvironmentQueries;
  readonly images: ImageCatalogClient;
  private readonly http: HttpTransport;
  private readonly options: SdkOptions;

  /**
   * @param baseUrl - Origin of the Controller.
   * @param options - Authentication and request preparation callbacks.
   */
  constructor(baseUrl: string, options: SdkOptions = {}) {
    this.options = options;
    this.http = new HttpTransport(baseUrl, options);
    this.leaseMonitoring = new LeaseMonitoringClient(this.http);
    this.remote = new RemoteClient(this.http);
    this.systemProfiles = new SystemProfilesClient(this.http);
    this.admin = new AdminCommands(this.http);
    this.artifactSources = new ArtifactSourceCommands(this.http);
    this.session = new SessionCommands(this.http);
    this.storage = storageRequests(this.http);
    const consumer: ConsumerTickets = new ConsumerTickets(this.http);
    const capabilities: TicketCapabilities = new TicketCapabilities(
      this.http,
      consumer.get.bind(consumer),
    );
    this.tickets = {
      acquire: consumer.acquire.bind(consumer),
      lookupAcquire: consumer.lookupAcquire.bind(consumer),
      withdrawAcquire: consumer.withdrawAcquire.bind(consumer),
      get: consumer.get.bind(consumer),
      end: consumer.end.bind(consumer),
      list: consumer.list.bind(consumer),
    };
    this.ticketCapabilities = {
      getAccess: capabilities.getAccess.bind(capabilities),
      resumeAccess: capabilities.resumeAccess.bind(capabilities),
      console: capabilities.console.bind(capabilities),
      mountToolPack: capabilities.mountToolPack.bind(capabilities),
      unmountToolPack: capabilities.unmountToolPack.bind(capabilities),
      expandMemory: capabilities.expandMemory.bind(capabilities),
      prepareConsoleCredentials:
        capabilities.prepareConsoleCredentials.bind(capabilities),
      getConsoleCredentials:
        capabilities.getConsoleCredentials.bind(capabilities),
    };
    this.ticketEvidence = {
      readyInventory: capabilities.readyInventory.bind(capabilities),
      cleanupProof: capabilities.cleanupProof.bind(capabilities),
    };
    const delegations: TicketDelegations = new TicketDelegations(this.http);
    this.ticketDelegations = {
      grant: delegations.grant.bind(delegations),
      list: delegations.list.bind(delegations),
      recall: delegations.recall.bind(delegations),
    };
    this.environments = environmentQueries(this.http);
    this.images = imageQueries(this.http);
  }

  /** Read the shared health contract; this does not authenticate or expose lease data. */
  async health(): Promise<HealthResponse> {
    return this.http.request("/healthz", "GET", undefined, (value) =>
      parseResponse(HealthResponseSchema, value),
    );
  }
  /** Creates an independent client using the same transport/auth configuration and a per-workflow persistence hook. */
  withManagementPreparation(
    onManagementPrepared: NonNullable<SdkOptions["onManagementPrepared"]>,
    onManagementSettled?: NonNullable<SdkOptions["onManagementSettled"]>,
  ) {
    return new HitchletClient(this.http.baseUrl.toString(), {
      ...this.options,
      onManagementPrepared,
      ...(onManagementSettled ? { onManagementSettled } : {}),
    });
  }
  /** Safe authorized choices; no host source, secret version or backend address reaches the consumer. */
  catalog() {
    return this.http.request(
      "/v1/catalog?include=deviceAccess",
      "GET",
      undefined,
      (v) => parseResponse(ManagementSchemas.AuthorizedCatalogSchema, v),
    );
  }
  /** Ends an owned managed network after its last member leaves. */
  closeManagedNetwork(networkId: string) {
    return this.http.request(
      `/v1/networks/${encodeURIComponent(networkId)}`,
      "DELETE",
      undefined,
      (value) => parseResponse(ClosedManagedNetworkSchema, value),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** Reads typed admission feedback from an HTTP error's details, if present. */
  parseAdmissionLimit(details: unknown): AdmissionLimit | undefined {
    return AdmissionLimitSchema.safeParse(details).data;
  }
  /** Read-only feasibility. It does not reserve capacity or change a Ticket. */
  preview(request: AcquireRequest) {
    return this.http.request(
      "/v1/catalog/preview",
      "POST",
      AcquireRequestSchema.parse(request),
      (v) => parseResponse(ManagementSchemas.FeasibilitySchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** Resumable event notifications; a disconnect never changes server resource state. */
  watchEvents(
    after: string,
    signal: AbortSignal,
    onEvent: (event: import("@hitchlet/contracts").ResourceEvent) => void,
    onConnected: () => void = () => {},
  ) {
    return this.http.watchEvents(after, signal, onEvent, onConnected);
  }
}
export { ResourceNodeState } from "@hitchlet/contracts";
export type { ResourceNodeStatus } from "@hitchlet/contracts";
export type {
  EngineRetirement,
  EngineRetirementAction,
  MachineEngineInstance,
  MachineEngines,
} from "@hitchlet/contracts/admin";

export {
  parseHostEnrollmentOrigin,
  parseMachineDisplayName,
  parsePlugScanSubnets,
} from "./inventory.js";

export { deviceServicePort } from "@hitchlet/contracts/admin";
export type {
  DeviceSshEnrollment,
  DeviceSshEnrollmentResult,
  DeviceConnectionView,
  DeviceDialAddress,
} from "@hitchlet/contracts/admin";

export type {
  EnvironmentAcquireRequest,
  ExactAcquireRequest,
  CapabilityQuery,
} from "@hitchlet/contracts";
export {
  EnvironmentAcquireRequestSchema,
  ManagedNetworkReferenceSchema,
  ProjectServicesSchema,
} from "@hitchlet/contracts";

export type {
  ManagedNetworkSelection,
  ProjectService,
  ProjectDirectory,
  ManagedNetworkView,
} from "@hitchlet/contracts";
