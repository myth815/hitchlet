import { hitchletPlatformConsumer } from "@hitchlet/identity";
import { PlatformTicketAdmission } from "@hitchlet/ticket-admission";
import { LeaseTiming } from "@hitchlet/leases";
import { createHash, randomUUID } from "node:crypto";
import {
  HITCHLET_PLATFORM_CONSUMER_ID,
  HYPERV_UBUNTU_PROVISIONING_SECONDS,
  HyperVUbuntuViewSchema,
  type HyperVUbuntuDockerRequest,
  type HyperVUbuntuRequest,
  type HyperVUbuntuView,
} from "@hitchlet/contracts/admin";
import type { ResourceContract } from "@hitchlet/contracts";
import type { AcceptedTicketApplication } from "@hitchlet/contracts/ticket-admission";
import type { TicketEndOperations } from "@hitchlet/contracts/ticket-operations";
import {
  HyperVUbuntuEnvironment,
  HyperVUbuntuReclamation,
  type HyperVGuestDockerProof,
  type HyperVUbuntuBaseRecord,
  type HyperVUbuntuCandidate,
  type HyperVUbuntuStore,
} from "@hitchlet/environments";
import {
  fits,
  allowsDelegatedPool,
  delegatedPoolCapacity,
} from "@hitchlet/capacity";
import { hyperVUbuntuDockerCapacity } from "@hitchlet/provider-docker";
import { supportsHyperVUbuntuBaseArtifact } from "@hitchlet/provider-hyperv";
import {
  freezeHyperVUbuntuNetworkGrant,
  type FrozenNetworkGrant,
} from "@hitchlet/resources/network";
import {
  executionEnabled,
  type ExecutionSelection,
} from "../../bootstrap/providers/execution-registry.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";

/** Composes a platform Consumer’s Ticket with a reusable Hyper-V Ubuntu environment. */
export class HyperVUbuntuService {
  private readonly admission = new PlatformTicketAdmission();
  private readonly leaseTiming = new LeaseTiming();
  private readonly reclamation: HyperVUbuntuReclamation;

  constructor(
    private readonly store: HyperVUbuntuStore,
    private readonly modes: ExecutionSelection,
    private readonly tickets: Pick<TicketEndOperations, "endConsumerTicket">,
    private readonly now = Date.now,
    private readonly discoverGuestDocker?: (
      allocationId: string,
    ) => Promise<HyperVGuestDockerProof | undefined>,
  ) {
    this.reclamation = new HyperVUbuntuReclamation(store);
  }

  /** Reads the actual allocation, proof, and claims scoped to this base. */
  async get(id: string): Promise<HyperVUbuntuView> {
    const row: HyperVUbuntuBaseRecord | undefined = await this.store.base(id);
    if (!row) throw new ApplicationError("not_found");
    return this.view(row);
  }

  /**
   * Projects a decoded infrastructure record using Environment lifecycle rules.
   * @param row - The consistent base, guest, claims and Docker child read.
   * @returns The existing administrator DTO.
   */
  private view(row: HyperVUbuntuBaseRecord): HyperVUbuntuView {
    const phase: HyperVUbuntuView["phase"] = new HyperVUbuntuEnvironment(
      row.lifecycleFacts,
    ).phase();
    return HyperVUbuntuViewSchema.parse({
      allocationId: row.id,
      ticketId: row.ticketId,
      leaseId: row.leaseId,
      generation: row.generation,
      nodeId: row.nodeId,
      machineId: row.machineId,
      provisionOperationId: row.provisionOperationId,
      provisionDiagnostic: row.provisionDiagnostic,
      phase,
      rootClaim: row.rootClaim,
      rootPoolId: row.rootPoolId,
      guest: row.guest,
      docker: row.docker,
    });
  }

  /**
   * Applies for a host allocation on behalf of the Hitchlet Consumer.
   * @param id - Chosen allocation identity. Replaying the same request returns its current state.
   * @param input - Required image, host, network and capacity, with the optional lease duration.
   * @param actorId - Administrator who initiated the platform application.
   * @returns The stored Ticket, Lease and environment identities.
   */
  async create(
    id: string,
    input: HyperVUbuntuRequest,
    actorId: string,
  ): Promise<HyperVUbuntuView> {
    const hash = digest(input);
    const replay: HyperVUbuntuBaseRecord | undefined =
      await this.store.base(id);
    if (replay) {
      if (replay.requestHash !== hash) throw new ApplicationError("conflict");
      return this.get(id);
    }
    if (!executionEnabled(this.modes, "hyperv"))
      throw new ApplicationError("conflict");
    const now = this.now();
    const candidates: readonly HyperVUbuntuCandidate[] =
      await this.store.candidates(input, now);
    let selection:
      | { target: HyperVUbuntuCandidate; network: FrozenNetworkGrant }
      | undefined;
    for (const candidate of candidates) {
      if (
        !supportsHyperVUbuntuBaseArtifact(candidate) ||
        !fits(input.capacity, candidate.minimum)
      )
        continue;
      const network: FrozenNetworkGrant | undefined =
        freezeHyperVUbuntuNetworkGrant({
          grantId: `infrastructure:${id}`,
          networkRevisionId: candidate.networkRevisionId,
          denyRevisionId: candidate.denyRevisionId,
          policy: candidate.networkPolicy,
        });
      if (!network) continue;
      if (selection) throw new ApplicationError("conflict");
      selection = { target: candidate, network };
    }
    if (!selection) throw new ApplicationError("conflict");
    const { target, network } = selection;
    const resources: ResourceContract =
      HyperVUbuntuEnvironment.resourcesForProvision(input.capacity);
    const frozen = {
      resources,
      network,
      storage: [],
      artifactRef: target.artifactRef,
      digest: target.contentDigest,
      requirements: target.requirements,
      access: target.access,
    };
    const application: Omit<AcceptedTicketApplication, "resources"> & {
      readonly resources: ResourceContract;
    } = {
      image: { versionId: input.imageVersionId },
      resources,
      networkProfileId: input.networkProfileId,
      kind: "vm",
      guestOs: "linux",
      allowedArchitectures: ["amd64"],
      allowedProviders: ["hyperv"],
      locality: "local_only",
      siteIds: [],
      allowedMachineIds: [target.machineId],
      allowedNodeIds: [input.nodeId],
      requiredLabels: {},
      requiredCapabilities: [],
      storage: [],
      access: { protocol: "none" },
      lease: this.leaseTiming.platformTerms(
        HYPERV_UBUNTU_PROVISIONING_SECONDS,
        input.leaseSeconds,
      ),
      labels: {},
    };
    const consumer = hitchletPlatformConsumer();
    const outcome = await this.store.reserve({
      consumer,
      ticket: this.admission.prepare(
        randomUUID(),
        consumer.id,
        application,
        now,
      ),
      id,
      nodeId: input.nodeId,
      hash,
      target,
      resources,
      accepted: {
        ...frozen,
        automaticLease: true,
        selectionHash: digest(frozen),
      },
      actorId,
      now,
    });
    if (outcome === "conflict") {
      const winner: HyperVUbuntuBaseRecord | undefined =
        await this.store.base(id);
      if (!winner || winner.requestHash !== hash)
        throw new ApplicationError("conflict");
    }
    return this.get(id);
  }

  /** Binds only the Engine attested inside the allocated VM and publishes its child capacity. */
  async attachDocker(
    id: string,
    input: HyperVUbuntuDockerRequest,
    actorId: string,
  ): Promise<HyperVUbuntuView> {
    const hash = digest(input);
    const row: HyperVUbuntuBaseRecord | undefined = await this.store.base(id);
    if (!row) throw new ApplicationError("not_found");
    if (row.docker) {
      if (row.dockerRequestHash !== hash)
        throw new ApplicationError("conflict");
      return this.view(row);
    }
    const guestEngineId = row.guest?.engineId;
    if (!guestEngineId) throw new ApplicationError("conflict");
    const environment = new HyperVUbuntuEnvironment(row.lifecycleFacts);
    if (
      environment.dockerAttachmentValidBefore(guestEngineId, this.now()) ===
      undefined
    )
      throw new ApplicationError("conflict");
    const proof = await this.discoverGuestDocker?.(id);
    if (!proof) throw new ApplicationError("conflict");
    const now = this.now();
    const validBeforeMs = environment.dockerAttachmentValidBefore(
      proof.evidence.engineId,
      now,
    );
    if (validBeforeMs === undefined) throw new ApplicationError("conflict");
    const engine = hyperVUbuntuDockerCapacity(proof.evidence);
    if (!engine) throw new ApplicationError("conflict");
    const total = delegatedPoolCapacity(row.rootClaim, engine);
    if (!allowsDelegatedPool(total, input.reserve))
      throw new ApplicationError("conflict");
    const outcome = await this.store.bindDocker({
      id,
      hash,
      name: input.name,
      proof,
      machineId: row.machineId,
      allocationVersion: row.allocationVersion,
      guestEngineId,
      total,
      reserve: input.reserve,
      actorId,
      validBeforeMs,
      now,
    });
    if (outcome === "conflict") {
      const winner: HyperVUbuntuBaseRecord | undefined =
        await this.store.base(id);
      if (!winner || winner.dockerRequestHash !== hash)
        throw new ApplicationError("conflict");
    }
    return this.get(id);
  }

  /** Freezes new child allocations and lets the normal cleanup worker settle the parent when drained. */
  async release(id: string): Promise<HyperVUbuntuView> {
    const base: HyperVUbuntuView = await this.get(id);
    if (base.ticketId === null) {
      await this.store.requestRelease(id, this.now());
    } else {
      await this.tickets.endConsumerTicket(
        base.ticketId,
        HITCHLET_PLATFORM_CONSUMER_ID,
      );
    }
    const now: number = this.now();
    await this.reclamation.scheduleDrained(now);
    return this.get(id);
  }
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
