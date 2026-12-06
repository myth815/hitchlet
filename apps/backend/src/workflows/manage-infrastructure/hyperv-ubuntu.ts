import { createHash } from "node:crypto";
import {
  HyperVUbuntuViewSchema,
  type HyperVUbuntuDockerRequest,
  type HyperVUbuntuRequest,
  type HyperVUbuntuView,
} from "@hitchlet/contracts/admin";
import type { ResourceContract } from "@hitchlet/contracts";
import { SQLiteHyperVUbuntuStore } from "./storage/hyperv-ubuntu-store.js";
import { StorageError, type Storage } from "../../persistence/index.js";
import {
  executionEnabled,
  type ExecutionSelection,
} from "../../execution/dispatch/execution-registry.js";
import { ApplicationError } from "../../common/application-error.js";

/** Orchestrates a reusable Hyper-V Ubuntu base without issuing a consumer lease. */
export class HyperVUbuntuService {
  private readonly store: SQLiteHyperVUbuntuStore;

  constructor(
    storage: Storage,
    private readonly modes: ExecutionSelection,
    private readonly now = Date.now,
  ) {
    this.store = new SQLiteHyperVUbuntuStore(storage);
  }

  /** Reads the actual allocation, proof, and claims scoped to this base. */
  async get(id: string): Promise<HyperVUbuntuView> {
    const row = await this.store.base(id);
    if (!row) throw new ApplicationError("not_found");
    const phase =
      row.cleanup_status === "complete"
        ? "released"
        : row.desired_state === "absent"
          ? row.cleanup_status === "blocked"
            ? "blocked"
            : "releasing"
          : row.release_requested_at_ms !== null
            ? "draining"
            : row.observed_state === "running"
              ? "running"
              : row.provision_state === "failed" ||
                  row.provision_state === "succeeded"
                ? "blocked"
                : "preparing";
    return HyperVUbuntuViewSchema.parse({
      allocationId: id,
      generation: Number(row.generation),
      nodeId: row.node_id,
      machineId: row.machine_id,
      provisionOperationId: row.provision_id,
      provisionDiagnostic: row.diagnostic,
      phase,
      rootClaim: JSON.parse(String(row.root_claim)),
      rootPoolId: row.root_pool_id,
      guest: row.guest === null ? null : JSON.parse(String(row.guest)),
      docker: row.docker === null ? null : JSON.parse(String(row.docker)),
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
    const replay = await this.store.base(id);
    if (replay) {
      if (replay.request_hash !== hash) throw new ApplicationError("conflict");
      return this.get(id);
    }
    if (!executionEnabled(this.modes, "hyperv"))
      throw new ApplicationError("conflict");
    const now = this.now();
    const candidates = await this.store.candidates(input, now);
    const [target] = candidates;
    if (!target || candidates.length !== 1)
      throw new ApplicationError("conflict");
    const resources: ResourceContract = {
      request: input.capacity,
      limit: input.capacity,
      isolation: "virtual_machine",
      scratchEnforcement: "best_effort",
      accelerators: [],
    };
    const network = {
      grantId: `infrastructure:${id}`,
      networkProfileRevisionId: String(target.network_id),
      platformDenyRevisionId: String(target.deny_id),
      mode: "trusted_nat",
      enforcement: "hyperv_nat",
      ipv6: "not_enforced",
      allowedEgress: [],
      allowedIngressSourceCidrs: [],
      managementDenyRules: [],
      verificationRequired: false,
    };
    const frozen = {
      resources,
      network,
      storage: [],
      artifactRef: String(target.artifact_ref),
      digest: String(target.content_digest),
      requirements: JSON.parse(String(target.requirements_json)) as unknown,
      access: JSON.parse(String(target.access_recipe_json)) as unknown,
    };
    try {
      await this.store.reserve({
        id,
        nodeId: input.nodeId,
        hash,
        target,
        resources,
        accepted: { ...frozen, selectionHash: digest(frozen) },
        actorId,
        now,
      });
    } catch (error) {
      if (
        !(error instanceof StorageError) ||
        !["STORAGE_CAS_FAILED", "STORAGE_CONSTRAINT"].includes(error.code)
      )
        throw error;
      const winner = await this.store.base(id);
      if (!winner || winner.request_hash !== hash)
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
    const base = await this.get(id);
    const row = await this.store.base(id);
    if (base.docker) {
      if (row?.docker_request_hash !== hash)
        throw new ApplicationError("conflict");
      return base;
    }
    if (base.phase !== "running" || !base.guest)
      throw new ApplicationError("conflict");
    const connection = await this.store.dockerConnection(input.connectionId);
    if (!connection || connection.native_id !== base.guest.engineId)
      throw new ApplicationError("conflict");
    const hardware: {
      os?: unknown;
      architecture?: unknown;
      cpuCount?: unknown;
      memoryBytes?: unknown;
    } = JSON.parse(String(connection.evidence_json));
    if (
      hardware.os !== "linux" ||
      hardware.architecture !== "amd64" ||
      typeof hardware.cpuCount !== "number" ||
      !Number.isSafeInteger(hardware.cpuCount) ||
      typeof hardware.memoryBytes !== "number" ||
      !Number.isSafeInteger(hardware.memoryBytes)
    ) {
      throw new ApplicationError("conflict");
    }
    const total = {
      cpuMillis: Math.min(base.rootClaim.cpuMillis, hardware.cpuCount * 1_000),
      memoryMiB: Math.min(
        base.rootClaim.memoryMiB,
        Math.floor(hardware.memoryBytes / 1024 ** 2),
      ),
      scratchMiB: base.rootClaim.scratchMiB,
    };
    if (
      input.reserve.cpuMillis >= total.cpuMillis ||
      input.reserve.memoryMiB >= total.memoryMiB ||
      input.reserve.scratchMiB >= total.scratchMiB
    )
      throw new ApplicationError("conflict");
    try {
      await this.store.bindDocker({
        id,
        hash,
        name: input.name,
        connectionId: input.connectionId,
        connection,
        machineId: base.machineId,
        guestEngineId: base.guest.engineId,
        total,
        reserve: input.reserve,
        actorId,
        now: this.now(),
      });
    } catch (error) {
      if (
        !(error instanceof StorageError) ||
        !["STORAGE_CAS_FAILED", "STORAGE_CONSTRAINT"].includes(error.code)
      )
        throw error;
      const winner = await this.store.base(id);
      if (!winner || winner.docker_request_hash !== hash)
        throw new ApplicationError("conflict");
    }
    return this.get(id);
  }

  /** Freezes new child allocations and lets the normal cleanup worker settle the parent when drained. */
  async release(id: string): Promise<HyperVUbuntuView> {
    await this.get(id);
    const now = this.now();
    await this.store.requestRelease(id, now);
    await this.store.scheduleDrained(now);
    return this.get(id);
  }
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
