import type { AcquireRequest } from "@hitchlet/contracts";
import type {
  AcquireReceipt,
  AdmissionCommitCommand,
  AdmissionCommitOutcome,
} from "@hitchlet/ticket-admission";
import { StorageError } from "../../persistence/index.js";
import type { FoundationLeaseContracts } from "../../tickets/contract/foundation-lease-contracts.js";
import {
  TicketLifecycleEvent,
  type TicketLifecycleEvents,
} from "../../tickets/events/ticket-lifecycle-events.js";
import {
  object,
  parseJson,
  stable,
} from "../../tickets/storage/reservation-values.js";
import type { SQLiteTicketStore } from "@hitchlet/sqlite/tickets";
import { type TicketCandidateMatcher } from "../../scheduling/index.js";
import {
  RequestAdmission,
  type AcquireOptions,
  type AcquirePreview,
  type AcquireResult,
  prepareAdmission,
} from "@hitchlet/ticket-admission";

export type {
  AcquireOptions,
  AcquirePreview,
  AcquireResult,
} from "@hitchlet/ticket-admission";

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

type AcquireIdempotencyRow = NonNullable<
  Awaited<ReturnType<SQLiteTicketStore["idempotency"]>>
>;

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
  private readonly admission: RequestAdmission;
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
  ) {
    this.admission = new RequestAdmission({
      now: options.now,
      id: options.id,
      prepare: async (consumerId, request) => {
        return this.prepareAcquire(consumerId, request);
      },
      receipt: async (consumerId, key) => {
        const row = await this.store.idempotency(consumerId, key);
        return row ? this.acquireReceipt(row) : undefined;
      },
      reject: async (consumerId, key, requestHash, code, status, now) => {
        const row = await this.store.rejectAcquire(
          consumerId,
          key,
          requestHash,
          code,
          status,
          now,
        );
        return this.acquireReceipt(row);
      },
      candidates: async (prepared) => {
        const candidates = await this.matching.findCandidates(
          prepared.contract,
          prepared.versionId,
        );
        return Promise.all(
          candidates.map(async (candidate) => ({
            nodeId: String(candidate.node_id),
            decision: await this.matching.decide(
              candidate,
              prepared.contract,
              prepared.networkRevisionId,
              prepared.frozen,
              prepared.observedAtMs,
            ),
          })),
        );
      },
      commit: ({ command }) => this.commitPrepared(command),
      queued: (ticketId) =>
        options.events?.publish(TicketLifecycleEvent.Queued, ticketId),
    });
  }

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
    return this.admission.acquire(consumerId, key, input, options);
  }

  private async commitPrepared(
    command: AdmissionCommitCommand,
  ): Promise<AdmissionCommitOutcome> {
    const { consumerId, key, requestHash, ticketId } = command;
    const { prepared } = command;
    const {
      consumerVersion,
      maxQueued,
      quotaSnapshot,
      networkProfileId,
      denyRevisionId,
      storageGrants,
    } = prepared.commitFacts;
    const { contract, versionId } = prepared;
    const now = prepared.observedAtMs;
    const queued: Parameters<SQLiteTicketStore["createQueuedTicket"]>[0] = {
      ticketId,
      consumerId,
      versionId,
      networkRevisionId: prepared.networkRevisionId,
      networkProfileId,
      denyRevisionId,
      acceptedJson: stable(contract),
      requestHash,
      frozenJson: stable(command.frozenSelection),
      cpuMillis: contract.resources.request.cpuMillis,
      memoryMiB: contract.resources.request.memoryMiB,
      scratchMiB: contract.resources.request.scratchMiB,
      clientRef: contract.clientRef ?? null,
      now,
      queueDeadline: now + contract.lease.queueTimeoutSeconds * 1000,
      quotaJson: JSON.stringify(quotaSnapshot),
      consumerVersion,
      maxQueued,
      storageRows: storageGrants,
      storageGrantIds: storageGrants.map((selection) => selection.grantId),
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
    try {
      await this.store.createQueuedTicket(queued, issue);
      return { kind: "created", ticketId };
    } catch (error) {
      const won = await this.store.idempotency(consumerId, key);
      if (won) return { kind: "receipt", receipt: this.acquireReceipt(won) };
      if (
        error instanceof StorageError &&
        error.code === "STORAGE_CAS_FAILED"
      ) {
        const currentConsumer = await this.store.consumer(consumerId);
        if (!currentConsumer || currentConsumer.status !== "active")
          return { kind: "rejected", code: "not_found" };
      }
      const currentQueue = await this.store.queuedCount(consumerId);
      if (currentQueue && Number(currentQueue.count) >= maxQueued)
        return { kind: "rejected", code: "queue_limit_exceeded" };
      throw error;
    }
  }

  private acquireReceipt(row: AcquireIdempotencyRow): AcquireReceipt {
    const response =
      typeof row.safe_response_json === "string"
        ? object(parseJson(row.safe_response_json, "acquire response"))
        : {};
    return {
      requestHash: String(row.request_hash),
      ticketId: typeof row.ticket_id === "string" ? row.ticket_id : null,
      ...(typeof response.code === "string"
        ? { rejectedCode: response.code }
        : {}),
    };
  }

  /**
   * Normalizes an application and freezes its selected authorizations.
   * @param consumerId - The authenticated consumer.
   * @param request - The validated resource application.
   * @returns Request and policy snapshot used by the preview or acceptance transaction.
   */
  private prepareAcquire(consumerId: string, request: AcquireRequest) {
    return prepareAdmission(
      consumerId,
      request,
      {
        consumer: async (id) => {
          const row = await this.store.consumer(id);
          if (!row) return undefined;
          return {
            active: row.status === "active",
            authorization: parseJson(
              row.authorization_json,
              "consumer authorization",
            ),
            quota: parseJson(row.quota_json, "consumer quota"),
            version: Number(row.version),
          };
        },
        imageAlias: async (imageId, alias) => {
          const row = await this.store.imageAlias(imageId, alias);
          return row ? String(row.image_version_id) : undefined;
        },
        imageVersion: async (id) => {
          const row = await this.store.imageVersion(id);
          if (!row) return undefined;
          return {
            imageId: String(row.image_id),
            status: String(row.status),
            imageStatus: String(row.image_status),
            ownerConsumerId:
              typeof row.owner_consumer_id === "string"
                ? row.owner_consumer_id
                : null,
          };
        },
        networkRevision: async (profileId) => {
          const row = await this.store.networkRevision(profileId);
          if (!row?.id) return undefined;
          return {
            revisionId: String(row.id),
            policy: parseJson(row.policy_json, "network policy"),
          };
        },
        storageRevision: async (profileId) => {
          const row = await this.store.storageRevision(profileId);
          if (!row?.current_revision_id) return undefined;
          return {
            revisionId: String(row.current_revision_id),
            protocol: String(row.kind),
            configuration: parseJson(row.config_json, "storage configuration"),
            secretVersionRef:
              typeof row.secret_version_ref === "string"
                ? row.secret_version_ref
                : null,
          };
        },
        authorizedDirectory: async (versionId, nodeIds) => {
          const rows = await this.store.authorizedDirectory(versionId, nodeIds);
          return rows.map((row) => ({
            nodeId: String(row.id),
            machineId: String(row.machine_id),
            siteId: String(row.site_id),
            provider: String(row.backend_kind),
            architecture: String(row.architecture),
          }));
        },
        lifecyclePolicy: async (policyId) => {
          const row = await this.store.lifecyclePolicy(policyId);
          return typeof row?.id === "string" ? row.id : undefined;
        },
        networkDenyBaseline: async () => {
          const row = await this.store.networkDenyBaseline();
          if (!row?.id) return undefined;
          return {
            revisionId: String(row.id),
            rules: parseJson(
              row.management_deny_rules_json,
              "management deny rules",
            ),
          };
        },
      },
      {
        now: this.options.now,
        id: this.options.id,
        ...(this.options.queueTimeoutSeconds === undefined
          ? {}
          : { queueTimeoutSeconds: this.options.queueTimeoutSeconds }),
        ...(this.options.provisioningTimeoutSeconds === undefined
          ? {}
          : {
              provisioningTimeoutSeconds:
                this.options.provisioningTimeoutSeconds,
            }),
      },
    );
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
    return this.admission.preview(consumerId, input);
  }
}
