import { createHash } from "node:crypto";
import {
  HyperVUbuntuViewSchema,
  type HyperVUbuntuDockerRequest,
  type HyperVUbuntuRequest,
  type HyperVUbuntuView,
} from "@hitchlet/contracts/admin";
import type { ResourceContract } from "@hitchlet/contracts";
import {
  HyperVUbuntuEnvironment,
  HyperVUbuntuReclamation,
  type HyperVUbuntuBaseRecord,
  type HyperVUbuntuCandidate,
  type HyperVUbuntuStore,
} from "@hitchlet/environments";
import {
  fits,
  allowsDelegatedPool,
  delegatedPoolCapacity,
} from "@hitchlet/capacity";
import { hyperVUbuntuDockerCapacity } from "@hitchlet/provider-portainer";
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

/** Orchestrates a reusable Hyper-V Ubuntu base without issuing a consumer lease. */
export class HyperVUbuntuService {
  private readonly reclamation: HyperVUbuntuReclamation;

  constructor(
    private readonly store: HyperVUbuntuStore,
    private readonly modes: ExecutionSelection,
    private readonly now = Date.now,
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
   * Reserves the machine root and enqueues the ordinary durable provision operation.
   * Replaying the same allocation ID with the same request returns its current state.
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
    const outcome = await this.store.reserve({
      id,
      nodeId: input.nodeId,
      hash,
      target,
      resources,
      accepted: { ...frozen, selectionHash: digest(frozen) },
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
    const base: HyperVUbuntuView = this.view(row);
    if (base.docker) {
      if (row?.dockerRequestHash !== hash)
        throw new ApplicationError("conflict");
      return base;
    }
    const connection = await this.store.dockerConnection(input.connectionId);
    if (!connection) throw new ApplicationError("conflict");
    const guestEngineId: string | undefined = row.guest?.engineId;
    if (!guestEngineId) throw new ApplicationError("conflict");
    const environment: HyperVUbuntuEnvironment = new HyperVUbuntuEnvironment(
      row.lifecycleFacts,
    );
    const now: number = this.now();
    const validBeforeMs: number | undefined =
      environment.dockerAttachmentValidBefore(connection.nativeId, now);
    if (validBeforeMs === undefined) throw new ApplicationError("conflict");
    const engine: ReturnType<typeof hyperVUbuntuDockerCapacity> =
      hyperVUbuntuDockerCapacity(connection.evidence);
    if (!engine) throw new ApplicationError("conflict");
    const total = delegatedPoolCapacity(row.rootClaim, engine);
    if (!allowsDelegatedPool(total, input.reserve))
      throw new ApplicationError("conflict");
    const outcome = await this.store.bindDocker({
      id,
      hash,
      name: input.name,
      connectionId: input.connectionId,
      connection,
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
    await this.get(id);
    const now = this.now();
    await this.store.requestRelease(id, now);
    await this.reclamation.scheduleDrained(now);
    return this.get(id);
  }
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
