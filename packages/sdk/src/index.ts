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
import {
  HealthResponseSchema,
  DockerInspectionSchema,
  type DockerInspection,
  EnvironmentListQuerySchema,
  EnvironmentPageSchema,
  EnvironmentViewSchema,
  ImageSummaryPageSchema,
  ImageVersionViewSchema,
  PageQuerySchema,
} from "@hitchlet/contracts";
import type {
  ComputeClient,
  CursorPage,
  EnvironmentListQuery,
  EnvironmentView,
  ImageSummary,
  ImageVersionView,
  Id,
  PageQuery,
  TicketCapabilityClient,
  TicketClient,
  TicketDelegationClient,
  TicketEvidenceClient,
} from "@hitchlet/contracts/public";
import type { HealthResponse } from "@hitchlet/contracts/health";
import {
  ComputeClientError,
  HttpTransport,
  queryString,
  type SdkOptions,
} from "./transport.js";
import { TicketCapabilities } from "./tickets.js";
import { ConsumerTickets } from "./consumer-tickets.js";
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
import { AcquireRequestSchema, type AcquireRequest } from "@hitchlet/contracts";
import {
  AdmissionLimitSchema,
  type AdmissionLimit,
} from "@hitchlet/contracts/application-errors";

export { ComputeClientError } from "./transport.js";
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
/** @deprecated Use ComputeClientError; retained as an alias for the original health-only SDK. */
export { ComputeClientError as HitchletApiError } from "./transport.js";
export type {
  RecoveryReference,
  SdkAuth,
  SdkOptions,
  SdkRuntime,
} from "./transport.js";
export type * from "@hitchlet/contracts/public";

function validateRequest<T>(
  schema: { parse(value: unknown): T },
  value: unknown,
): T {
  try {
    return schema.parse(value);
  } catch (error) {
    throw new ComputeClientError({
      code: "INVALID_REQUEST",
      message: "The request does not match the public contract.",
      cause: error,
    });
  }
}

/** Consumer SDK entry point. Authentication is injected and never persisted by the SDK. */
export class HitchletClient implements ComputeClient {
  readonly leaseMonitoring: LeaseMonitoringClient;
  readonly remote: RemoteClient;
  readonly systemProfiles: SystemProfilesClient;
  readonly admin: AdminCommands;
  readonly artifactSources: ArtifactSourceCommands;
  readonly session: Pick<SessionCommands, "create" | "me" | "logout">;
  readonly tickets: TicketClient;
  /** Operations on an environment already assigned to the consumer. */
  readonly ticketCapabilities: TicketCapabilityClient;
  /** Delivery and closure evidence for an integration that manages attached resources. */
  readonly ticketEvidence: TicketEvidenceClient;
  /** Child grants issued by a Ticket holder. */
  readonly ticketDelegations: TicketDelegationClient;
  readonly environments: {
    list(query?: EnvironmentListQuery): Promise<CursorPage<EnvironmentView>>;
    get(environmentId: Id): Promise<EnvironmentView>;
    inspectDocker(environmentId: Id): Promise<DockerInspection>;
  };
  readonly images: {
    list(query?: PageQuery): Promise<{
      readonly items: readonly ImageSummary[];
      readonly nextCursor: string | null;
    }>;
    getVersion(versionId: Id): Promise<ImageVersionView>;
  };
  private readonly http: HttpTransport;
  private readonly options: SdkOptions;

  /**
   * Construct against an API base URL. Passing a fetch function in the second position
   * preserves the original health-client constructor; pass SdkOptions for auth/runtime hooks.
   */
  constructor(
    baseUrl: string,
    optionsOrFetch: SdkOptions | typeof fetch = {},
    legacyOptions: Omit<SdkOptions, "fetch"> = {},
  ) {
    const options: SdkOptions =
      typeof optionsOrFetch === "function"
        ? { ...legacyOptions, fetch: optionsOrFetch }
        : optionsOrFetch;
    this.options = options;
    this.http = new HttpTransport(baseUrl, options);
    this.leaseMonitoring = new LeaseMonitoringClient(this.http);
    this.remote = new RemoteClient(this.http);
    this.systemProfiles = new SystemProfilesClient(this.http);
    this.admin = new AdminCommands(this.http);
    this.artifactSources = new ArtifactSourceCommands(this.http);
    this.session = new SessionCommands(this.http);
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
    this.environments = {
      list: async (query = {}) =>
        this.http.request(
          `/v1/environments${queryString(validateRequest(EnvironmentListQuerySchema, query))}`,
          "GET",
          undefined,
          (value) => parseResponse(EnvironmentPageSchema, value),
        ),
      get: async (environmentId) =>
        this.http.request(
          `/v1/environments/${encodeURIComponent(environmentId)}`,
          "GET",
          undefined,
          (value) => parseResponse(EnvironmentViewSchema, value),
        ),
      inspectDocker: (environmentId) =>
        this.http.request(
          `/v1/environments/${encodeURIComponent(environmentId)}/docker`,
          "GET",
          undefined,
          (value) => parseResponse(DockerInspectionSchema, value),
        ),
    };
    this.images = {
      list: async (query = {}) => {
        const parsed = validateRequest(PageQuerySchema, query);
        const params = new URLSearchParams();
        if (parsed.cursor !== undefined) params.set("cursor", parsed.cursor);
        if (parsed.limit !== undefined)
          params.set("limit", String(parsed.limit));
        const suffix = params.size ? `?${params.toString()}` : "";
        return this.http.request(
          `/v1/images${suffix}`,
          "GET",
          undefined,
          (value) => parseResponse(ImageSummaryPageSchema, value),
        );
      },
      getVersion: (versionId) =>
        this.http.request(
          `/v1/image-versions/${encodeURIComponent(versionId)}`,
          "GET",
          undefined,
          (value) => parseResponse(ImageVersionViewSchema, value),
        ),
    };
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
    return this.http.request("/v1/catalog", "GET", undefined, (v) =>
      parseResponse(ManagementSchemas.AuthorizedCatalogSchema, v),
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
