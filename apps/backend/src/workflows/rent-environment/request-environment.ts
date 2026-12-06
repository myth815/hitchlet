import {
  AcceptedAcquireRequestSchema,
  AcquireRequestSchema,
  type AcceptedAcquireRequest,
  type AcquireRequest,
} from "@hitchlet/contracts";
import {
  ApplicationError,
  AcquireRejectedError,
  conflict,
  notFound,
  queueLimitExceeded,
} from "../../common/application-error.js";
import { freezeNetworkGrant } from "../../network/index.js";
import { StorageError } from "../../persistence/index.js";
import {
  freezeStorageGrant,
  frozenStorageBindings,
  type StorageGrantSelection,
} from "../../storage/index.js";
import type { ReadRow as Row } from "../../persistence/read-projection.js";
import type { FoundationLeaseContracts } from "../../tickets/contract/foundation-lease-contracts.js";
import {
  normalizeAcquireRequest,
  NoMatchingEnvironmentError,
} from "../../tickets/domain/admission.js";
import {
  TicketLifecycleEvent,
  type TicketLifecycleEvents,
} from "../../tickets/events/ticket-lifecycle-events.js";
import {
  digest,
  nonNegativeInteger,
  object,
  parseJson,
  permits,
  positiveInteger,
  stable,
} from "../../tickets/storage/reservation-values.js";
import type { SQLiteTicketStore } from "../../tickets/storage/ticket-store.js";
import {
  availability,
  type TicketCandidateMatcher,
} from "../../scheduling/index.js";

type AcquireStore = Pick<
  SQLiteTicketStore,
  | "authorizedDirectory"
  | "consumer"
  | "createQueuedTicket"
  | "idempotency"
  | "imageAlias"
  | "imageVersion"
  | "lifecyclePolicy"
  | "networkDenyBaseline"
  | "networkRevision"
  | "queuedCount"
  | "rejectAcquire"
  | "storageRevision"
>;

/** Request-specific controls for the selected consumer contract. */
export interface AcquireOptions {
  /** Whether Hitchlet should automatically accept and renew eligible leases. */
  readonly automaticLease?: boolean;
  /** Whether the caller may recover an existing application without starting a new one. */
  readonly replayOnly?: boolean;
}

/** Accepted application receipt returned after an atomic write or replay. */
export interface AcquireResult {
  /** Original Ticket identifier. */
  readonly ticketId: string;
  /** Phase at acceptance. */
  readonly phase: "queued";
  /** Whether the original application was already recorded. */
  readonly replayed: boolean;
}

/** Eligibility snapshot with no claim reserved. */
export interface AcquirePreview {
  readonly observedAtMs: number;
  readonly capacityGuaranteed: false;
  readonly availability: ReturnType<typeof availability>;
  readonly eligibleNodeIds: string[];
  readonly reasons: string[];
}

interface PreparedAcquire {
  readonly consumer: Row;
  readonly consumerVersion: number;
  readonly maxQueued: number;
  readonly versionId: string;
  readonly network: Row;
  readonly deny: Row;
  readonly contract: ReturnType<typeof AcceptedAcquireRequestSchema.parse>;
  readonly frozen: Record<string, unknown>;
  readonly storageRows: StorageGrantSelection[];
  readonly now: number;
}

/** Request policy and optional notification sink. */
interface RequestEnvironmentOptions {
  readonly now: () => number;
  readonly id: () => string;
  readonly queueTimeoutSeconds: number | undefined;
  readonly provisioningTimeoutSeconds: number | undefined;
  readonly events: Pick<TicketLifecycleEvents, "publish"> | undefined;
}

/** Validates and records the application; placement remains a separate decision. */
export class RequestEnvironment {
  /**
   * Connects application handling to its stores, matching policy and contract ledger.
   * @param store - Application lookups and original receipt boundary.
   * @param contracts - Foundation contract issuance in that same transaction.
   * @param matching - Candidate matching shared with the scheduler.
   * @param options - Request clock, IDs, defaults and notifications.
   */
  public constructor(
    private readonly store: AcquireStore,
    private readonly contracts: Pick<FoundationLeaseContracts, "issue">,
    private readonly matching: Pick<
      TicketCandidateMatcher,
      "findCandidates" | "decide"
    >,
    private readonly options: RequestEnvironmentOptions,
  ) {}

  /**
   * Accepts or replays a consumer application.
   * @param consumerId - The authenticated consumer.
   * @param key - The caller's idempotency key.
   * @param input - Submitted resource requirements and preferences.
   * @param options - Contract and replay controls for this request.
   * @returns The original queued Ticket receipt.
   */
  public async acquire(
    consumerId: string,
    key: string,
    input: unknown,
    options: AcquireOptions = {},
  ): Promise<AcquireResult> {
    if (!key || key.length > 200)
      throw new RangeError("Invalid idempotency key");
    const request = AcquireRequestSchema.parse(
      input,
    ) as unknown as AcquireRequest;
    const automaticLease = options.automaticLease === true;
    const hash = digest(
      stable(automaticLease ? { request, automaticLease } : request),
    );
    if (options.replayOnly) {
      const recorded = await this.store.idempotency(consumerId, key);
      if (!recorded) throw new ApplicationError("invalid_request");
      return this.replay(recorded, hash);
    }
    let result: AcquireResult;
    try {
      result = await this.acquireChecked(
        consumerId,
        key,
        request,
        hash,
        automaticLease,
      );
    } catch (error) {
      if (error instanceof AcquireRejectedError) throw error;
      const code =
        error instanceof RangeError
          ? "invalid_request"
          : error instanceof ApplicationError &&
              [
                "invalid_request",
                "environment_unsupported",
                "not_found",
                "queue_limit_exceeded",
              ].includes(error.code)
            ? (error.code as
                | "invalid_request"
                | "environment_unsupported"
                | "not_found"
                | "queue_limit_exceeded")
            : undefined;
      if (!code) throw error;
      const status =
        code === "not_found"
          ? 404
          : code === "queue_limit_exceeded"
            ? 429
            : 422;
      return this.replay(
        await this.store.rejectAcquire(
          consumerId,
          key,
          hash,
          code,
          status,
          this.options.now(),
        ),
        hash,
        error instanceof RangeError ? error.message : undefined,
      );
    }
    if (automaticLease && !result.replayed) {
      this.options.events?.publish(
        TicketLifecycleEvent.Queued,
        result.ticketId,
      );
    }
    return result;
  }

  /**
   * Checks an application and records its original Ticket and request receipt together.
   * @param consumerId - The authenticated consumer.
   * @param key - The caller's idempotency key.
   * @param request - The validated resource application.
   * @param hash - The input identity computed before looking up mutable selectors.
   * @param automaticLease - Whether Hitchlet owns the Ticket's lease lifecycle.
   * @returns The queued Ticket or its existing receipt.
   */
  private async acquireChecked(
    consumerId: string,
    key: string,
    request: AcquireRequest,
    hash: string,
    automaticLease: boolean,
  ): Promise<AcquireResult> {
    const existing = await this.store.idempotency(consumerId, key);
    if (existing) return this.replay(existing, hash);
    if ((request.resources.accelerators?.length ?? 0) > 0)
      throw new RangeError("Accelerator requests are not supported");

    const {
      consumer,
      consumerVersion,
      maxQueued,
      versionId,
      network,
      deny,
      contract,
      frozen,
      storageRows,
      now,
    } = await this.prepareAcquire(consumerId, request);
    const candidates: Row[] = await this.matching.findCandidates(
      contract,
      versionId,
    );
    let environmentSupported = false;
    for (const candidate of candidates) {
      const decision = await this.matching.decide(
        candidate,
        contract,
        String(network.id),
        frozen,
        now,
      );
      environmentSupported ||= decision.environmentMatches;
    }
    if (!environmentSupported)
      throw new ApplicationError("environment_unsupported");
    const ticketId = this.options.id();
    try {
      const queued: Parameters<SQLiteTicketStore["createQueuedTicket"]>[0] = {
        ticketId,
        consumerId,
        versionId,
        networkRevisionId: String(network.id),
        networkProfileId: request.networkProfileId,
        denyRevisionId: String(deny.id),
        acceptedJson: stable(contract),
        requestHash: hash,
        frozenJson: stable(
          automaticLease
            ? {
                ...frozen,
                automaticLease,
                ...(request.lease?.maximumLifetimeSeconds !== undefined &&
                contract.lease.maximumLifetimeSeconds >
                  contract.lease.requestedSeconds
                  ? {
                      automaticLeaseHorizonSeconds:
                        contract.lease.maximumLifetimeSeconds,
                    }
                  : {}),
              }
            : frozen,
        ),
        cpuMillis: contract.resources.request.cpuMillis,
        memoryMiB: contract.resources.request.memoryMiB,
        scratchMiB: contract.resources.request.scratchMiB,
        clientRef: contract.clientRef ?? null,
        now,
        queueDeadline: now + contract.lease.queueTimeoutSeconds * 1000,
        quotaJson: String(consumer.quota_json),
        consumerVersion,
        maxQueued,
        storageRows,
        storageGrantIds: storageRows.map((s) => s.grantId),
        key,
      };
      const issue: NonNullable<
        Parameters<SQLiteTicketStore["createQueuedTicket"]>[1]
      > = this.contracts.issue.bind(
        this.contracts,
        {
          ticketId,
          cpuMillis: queued.cpuMillis,
          memoryMiB: queued.memoryMiB,
          scratchMiB: queued.scratchMiB,
        },
        consumerId,
      );
      await this.store.createQueuedTicket(queued, issue);
      return { ticketId, phase: "queued", replayed: false };
    } catch (error) {
      const won = await this.store.idempotency(consumerId, key);
      if (won) return this.replay(won, hash);
      if (
        error instanceof StorageError &&
        error.code === "STORAGE_CAS_FAILED"
      ) {
        const currentConsumer = await this.store.consumer(consumerId);
        if (!currentConsumer || currentConsumer.status !== "active")
          throw notFound();
      }
      const queued = await this.store.queuedCount(consumerId);
      if (queued && Number(queued.count) >= maxQueued)
        throw queueLimitExceeded();
      throw error;
    }
  }

  /**
   * Normalizes an application and freezes its selected authorizations.
   * @param consumerId - The authenticated consumer.
   * @param request - The validated resource application.
   * @returns Request and policy snapshot used by the preview or acceptance transaction.
   */
  private async prepareAcquire(
    consumerId: string,
    request: AcquireRequest,
  ): Promise<PreparedAcquire> {
    const consumer = await this.store.consumer(consumerId);
    if (!consumer || consumer.status !== "active") throw notFound();
    const auth = object(
      parseJson(consumer.authorization_json, "consumer authorization"),
    );
    const quota = object(parseJson(consumer.quota_json, "consumer quota"));
    const maxResources = object(quota.maxResources);
    for (const key of ["cpuMillis", "memoryMiB"] as const)
      positiveInteger(maxResources[key], `maxResources.${key}`);
    nonNegativeInteger(maxResources.scratchMiB, "maxResources.scratchMiB");
    const image = request.image;
    let versionId: string;
    if ("versionId" in image) versionId = image.versionId;
    else {
      if (!permits(auth.imageIds, image.imageId))
        throw new RangeError("Image is not authorized");
      const alias = await this.store.imageAlias(image.imageId, image.alias);
      if (!alias) throw new RangeError("Image alias is not published");
      versionId = String(alias.image_version_id);
    }
    const imageRow = await this.store.imageVersion(versionId);
    if (
      !imageRow ||
      imageRow.status !== "published" ||
      imageRow.image_status !== "active" ||
      !permits(auth.imageIds, imageRow.image_id) ||
      (imageRow.owner_consumer_id && imageRow.owner_consumer_id !== consumerId)
    )
      throw new RangeError("Image version is unavailable or unauthorized");
    const networkId = request.networkProfileId;
    if (!permits(auth.networkProfileIds, networkId))
      throw new RangeError("Network profile is not authorized");
    const network = await this.store.networkRevision(networkId);
    if (!network?.id) throw new RangeError("Network profile is unavailable");
    const storageRows: StorageGrantSelection[] = [];
    for (const item of request.storage ?? []) {
      if (!permits(auth.storageProfileIds, item.storageProfileId))
        throw new RangeError("Storage profile is not authorized");
      const revision: Row | undefined = await this.store.storageRevision(
        item.storageProfileId,
      );
      storageRows.push(freezeStorageGrant(item, revision, this.options.id));
    }
    const maxQueued = nonNegativeInteger(
      quota.maxQueuedTickets,
      "maxQueuedTickets",
    );
    const consumerVersion = positiveInteger(
      Number(consumer.version),
      "consumer.version",
    );
    const maxTtl = positiveInteger(
      quota.maxLeaseTtlSeconds,
      "maxLeaseTtlSeconds",
    );
    const nodeScope =
      auth.nodeIds === "all" ? undefined : list(auth.nodeIds, []);
    if (nodeScope && !nodeScope.length)
      throw new RangeError("Consumer has no authorized nodes");
    const directory = await this.store.authorizedDirectory(
      versionId,
      nodeScope,
    );
    const authorizedNodes = [...new Set(directory.map((r) => String(r.id)))];
    const authorizedMachines = [
      ...new Set(directory.map((r) => String(r.machine_id))),
    ];
    const authorizedSites = [
      ...new Set(directory.map((r) => String(r.site_id))),
    ];
    const authorizedProviders = [
      ...new Set(directory.map((r) => String(r.backend_kind))),
    ];
    const authorizedArchitectures = [
      ...new Set(directory.map((r) => String(r.architecture))),
    ];
    if (!authorizedNodes.length)
      throw new RangeError("No authorized node can run this image version");
    const explicitPolicy =
      request.lease?.expiryPolicyId ??
      (typeof quota.defaultExpiryPolicyId === "string"
        ? quota.defaultExpiryPolicyId
        : undefined);
    const lifecycle = await this.store.lifecyclePolicy(explicitPolicy);
    if (!lifecycle || typeof lifecycle.id !== "string")
      throw new Error("No lifecycle expiry policy is configured");
    const now = this.options.now();
    let accepted: AcceptedAcquireRequest;
    try {
      accepted = normalizeAcquireRequest(request, {
        resolvedImageVersionId: versionId,
        authorizedArchitectures: authorizedArchitectures as (
          | "amd64"
          | "arm64"
        )[],
        authorizedProviders,
        authorizedSiteIds: authorizedSites,
        authorizedMachineIds: authorizedMachines,
        authorizedNodeIds: authorizedNodes,
        resourceMaximums: {
          cpuMillis: Number(maxResources.cpuMillis),
          memoryMiB: Number(maxResources.memoryMiB),
          scratchMiB: Number(maxResources.scratchMiB),
        },
        maximumTtlSeconds: maxTtl,
        maximumLifetimeSeconds: positiveInteger(
          quota.maxLifetimeSeconds,
          "maxLifetimeSeconds",
        ),
        ...(this.options.queueTimeoutSeconds === undefined
          ? {}
          : { queueTimeoutSeconds: this.options.queueTimeoutSeconds }),
        ...(this.options.provisioningTimeoutSeconds === undefined
          ? {}
          : {
              provisioningTimeoutSeconds:
                this.options.provisioningTimeoutSeconds,
            }),
        defaultExpiryPolicyId: String(lifecycle.id),
      });
    } catch (error) {
      if (error instanceof NoMatchingEnvironmentError)
        throw new ApplicationError("environment_unsupported");
      throw error;
    }

    const contract = AcceptedAcquireRequestSchema.parse({
      ...accepted,
      storage: request.storage ?? [],
    });
    const deny = await this.store.networkDenyBaseline();
    if (!deny?.id)
      throw new Error("No platform network deny baseline is configured");
    const frozen = {
      selectionHash: digest(
        stable({
          accepted: contract,
          networkProfileRevisionId: network.id,
          storage: storageRows.map((s) => s.revisionId),
        }),
      ),
      acceptedAt: new Date(now).toISOString(),
      storage: frozenStorageBindings(storageRows),
      network: freezeNetworkGrant({
        kind: contract.kind,
        networkRevisionId: String(network.id),
        policyJson: network.policy_json,
        denyRevisionId: String(deny.id),
        denyRulesJson: deny.management_deny_rules_json,
        nextGrantId: this.options.id,
      }),
    };
    return {
      consumer,
      consumerVersion,
      maxQueued,
      versionId,
      network,
      deny,
      contract,
      frozen,
      storageRows,
      now,
    };
  }
  /**
   * Previews eligibility without creating a Ticket or allocating capacity.
   * @param consumerId - The authenticated consumer.
   * @param input - Resource application to validate.
   * @returns Advisory eligibility and any scheduling reasons.
   * @remarks Actual reservations still recheck quota, capacity and versions in the write transaction.
   */
  public async preview(
    consumerId: string,
    input: unknown,
  ): Promise<AcquirePreview> {
    const request = AcquireRequestSchema.parse(
      input,
    ) as unknown as AcquireRequest;
    if ((request.resources.accelerators?.length ?? 0) > 0)
      throw new RangeError("Accelerator requests are not supported");
    const { contract, frozen, versionId, network, now } =
      await this.prepareAcquire(consumerId, request);
    const candidates: Row[] = await this.matching.findCandidates(
      contract,
      versionId,
    );
    const eligibleNodeIds: string[] = [];
    let environmentMatches = false;
    const reasonCodes = new Set<string>();
    for (const candidate of candidates) {
      const decision = await this.matching.decide(
        candidate,
        contract,
        String(network.id),
        frozen,
        now,
      );
      environmentMatches ||= decision.environmentMatches;
      if (decision.reasonCodes.length === 0)
        eligibleNodeIds.push(String(candidate.node_id));
      else decision.reasonCodes.forEach((code) => reasonCodes.add(code));
    }
    return {
      observedAtMs: now,
      capacityGuaranteed: false as const,
      availability: availability(
        environmentMatches,
        eligibleNodeIds.length > 0,
      ),
      eligibleNodeIds: [...new Set(eligibleNodeIds)],
      reasons: [
        ...(eligibleNodeIds.length
          ? []
          : reasonCodes.size
            ? [...reasonCodes]
            : ["no_matching_nodes"]),
        "Eligibility snapshot only; live aggregate quota and capacity are checked atomically when reserving. No capacity is reserved.",
      ],
    };
  }
  /**
   * Replays only the same application using its durable receipt.
   * @param row - Stored idempotency record.
   * @param hash - Request identity being replayed.
   * @param rejectionMessage - Optional original input diagnostic.
   * @returns The original queued Ticket for an already accepted request.
   */
  private replay(
    row: Row,
    hash: string,
    rejectionMessage?: string,
  ): AcquireResult {
    if (row.request_hash !== hash) throw conflict("idempotency_key_reused");
    if (typeof row.ticket_id !== "string") {
      const receipt =
        typeof row.safe_response_json === "string"
          ? JSON.parse(row.safe_response_json)
          : null;
      if (
        receipt?.operationOutcome === "rejected" &&
        [
          "invalid_request",
          "environment_unsupported",
          "not_found",
          "queue_limit_exceeded",
        ].includes(receipt.code)
      )
        throw new AcquireRejectedError(receipt.code, rejectionMessage);
      throw new Error("Idempotent response is incomplete");
    }
    return { ticketId: row.ticket_id, phase: "queued", replayed: true };
  }
}

/**
 * Reads a stored node scope without changing its original explicit selection.
 * @param scope - Node permission from the persisted authorization.
 * @param fallback - Scope to copy if the stored value is not a list.
 * @returns The selected node IDs.
 */
function list<T extends string>(scope: unknown, fallback: readonly T[]): T[] {
  return Array.isArray(scope) ? (scope as T[]) : [...fallback];
}
