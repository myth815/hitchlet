import type { z } from "zod";
import type { ManagementDenyUpdate } from "./admin.js";
import type {
  AdmissionUpdate,
  AuthorizedCatalog,
  ConsumerInput,
  ConsumerUpdate,
  ConsumerView,
  IssuedCredentialSchema,
  LifecyclePolicyViewSchema,
  ManagementEventSchema,
  ManagementOperationSchema,
  ManagementOverviewSchema,
  ManagementTicketQuery,
  VersionReceiptSchema,
} from "./management.js";

/** Full-admin reads intentionally omit additional grant restrictions. */
export type ManagementReadScope = ConsumerInput["authorization"] | null;

/** Current published artifact facts used to build the consumer catalog. */
export type CatalogArtifactFacts = Omit<
  AuthorizedCatalog["versions"][number],
  "architectures" | "platforms"
> & {
  readonly ownerConsumerId: string | null;
  readonly platform: AuthorizedCatalog["versions"][number]["platforms"][number];
};

/** Current node fields with the raw observation time for the Capacity policy. */
export type CatalogNodeFacts = Omit<
  AuthorizedCatalog["nodes"][number],
  "health"
> & {
  readonly observedAtMs: number | null;
  readonly observedHealth: string;
};

/** Persisted operation facts before Execution supplies its retry decision. */
export type ManagementOperationFacts = Omit<
  z.infer<typeof ManagementOperationSchema>,
  "retryable"
> & { readonly executionMode: unknown };

/** Scoped aggregate facts used by the management overview. */
export interface ManagementOverviewFacts {
  readonly phases: readonly {
    readonly phase: string;
    readonly count: number;
    readonly cleanupBlocked: number;
  }[];
  readonly unknownOperations: number;
  readonly initialization: z.infer<
    typeof ManagementOverviewSchema
  >["initialization"];
}

/** Current immutable baseline used to decide whether a deny update narrows access. */
export interface ManagementDenyBaseline {
  readonly revision: number;
  readonly rules: readonly ManagementDenyUpdate["rules"][number][];
}

/** Authorized proposed revision, committed by the adapter under one write lock. */
export interface ManagementDenyChange {
  readonly input: ManagementDenyUpdate;
  readonly previousRevision: number;
  readonly tightening: boolean;
  readonly actor: string;
  readonly requestId: string;
}

/** Named management read facts and grants, independent of the persistence engine. */
export interface ManagementReadStore {
  scope(consumerId: string): Promise<{
    readonly authorization: ConsumerInput["authorization"];
    readonly quota: ConsumerInput["quota"];
  }>;
  versions(): Promise<readonly CatalogArtifactFacts[]>;
  networkProfiles(): Promise<readonly AuthorizedCatalog["networks"][number][]>;
  storageProfiles(): Promise<readonly AuthorizedCatalog["storage"][number][]>;
  nodes(): Promise<readonly CatalogNodeFacts[]>;
  machinePower(): Promise<
    readonly { readonly id: string; readonly observedPower: string }[]
  >;
  visibleTicket(ticketId: string, scope: ManagementReadScope): Promise<boolean>;
  ticketIds(
    scope: ManagementReadScope,
    query: ManagementTicketQuery & { limit: number },
  ): Promise<readonly string[]>;
  operations(
    scope: ManagementReadScope,
    ticketId: string | undefined,
    limit: number,
  ): Promise<readonly ManagementOperationFacts[]>;
  operation(
    scope: ManagementReadScope,
    id: string,
  ): Promise<ManagementOperationFacts | undefined>;
  overviewCounts(
    scope: ManagementReadScope,
    consumerId: string,
  ): Promise<ManagementOverviewFacts>;
  artifactImageId(artifactId: string): Promise<string | undefined>;
  events(
    ticketId: string,
  ): Promise<readonly z.infer<typeof ManagementEventSchema>[]>;
  /**
   * Reads deny rules for the expected current revision.
   * @param revisionId - Platform revision expected by the caller.
   * @returns The immutable current revision and its rules.
   * @throws A version conflict when the expected revision is stale.
   */
  managementDenyBaseline(revisionId: string): Promise<ManagementDenyBaseline>;
}

/** Management changes preserving version, audit and authorization preconditions. */
export interface ManagementWriteStore {
  consumers(): Promise<readonly ConsumerView[]>;
  saveConsumer(
    input: ConsumerInput | ConsumerUpdate,
    actor: string,
    requestId: string,
    id?: string,
  ): Promise<ConsumerView>;
  policies(): Promise<readonly z.infer<typeof LifecyclePolicyViewSchema>[]>;
  savePolicy(
    name: string,
    actor: string,
    requestId: string,
    id?: string,
    expected?: number,
  ): Promise<z.infer<typeof LifecyclePolicyViewSchema>>;
  issueCredential(
    consumerId: string,
    actor: string,
    requestId: string,
    key?: string,
  ): Promise<z.infer<typeof IssuedCredentialSchema>>;
  admission(
    kind: "nodes" | "machines",
    id: string,
    input: AdmissionUpdate,
    actor: string,
    requestId: string,
  ): Promise<z.infer<typeof VersionReceiptSchema>>;
  retire(
    id: string,
    expected: number,
    reason: string,
    actor: string,
    requestId: string,
  ): Promise<z.infer<typeof VersionReceiptSchema>>;
  commitNetworkDeny(change: ManagementDenyChange): Promise<void>;
}
