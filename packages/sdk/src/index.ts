import { parseResponse } from "./response.js";
import {
  HealthResponseSchema,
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
  LegacyTicketClient,
  TicketCapabilityClient,
  TicketClient,
  TicketEvidenceClient,
} from "@hitchlet/contracts/public";
import type { HealthResponse } from "@hitchlet/contracts/health";
import {
  ComputeClientError,
  HttpTransport,
  queryString,
  type SdkOptions,
} from "./transport.js";
import { TicketCommands } from "./tickets.js";
import { ConsumerTickets } from "./consumer-tickets.js";
import { SessionCommands } from "./session.js";
import { AdminCommands } from "./admin.js";
import { ManagementSchemas } from "@hitchlet/contracts/admin";
import { AcquireRequestSchema, type AcquireRequest } from "@hitchlet/contracts";

export { ComputeClientError } from "./transport.js";
export {
  TicketCleanupProofSchema,
  ReadyTicketCleanupProofSchema,
  PreReadyTicketCleanupProofSchema,
  PreparedConsumerAcquireCommandSchema,
  PreparedConsumerEndCommandSchema,
} from "@hitchlet/contracts";
export { AdminCommands } from "./admin.js";
export { OperationFailureSchema } from "@hitchlet/contracts/admin";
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
  PortainerConnectionInput,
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
  readonly admin: AdminCommands;
  readonly session: Pick<SessionCommands, "create" | "me" | "logout">;
  readonly tickets: TicketClient;
  /** Operations on an environment already assigned to the consumer. */
  readonly ticketCapabilities: TicketCapabilityClient;
  /** Delivery and closure evidence for an integration that manages attached resources. */
  readonly ticketEvidence: TicketEvidenceClient;
  /** @deprecated Existing integrations only. New workflows use tickets. */
  readonly legacyTickets: LegacyTicketClient;
  readonly environments: {
    list(query?: EnvironmentListQuery): Promise<CursorPage<EnvironmentView>>;
    get(environmentId: Id): Promise<EnvironmentView>;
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
    this.admin = new AdminCommands(this.http);
    this.session = new SessionCommands(this.http);
    const lifecycle: TicketCommands = new TicketCommands(this.http);
    const consumer: ConsumerTickets = new ConsumerTickets(this.http);
    this.tickets = {
      acquire: consumer.acquire.bind(consumer),
      get: consumer.get.bind(consumer),
      end: consumer.end.bind(consumer),
      list: consumer.list.bind(consumer),
    };
    this.legacyTickets = lifecycle;
    this.ticketCapabilities = {
      getAccess: lifecycle.getAccess.bind(lifecycle),
      console: lifecycle.console.bind(lifecycle),
      mountVsCode: lifecycle.mountVsCode.bind(lifecycle),
      prepareConsoleCredentials:
        lifecycle.prepareConsoleCredentials.bind(lifecycle),
      getConsoleCredentials: lifecycle.getConsoleCredentials.bind(lifecycle),
    };
    this.ticketEvidence = {
      readyInventory: lifecycle.readyInventory.bind(lifecycle),
      cleanupProof: lifecycle.cleanupProof.bind(lifecycle),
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
