import { validAttestedCapability } from "../domain/attested-capability.js";
import { admissionOpen } from "./maintenance.js";
import {
  FoundationLeaseContracts,
  LeaseContractEvidenceKind,
} from "./foundation-lease-contracts.js";
import { createHash, randomUUID } from "node:crypto";
import {
  AcquireRequestSchema,
  AcceptedAcquireRequestSchema,
  type AcceptedAcquireRequest,
  type AcquireRequest,
  type TerminalReason,
} from "@hitchlet/contracts";
import {
  normalizeAcquireRequest,
  NoMatchingEnvironmentError,
} from "../domain/admission.js";
import { supportsNodeSshRecipe } from "../domain/docker-recipe.js";
import {
  supportsContainerEntrypoint,
  networkDestinationSchema,
  containerGroupFromRequirements,
} from "@hitchlet/contracts/internal";
import {
  leaseDeadline,
  terminalReasonFor,
  type TicketPhase,
} from "../domain/ticket.js";
import { StorageError, type Storage } from "../storage/index.js";
import {
  SQLiteTicketStore,
  type ReservationWrite,
} from "../storage/ticket-store.js";
import type { TerminationContext } from "../storage/termination-context.js";
import type { ExecutionSelection } from "../providers/execution-dispatcher.js";
import {
  executionEnabled,
  environmentContractReason,
} from "../providers/execution-registry.js";
import {
  ApplicationError,
  AcquireRejectedError,
  conflict,
  notFound,
  preconditionFailed,
  queueLimitExceeded,
} from "./errors.js";

type Row = Record<string, string | number | bigint | null>;
export interface TicketServiceOptions {
  readonly storage: Storage;
  readonly installationId?: string;
  readonly controllerEpoch?: number;
  readonly now?: () => number;
  readonly id?: () => string;
  readonly queueTimeoutSeconds?: number;
  readonly provisioningTimeoutSeconds?: number;
  /** Limits only new reservations; existing operations keep their frozen backend. */
  readonly enabledExecutionMode?: ExecutionSelection;
}
export interface AcquireResult {
  readonly ticketId: string;
  readonly phase: "queued";
  readonly replayed: boolean;
}

/** SQLite-backed admission, deterministic v1 reservation, and one-time contract binding. */
export class TicketService {
  private readonly now: () => number;
  private readonly store: SQLiteTicketStore;
  /** Contract commands that share the physical reservation transaction. */
  private readonly contracts: FoundationLeaseContracts;
  private readonly id: () => string;
  constructor(private readonly options: TicketServiceOptions) {
    this.now = options.now ?? Date.now;
    this.store = new SQLiteTicketStore(options.storage);
    this.contracts = new FoundationLeaseContracts(options.storage, this.now);
    this.id = options.id ?? randomUUID;
  }

  async acquire(
    consumerId: string,
    key: string,
    input: unknown,
  ): Promise<AcquireResult> {
    if (!key || key.length > 200)
      throw new RangeError("Invalid idempotency key");
    const request = AcquireRequestSchema.parse(
      input,
    ) as unknown as AcquireRequest;
    const hash = digest(stable(request));
    try {
      return await this.acquireChecked(consumerId, key, request, hash);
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
          this.now(),
        ),
        hash,
        error instanceof RangeError ? error.message : undefined,
      );
    }
  }
  private async acquireChecked(
    consumerId: string,
    key: string,
    request: AcquireRequest,
    hash: string,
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
    const candidates = await this.store.schedulingCandidates({
      imageVersion: versionId,
      providers: contract.allowedProviders,
      siteIds: contract.siteIds,
      nodeIds: contract.allowedNodeIds ?? [],
      machineIds: contract.allowedMachineIds ?? [],
      kind: contract.kind,
      architectures: contract.allowedArchitectures,
      ...(contract.guestOs ? { guestOs: contract.guestOs } : {}),
    });
    let environmentSupported = false;
    for (const candidate of candidates) {
      const decision = await this.candidateDecision(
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
    const ticketId = this.id();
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
        frozenJson: stable(frozen),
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

  /** Same normalization and frozen-profile authorization as acquisition, without any durable Ticket or Claim. */
  private async prepareAcquire(consumerId: string, request: AcquireRequest) {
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
    const storageRows: {
      grantId: string;
      profileId: string;
      revisionId: string;
      path: string;
      mount: string;
      mode: string;
      root: string;
      protocol: string;
      secretRef: string | null;
    }[] = [];
    for (const item of request.storage ?? []) {
      if (!permits(auth.storageProfileIds, item.storageProfileId))
        throw new RangeError("Storage profile is not authorized");
      const p = await this.store.storageRevision(item.storageProfileId);
      if (!p?.current_revision_id || typeof p.config_json !== "string")
        throw new RangeError("Storage profile is unavailable");
      const config = object(
        parseJson(p.config_json, "storage revision config"),
      );
      const root = typeof config.sourceRef === "string" ? config.sourceRef : "";
      const allowedModes = stringList(config.allowedModes);
      const allowedSubpaths = stringList(config.allowedSubpaths);
      if (!root)
        throw new Error("Storage profile source configuration is unavailable");
      if (
        !allowedModes.includes(item.mode) ||
        (item.authorizedSubpath === "." &&
          (p.kind !== "smb" || !allowedSubpaths.includes("."))) ||
        !allowedSubpaths.some(
          (prefix) =>
            item.authorizedSubpath === prefix ||
            item.authorizedSubpath.startsWith(`${prefix.replace(/\/$/, "")}/`),
        )
      )
        throw new RangeError(
          "Storage request exceeds the frozen profile authorization",
        );
      storageRows.push({
        grantId: this.id(),
        profileId: item.storageProfileId,
        revisionId: String(p.current_revision_id),
        path: item.authorizedSubpath,
        mount: item.mountPath,
        mode: item.mode,
        root,
        protocol: String(p.kind),
        secretRef:
          typeof p.secret_version_ref === "string"
            ? p.secret_version_ref
            : null,
      });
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
    const now = this.now();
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
    const networkPolicy = object(
      parseJson(network.policy_json, "network policy"),
    );
    if (
      contract.kind === "vm" &&
      networkPolicy.tartMode !== undefined &&
      networkPolicy.tartMode !== "trusted_nat" &&
      networkPolicy.tartMode !== "isolated"
    )
      throw new RangeError("Invalid Tart network mode");
    const trustedNat =
      contract.kind === "vm" && networkPolicy.tartMode !== "isolated";
    const dockerBridge =
      contract.kind === "container" && networkPolicy.dockerMode === "bridge";
    const unfiltered = trustedNat || dockerBridge;
    const declaredEgress = parseDestinations(networkPolicy.allowedEgress);
    if (
      contract.kind === "vm" &&
      declaredEgress.some((r) => r.destinationScope === "host")
    )
      throw new ApplicationError("environment_unsupported");
    const allowedEgress = unfiltered ? [] : declaredEgress;
    const allowedIngressSourceCidrs = unfiltered
      ? []
      : stringListRequired(
          networkPolicy.allowedIngressSourceCidrs,
          "network allowed ingress source CIDRs",
        );
    if (
      networkPolicy.ipv6 !== "disabled" &&
      networkPolicy.ipv6 !== "verified_equivalent"
    )
      throw new Error("Invalid network IPv6 policy");
    const frozen = {
      selectionHash: digest(
        stable({
          accepted: contract,
          networkProfileRevisionId: network.id,
          storage: storageRows.map((s) => s.revisionId),
        }),
      ),
      acceptedAt: new Date(now).toISOString(),
      storage: storageRows.map((s) => ({
        grantId: s.grantId,
        grantRevision: 1,
        storageProfileRevisionId: s.revisionId,
        protocol: s.protocol,
        authorizedSubpath: s.path,
        mountPath: s.mount,
        mode: s.mode,
        approvedSourceRef: s.root,
        secretVersionRef: s.secretRef,
      })),
      network: {
        grantId: this.id(),
        networkProfileRevisionId: String(network.id),
        platformDenyRevisionId: String(deny.id),
        mode: trustedNat
          ? "trusted_nat"
          : contract.kind === "vm"
            ? "isolated_vm"
            : "isolated_bridge",
        allowedEgress,
        allowedIngressSourceCidrs,
        managementDenyRules: unfiltered
          ? []
          : parseDenyRules(deny.management_deny_rules_json),
        ipv6: trustedNat ? "not_enforced" : networkPolicy.ipv6,
        enforcement: dockerBridge
          ? "docker_bridge"
          : trustedNat
            ? "tart_nat"
            : contract.kind === "vm"
              ? "tart_agent"
              : "docker_iptables",
        verificationRequired: !unfiltered,
      },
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
  /** Read-only eligibility preview; reservation still rechecks live quota, physical/pool capacity and fencing atomically. */
  async preview(consumerId: string, input: unknown) {
    const request = AcquireRequestSchema.parse(
      input,
    ) as unknown as AcquireRequest;
    if ((request.resources.accelerators?.length ?? 0) > 0)
      throw new RangeError("Accelerator requests are not supported");
    const { contract, frozen, versionId, network, now } =
      await this.prepareAcquire(consumerId, request);
    const candidates = await this.store.schedulingCandidates({
      imageVersion: versionId,
      providers: contract.allowedProviders,
      siteIds: contract.siteIds,
      nodeIds: contract.allowedNodeIds ?? [],
      machineIds: contract.allowedMachineIds ?? [],
      kind: contract.kind,
      architectures: contract.allowedArchitectures,
      ...(contract.guestOs ? { guestOs: contract.guestOs } : {}),
    });
    const eligibleNodeIds: string[] = [];
    let environmentMatches = false;
    const reasonCodes = new Set<string>();
    for (const candidate of candidates) {
      const decision = await this.candidateDecision(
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
  async reserveNext(): Promise<{
    ticketId: string;
    allocationId: string;
    nodeId: string;
  } | null> {
    const now = this.now();
    const tickets = await this.store.queuedTickets(now);
    for (const ticket of tickets) {
      const contract = AcceptedAcquireRequestSchema.parse(
        parseJson(ticket.request_json, "accepted request"),
      );
      const frozen = object(
        parseJson(ticket.accepted_contract_json, "frozen profile selection"),
      );
      const allowedNodes = contract.allowedNodeIds ?? [];
      const allowedMachines = contract.allowedMachineIds ?? [];
      const allowedArchitectures = contract.allowedArchitectures ?? [];
      const consumerId = String(ticket.consumer_id);
      const imageVersion = String(ticket.image_version_id);
      const candidates = await this.store.schedulingCandidates({
        imageVersion,
        providers: contract.allowedProviders,
        siteIds: contract.siteIds,
        nodeIds: allowedNodes,
        machineIds: allowedMachines,
        kind: contract.kind,
        architectures: allowedArchitectures,
        ...(contract.guestOs ? { guestOs: contract.guestOs } : {}),
      });
      const matchingNodes = new Set<string>();
      let environmentMatches = false;
      const reasonCodes = new Set<string>();
      for (const candidate of candidates) {
        const decision = await this.candidateDecision(
          candidate,
          contract,
          String(ticket.network_profile_revision_id),
          frozen,
          now,
        );
        environmentMatches ||= decision.environmentMatches;
        if (decision.matches) matchingNodes.add(String(candidate.node_id));
        decision.reasonCodes.forEach((code) => reasonCodes.add(code));
        if (decision.reasonCodes.length) continue;
        const poolId = String(candidate.pool_id);
        const poolVersion = candidate.pool_version;
        const allocId = this.id();
        const claimId = this.id();
        const generation = 1;
        const quotaRow = await this.store.consumerQuota(consumerId);
        if (typeof quotaRow?.quota_json !== "string") {
          reasonCodes.add("consumer_quota_unavailable");
          continue;
        }
        const quota = object(parseJson(quotaRow.quota_json, "consumer quota"));
        const limits = object(quota.maxResources);
        const maxActive = nonNegativeInteger(
          quota.maxActiveTickets,
          "maxActiveTickets",
        );
        const resourceLimits = {
          cpuMillis: positiveInteger(
            limits.cpuMillis,
            "maxResources.cpuMillis",
          ),
          memoryMiB: positiveInteger(
            limits.memoryMiB,
            "maxResources.memoryMiB",
          ),
          scratchMiB: nonNegativeInteger(
            limits.scratchMiB,
            "maxResources.scratchMiB",
          ),
        };
        const reservationCheck = {
          consumerId,
          ticketId: String(ticket.id),
          nodeId: String(candidate.node_id),
          artifactId: String(candidate.artifact_id),
          requested: contract.resources.request,
          consumerLimits: { maxActiveTickets: maxActive, ...resourceLimits },
        };
        const blockers = await this.store.reservationBlockers(reservationCheck);
        if (blockers.length) {
          blockers.forEach((code) => reasonCodes.add(code));
          continue;
        }
        try {
          const leaseId: string = this.id();
          const operationId: string = this.id();
          const reservation: ReservationWrite = {
            allocationId: allocId,
            claimId,
            leaseId,
            ticketId: String(ticket.id),
            consumerId,
            consumerVersion: Number(quotaRow.version),
            quotaJson: quotaRow.quota_json,
            nodeId: String(candidate.node_id),
            nodeVersion: Number(candidate.node_version),
            machineId: String(candidate.machine_id),
            machineVersion: Number(candidate.machine_version),
            runtimeIdentityId: String(candidate.runtime_identity_id),
            connectionRevisionId: String(candidate.connection_revision_id),
            executionMode: executionMode(candidate.config_json),
            runtimeConfigJson: String(candidate.config_json),
            operationId,
            installationId: this.options.installationId ?? null,
            controllerEpoch: this.options.controllerEpoch ?? 1,
            artifactId: String(candidate.artifact_id),
            poolId,
            poolVersion: Number(poolVersion),
            ticketVersion: Number(ticket.version),
            generation,
            resourceContractJson: stable(contract.resources),
            requested: contract.resources.request,
            consumerLimits: {
              maxActiveTickets: maxActive,
              ...resourceLimits,
            },
            now,
            deadline: leaseDeadline(
              now,
              contract.lease.provisioningTimeoutSeconds,
            ),
          };
          const begin: NonNullable<
            Parameters<SQLiteTicketStore["reserve"]>[1]
          > = this.contracts.begin.bind(
            this.contracts,
            {
              kind: LeaseContractEvidenceKind.Provision,
              ticketId: reservation.ticketId,
              allocationId: reservation.allocationId,
              leaseId: reservation.leaseId,
              generation: reservation.generation,
              controlVersion: 1,
              operationId: reservation.operationId,
            },
            reservation.ticketVersion,
          );
          await this.store.reserve(reservation, begin);
          return {
            ticketId: String(ticket.id),
            allocationId: allocId,
            nodeId: String(candidate.node_id),
          };
        } catch (error) {
          if (
            !(error instanceof StorageError) ||
            error.code !== "STORAGE_CAS_FAILED"
          )
            throw error;
          // Explain a live capacity/quota change using the same rules after an atomic fence loses.
          const currentAdmission = await this.store.machineAdmission(
            candidate,
            now,
            contract.resources.request,
          );
          const currentBlockers =
            await this.store.reservationBlockers(reservationCheck);
          const currentReasons = [
            ...currentAdmission.reasonCodes,
            ...currentBlockers,
          ];
          if (currentReasons.length)
            currentReasons.forEach((code) => reasonCodes.add(code));
          else reasonCodes.add("reservation_conflict");
        }
      }
      await this.store.setSchedulingReason(
        String(ticket.id),
        Number(ticket.version),
        now,
        {
          reasonCodes: reasonCodes.size
            ? [...reasonCodes]
            : ["no_matching_nodes"],
          matchingNodeCount: matchingNodes.size,
          availability: availability(environmentMatches, false),
        },
      );
    }
    return null;
  }

  async bindProvisionContract(input: {
    allocationId: string;
    ticketVersion: number;
    nodeVersion: number;
    generation: number;
    controlVersion: number;
    contractId: string;
    selectionHash: string;
  }): Promise<void> {
    const now = this.now();
    await this.store.bind({ ...input, now });
  }

  /** Refresh only the explicitly seeded, installation-bound Simulator fixture. */
  async refreshSimulatorFixtureObservation(): Promise<void> {
    const installationId = this.options.installationId;
    if (!installationId) return;
    await this.store.refreshSimulatorFixtureObservation(
      installationId,
      this.now(),
    );
  }

  async cancel(
    ticketId: string,
    consumerId: string,
    reason: TerminalReason = "consumer_cancel",
    context: TerminationContext = {},
  ): Promise<void> {
    if (!reason.trim())
      throw new RangeError("Cancellation reason must not be empty");
    const now = this.now();
    const ticket = await this.store.cancelTarget(ticketId, consumerId);
    if (!ticket) throw notFound();
    if (
      context.expectedTicketVersion !== undefined &&
      Number(ticket.version) !== context.expectedTicketVersion
    )
      throw preconditionFailed("ticket_version_conflict");
    const phase = String(ticket.phase) as TicketPhase;
    const terminal = terminalReasonFor(phase, reason);
    if (terminal.phase === "released") {
      await this.store.cancelQueued({
        ticketId,
        consumerId,
        version: Number(ticket.version),
        now,
        reason,
        ...(context.audit ? { audit: context.audit } : {}),
        ...(context.completion ? { completion: context.completion } : {}),
      });
      return;
    }
    if (
      context.expectedGeneration !== undefined &&
      context.expectedGeneration !== Number(ticket.generation)
    )
      throw preconditionFailed("generation_conflict");
    await this.store.cancelAllocated({
      ticketId,
      consumerId,
      phase,
      version: Number(ticket.version),
      generation:
        typeof ticket.generation === "number" ||
        typeof ticket.generation === "bigint"
          ? Number(ticket.generation)
          : 1,
      now,
      reason,
      operationId: this.id(),
      ...(context.expectedGeneration !== undefined
        ? { expectedGeneration: context.expectedGeneration }
        : {}),
      ...(context.audit ? { audit: context.audit } : {}),
      ...(context.completion ? { completion: context.completion } : {}),
    });
  }

  async revoke(
    ticketId: string,
    input: {
      operatorId: string;
      admin: boolean;
      termination: TerminationContext;
    },
  ): Promise<void> {
    await this.authorizeRevoke(ticketId, input.operatorId, input.admin);
    const target = await this.store.revokeTarget(ticketId);
    if (!target) throw notFound();
    if (
      input.termination.expectedTicketVersion !== undefined &&
      Number(target.version) !== input.termination.expectedTicketVersion
    )
      throw preconditionFailed("ticket_version_conflict");
    const phase = String(target.phase);
    const generation =
      typeof target.generation === "number" ||
      typeof target.generation === "bigint"
        ? Number(target.generation)
        : null;
    if (
      (phase === "queued" && input.termination.expectedGeneration !== null) ||
      (phase !== "queued" &&
        (generation === null ||
          input.termination.expectedGeneration !== generation))
    )
      throw preconditionFailed("generation_conflict");
    if (phase === "released" || phase === "releasing") return;
    await this.cancel(
      ticketId,
      String(target.consumer_id),
      "admin_revoke",
      input.termination,
    );
  }

  async authorizeRevoke(
    ticketId: string,
    operatorId: string,
    admin: boolean,
  ): Promise<void> {
    const target = await this.store.revokeTarget(ticketId);
    if (!target) throw notFound();
    if (admin) return;
    const operator = await this.store.consumer(operatorId);
    if (!operator || operator.status !== "active") throw notFound();
    const auth = object(
      parseJson(operator.authorization_json, "operator authorization"),
    );
    if (!permits(auth.imageIds, target.image_id)) throw notFound();
    const request = AcceptedAcquireRequestSchema.parse(
      parseJson(target.request_json, "accepted ticket request"),
    );
    if (target.node_id !== null || target.machine_id !== null) {
      if (!permits(auth.nodeIds, target.node_id)) throw notFound();
    } else {
      const nodeBound =
        auth.nodeIds === "all" ||
        (Array.isArray(request.allowedNodeIds) &&
          request.allowedNodeIds.length > 0 &&
          request.allowedNodeIds.every((id) => permits(auth.nodeIds, id)));
      if (!nodeBound) throw notFound();
    }
  }

  /** Static matching and live admission share this decision for preview and reservation.
   * A matching Node satisfies the frozen request even when capacity or Host admission blocks it. */
  private async candidateDecision(
    candidate: Row,
    contract: ReturnType<typeof AcceptedAcquireRequestSchema.parse>,
    networkRevisionId: string,
    frozen: Record<string, unknown>,
    now: number,
  ): Promise<{
    matches: boolean;
    environmentMatches: boolean;
    reasonCodes: string[];
  }> {
    const hardReasons = new Set<string>();
    if (
      !executionEnabled(
        this.options.enabledExecutionMode,
        executionMode(candidate.config_json),
      )
    )
      hardReasons.add("execution_mode_disabled");
    const caps = object(
      parseJson(candidate.capabilities_json, "node capabilities"),
    );
    const implementationReason = environmentContractReason(
      candidate.backend_kind,
      contract,
      candidate.guest_os,
    );
    if (implementationReason) hardReasons.add(implementationReason);
    const labels = object(
      parseJson(candidate.machine_labels, "machine labels"),
    );
    if (
      !contract.requiredLabels ||
      Object.entries(contract.requiredLabels).some(([k, v]) => labels[k] !== v)
    )
      hardReasons.add("labels_unavailable");
    if (candidate.artifact_id === null)
      hardReasons.add("image_artifact_unavailable");
    if (
      !stringList(caps.resourceKinds).includes(contract.kind) ||
      (candidate.artifact_id !== null &&
        (!stringList(caps.architectures).includes(
          String(candidate.architecture),
        ) ||
          !stringList(caps.guestOs).includes(String(candidate.guest_os))))
    )
      hardReasons.add("capabilities_unavailable");
    const capabilityExpiry =
      typeof caps.expiresAt === "string" ? Date.parse(caps.expiresAt) : NaN;
    if (executionMode(candidate.config_json) === "portainer") {
      if (!validAttestedCapability(caps))
        hardReasons.add("capabilities_unavailable");
    } else if (!Number.isFinite(capabilityExpiry) || capabilityExpiry <= now)
      hardReasons.add("capabilities_expired");
    if (
      caps.cpuHardLimit !== "verified" ||
      caps.memoryHardLimit !== "verified" ||
      (object(frozen.network).mode !== "trusted_nat" &&
        object(frozen.network).enforcement !== "docker_bridge" &&
        caps.networkPolicyEnforcement !== "verified") ||
      (contract.resources.scratchEnforcement === "required" &&
        caps.scratchHardLimit !== "verified") ||
      contract.requiredCapabilities.some((cap) => caps[cap] !== "verified")
    )
      hardReasons.add("capabilities_unavailable");
    if (
      contract.access.protocol !== "none" &&
      (object(frozen.network).enforcement === "docker_bridge" ||
        !stringListRequired(
          caps.supportedAccess,
          "node access protocols",
        ).includes(contract.access.protocol))
    )
      hardReasons.add("access_unavailable");
    if (
      object(frozen.network).mode !== "trusted_nat" &&
      object(frozen.network).enforcement !== "docker_bridge" &&
      !stringList(caps.verifiedNetworkProfileRevisionIds).includes(
        networkRevisionId,
      )
    )
      hardReasons.add("network_profile_unverified");
    const frozenStorage = Array.isArray(frozen.storage)
      ? frozen.storage.map((item) => object(item))
      : [];
    if (
      frozenStorage.some(
        (item) =>
          !stringList(caps.verifiedStorageProfileRevisionIds).includes(
            String(item.storageProfileRevisionId),
          ),
      )
    )
      hardReasons.add("storage_profile_unverified");
    if (candidate.artifact_id !== null) {
      if (
        Number(candidate.minimum_cpu_millis) >
          contract.resources.request.cpuMillis ||
        Number(candidate.minimum_memory_mib) >
          contract.resources.request.memoryMiB ||
        Number(candidate.minimum_scratch_mib) >
          contract.resources.request.scratchMiB
      )
        hardReasons.add("image_minimum_resources_unmet");
      const requirements = object(
        parseJson(candidate.requirements_json, "artifact requirements"),
      );
      const group = containerGroupFromRequirements(requirements);
      if (
        group &&
        (contract.resources.request.cpuMillis <=
          group.gateway.resources.cpuMillis ||
          contract.resources.request.memoryMiB <=
            group.gateway.resources.memoryMiB ||
          contract.resources.request.scratchMiB <
            group.gateway.resources.scratchMiB)
      )
        hardReasons.add("image_minimum_resources_unmet");
      if (
        stringListOptional(
          requirements.requiredCapabilities,
          "artifact required capabilities",
        ).some((name) => caps[name] !== "verified")
      )
        hardReasons.add("image_capabilities_unavailable");
      const recipe = object(
        parseJson(candidate.access_recipe_json, "artifact access recipe"),
      );
      const recipeProtocols = stringListRequired(
        recipe.accessProtocols,
        "artifact protocols",
      );
      const recipePorts =
        recipe.ports === undefined
          ? [22]
          : Array.isArray(recipe.ports) &&
              recipe.ports.every(
                (port): port is number =>
                  typeof port === "number" && Number.isSafeInteger(port),
              )
            ? recipe.ports
            : [];
      const tartSshRecipeInvalid =
        contract.kind === "vm" &&
        candidate.backend_kind === "tart" &&
        (recipeProtocols.length !== 1 ||
          recipeProtocols[0] !== "ssh" ||
          recipePorts.length !== 1 ||
          recipePorts[0] !== 22 ||
          (typeof recipe.account === "string" &&
            !/^[a-z_][a-z0-9_-]{0,31}$/.test(recipe.account)));
      if (
        (contract.access.protocol === "none"
          ? executionMode(candidate.config_json) !== "portainer" ||
            !supportsContainerEntrypoint(requirements, recipe)
          : !recipeProtocols.includes(contract.access.protocol)) ||
        tartSshRecipeInvalid ||
        (executionMode(candidate.config_json) === "portainer" &&
          !(contract.access.protocol === "none"
            ? supportsContainerEntrypoint(requirements, recipe)
            : supportsNodeSshRecipe(
                { bootstrap: requirements.bootstrap },
                recipe,
              )))
      )
        hardReasons.add("image_access_unavailable");
    }
    // Published recipe / declared OS+arch are structural. Expired proof, pressure,
    // credentials, admission and capacity are recoverable availability conditions.
    const environmentMatches =
      !implementationReason &&
      candidate.artifact_id !== null &&
      (!contract.guestOs || candidate.guest_os === contract.guestOs) &&
      stringList(caps.resourceKinds).includes(contract.kind) &&
      stringList(caps.architectures).includes(String(candidate.architecture)) &&
      stringList(caps.guestOs).includes(String(candidate.guest_os)) &&
      ![
        "labels_unavailable",
        "image_minimum_resources_unmet",
        "image_access_unavailable",
        "access_unavailable",
      ].some((reason) => hardReasons.has(reason));
    const reasons = new Set(hardReasons);
    if (candidate.connection_revision_id === null)
      reasons.add("provider_connection_unavailable");
    if (candidate.observed_power !== "on" && !canSafelyWake(candidate, now))
      reasons.add("machine_power_unavailable");
    if (
      !(await admissionOpen(
        this.options.storage,
        String(candidate.node_id),
        now,
      ))
    )
      reasons.add("admission_closed");
    const admission = await this.store.machineAdmission(
      candidate,
      now,
      contract.resources.request,
    );
    admission.reasonCodes.forEach((code) => reasons.add(code));
    return {
      matches: hardReasons.size === 0,
      environmentMatches,
      reasonCodes: [...reasons],
    };
  }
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

function availability(
  matches: boolean,
  ready: boolean,
): "unsupported" | "temporarily_unavailable" | "available" {
  return !matches
    ? "unsupported"
    : ready
      ? "available"
      : "temporarily_unavailable";
}

function executionMode(
  value: unknown,
): "simulator" | "portainer" | "tart" | "hyperv" | "unconfigured" {
  if (typeof value !== "string") return "unconfigured";
  try {
    const config: unknown = JSON.parse(value);
    if (
      typeof config === "object" &&
      config !== null &&
      !Array.isArray(config) &&
      "executionMode" in config &&
      (config.executionMode === "simulator" ||
        config.executionMode === "portainer" ||
        config.executionMode === "tart" ||
        config.executionMode === "hyperv")
    )
      return config.executionMode;
  } catch {
    // Invalid or incomplete node configuration never enables the Simulator.
  }
  return "unconfigured";
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  const result = JSON.stringify(value);
  if (result === undefined) throw new Error("Value is not JSON serializable");
  return result;
}
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new Error(`Invalid ${label}`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`Invalid ${label}`);
  }
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}
function parseDestinations(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value))
    throw new Error("Invalid network allowed egress list");
  return value.map((entry) => networkDestinationSchema.parse(entry));
}
function parseDenyRules(value: unknown): unknown[] {
  const parsed = parseJson(value, "management deny rules");
  if (!Array.isArray(parsed)) throw new Error("Invalid management deny rules");
  return parsed.map((entry) => {
    const rule = object(entry);
    if (
      typeof rule.cidr !== "string" ||
      !rule.cidr ||
      !["any", "tcp", "udp"].includes(String(rule.protocol))
    )
      throw new Error("Invalid management deny rule");
    if (
      rule.protocol === "any"
        ? rule.ports !== "any"
        : rule.ports !== "any" &&
          (!Array.isArray(rule.ports) ||
            rule.ports.length === 0 ||
            !rule.ports.every(
              (port) =>
                typeof port === "number" &&
                Number.isInteger(port) &&
                port >= 1 &&
                port <= 65535,
            ))
    )
      throw new Error("Invalid management deny rule ports");
    return rule;
  });
}
function stringListRequired(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string" && item.length > 0)
  )
    throw new Error(`Invalid ${label}`);
  return value;
}
function stringListOptional(value: unknown, label: string): string[] {
  return value === undefined ? [] : stringListRequired(value, label);
}
function stringList(value: unknown): string[] {
  return Array.isArray(value) &&
    value.every((item): item is string => typeof item === "string")
    ? value
    : [];
}
function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`Invalid consumer quota ${label}`);
  return value;
}
function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`Invalid consumer quota ${label}`);
  return value;
}
function permits(scope: unknown, id: unknown): boolean {
  return scope === "all" || (Array.isArray(scope) && scope.includes(id));
}
function list<T extends string>(scope: unknown, fallback: readonly T[]): T[] {
  return Array.isArray(scope) ? (scope as T[]) : [...fallback];
}
function canSafelyWake(candidate: Row, now: number): boolean {
  const machineUpdatedAt = safeInteger(candidate.machine_updated_at_ms);
  if (
    candidate.desired_power === "off" ||
    machineUpdatedAt === undefined ||
    machineUpdatedAt + 120_000 <= now
  )
    return false;
  if (
    typeof candidate.machine_capabilities !== "string" ||
    typeof candidate.power_policy_json !== "string"
  )
    return false;
  const capabilities = object(
    parseJson(candidate.machine_capabilities, "machine power capabilities"),
  );
  const policy = object(
    parseJson(candidate.power_policy_json, "machine power policy"),
  );
  if (
    policy.enabled !== true ||
    policy.dryRun !== false ||
    policy.wakeOnDemand !== true ||
    policy.permitForcedPhysicalPowerOff !== false ||
    typeof policy.maximumWakeAttempts !== "number" ||
    !Number.isSafeInteger(policy.maximumWakeAttempts) ||
    (safeInteger(candidate.wake_attempt_count) ?? policy.maximumWakeAttempts) >=
      policy.maximumWakeAttempts ||
    typeof capabilities.wakeRouteRef !== "string" ||
    !capabilities.wakeRouteRef ||
    !stringList(capabilities.verificationReportIds).length
  )
    return false;
  if (candidate.observed_power === "sleeping")
    return capabilities.wakeFromSleep === "verified";
  if (
    candidate.observed_power !== "off" &&
    candidate.observed_power !== "unknown"
  )
    return false;
  if (
    capabilities.coldBoot !== "verified" ||
    candidate.power_lifecycle === "off_confirmed"
  )
    return (
      capabilities.coldBoot === "verified" &&
      candidate.power_lifecycle === "off_confirmed" &&
      candidate.observed_power === "off" &&
      typeof candidate.out_of_band_evidence_id === "string" &&
      candidate.out_of_band_evidence_id.length > 0
    );
  return (
    candidate.observed_power === "unknown" &&
    candidate.power_lifecycle === "off_expected" &&
    capabilities.wolWhilePossiblyOn === "verified" &&
    safeInteger(candidate.shutdown_evidence) === 1 &&
    typeof candidate.power_cycle_id === "string" &&
    typeof candidate.power_transition_id === "string" &&
    typeof candidate.shutdown_operation_id === "string" &&
    typeof candidate.accepted_shutdown_receipt_id === "string" &&
    safeInteger(candidate.shutdown_accepted_at_ms) !== undefined &&
    (safeInteger(candidate.wake_not_before_ms) ?? Number.POSITIVE_INFINITY) <=
      now &&
    (safeInteger(candidate.power_transition_deadline_ms) ?? 0) > now
  );
}

function safeInteger(value: unknown): number | undefined {
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value === "bigint")
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : undefined;
  return undefined;
}
