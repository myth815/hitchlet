import type { HyperVUbuntuView } from "@hitchlet/contracts/admin";
import type { ResourceAmounts, ResourceContract } from "@hitchlet/contracts";
import type { HyperVUbuntuReclamationStore } from "./hyperv-ubuntu-store.js";

/** Facts needed to interpret one platform-owned Hyper-V Ubuntu environment. */
export interface HyperVUbuntuLifecycleFacts {
  /** Current native cleanup state. */
  readonly cleanupStatus: "pending" | "running" | "blocked" | "complete";
  /** Controller intent for the parent VM allocation. */
  readonly desiredState: "present" | "stopped" | "absent";
  /** Time at which the parent was asked to drain, if any. */
  readonly releaseRequestedAtMs: number | null;
  /** Latest native VM state from the allocation record. */
  readonly observedState:
    | "unknown"
    | "absent"
    | "creating"
    | "running"
    | "stopped"
    | "error";
  /** Terminal or current state of the base provisioning operation. */
  readonly provisionState:
    | "planned"
    | "running"
    | "succeeded"
    | "failed"
    | "unknown"
    | "cancelled";
  /** Guest Docker Engine ID attested by the completed provision result. */
  readonly guestEngineId: string | null;
  /** Time of the last persisted running-state evidence when known. */
  readonly observedAtMs: number;
}

/** Owns Hyper-V Ubuntu phase and the action that attaches its verified Docker child. */
export class HyperVUbuntuEnvironment {
  private readonly facts: HyperVUbuntuLifecycleFacts;

  /**
   * Creates a lifecycle view from one adapter-decoded snapshot.
   * @param facts - Persisted intent, native observations, provisioning result and guest identity.
   */
  public constructor(facts: HyperVUbuntuLifecycleFacts) {
    this.facts = { ...facts };
  }

  /**
   * Defines the dedicated resource contract for the platform-owned Ubuntu base.
   * @param requested - Physical resources the parent reserves.
   * @returns The resources charged to the parent until native cleanup completes.
   */
  public static resourcesForProvision(
    requested: ResourceAmounts,
  ): ResourceContract {
    return {
      request: requested,
      limit: requested,
      isolation: "virtual_machine",
      scratchEnforcement: "best_effort",
      accelerators: [],
    };
  }

  /**
   * Resolves the stable infrastructure phase exposed to administrators.
   * @returns The phase represented by the captured Hyper-V allocation facts.
   */
  public phase(): HyperVUbuntuView["phase"] {
    const facts: HyperVUbuntuLifecycleFacts = this.facts;
    if (facts.cleanupStatus === "complete") {
      return "released";
    }
    if (facts.desiredState === "absent") {
      return facts.cleanupStatus === "blocked" ? "blocked" : "releasing";
    }
    if (facts.releaseRequestedAtMs !== null) {
      return "draining";
    }
    if (facts.observedState === "running") {
      return "running";
    }
    if (
      facts.provisionState === "failed" ||
      facts.provisionState === "succeeded"
    ) {
      return "blocked";
    }
    return "preparing";
  }

  /**
   * Determines how long the attested guest Engine can authorize Docker attachment.
   * @param engineId - Engine identity read from the current provider connection.
   * @param now - Controller time at which the attachment is prepared.
   * @returns Exclusive freshness deadline when the running snapshot names the Engine.
   */
  public dockerAttachmentValidBefore(
    engineId: string,
    now: number,
  ): number | undefined {
    const validBeforeMs: number = this.facts.observedAtMs + 60_001;
    return this.phase() === "running" &&
      this.facts.guestEngineId === engineId &&
      this.facts.observedAtMs <= now &&
      now < validBeforeMs
      ? validBeforeMs
      : undefined;
  }
}

/** State and capacity facts consulted to begin physical reclamation of a parent. */
export interface HyperVUbuntuDrainFacts {
  /** Platform-owned parent allocation. */
  readonly allocationId: string;
  /** Current environment generation. */
  readonly generation: number;
  /** Control revision of the desired environment state. */
  readonly controlVersion: number;
  /** Current desired environment state. */
  readonly desiredState: HyperVUbuntuLifecycleFacts["desiredState"];
  /** Original release request when this allocation was set to drain. */
  readonly releaseRequestedAtMs: number | null;
  /** Number of extant capacity claims backed by this parent's child pools. */
  readonly activeChildClaims: number;
}

/** A drained parent with its cleanup authorization and a durable operation deadline. */
export interface HyperVUbuntuDrainDecision {
  /** Platform-owned parent allocation. */
  readonly allocationId: string;
  /** Expected environment generation. */
  readonly generation: number;
  /** Expected current control revision. */
  readonly controlVersion: number;
  /** Release request that authorized draining. */
  readonly releaseRequestedAtMs: number;
  /** When cleanup should become eligible for execution. */
  readonly now: number;
  /** Deadline assigned to the physical cleanup operation. */
  readonly deadlineMs: number;
}

/** Coordinates drain facts and decisions for the platform-owned environment. */
export class HyperVUbuntuReclamation {
  /**
   * Connects reclamation to its semantic persistence boundary.
   * @param store - Parent state, child occupancy and transactional cleanup.
   */
  public constructor(private readonly store: HyperVUbuntuReclamationStore) {}

  /**
   * Advances parents that have a release request and no child claims.
   * @param now - Current controller time.
   */
  public async scheduleDrained(now: number): Promise<void> {
    const candidates: readonly HyperVUbuntuDrainFacts[] =
      await this.store.drainCandidates();
    for (const candidate of candidates) {
      const decision: HyperVUbuntuDrainDecision | undefined = this.decide(
        candidate,
        now,
      );
      if (decision) {
        await this.store.beginCleanup(decision);
      }
    }
  }

  /**
   * Determines whether an observed parent has fully drained.
   * @param candidate - Expected parent and child occupancy.
   * @param now - Time at which cleanup was authorized.
   * @returns The cleanup decision when no child claim remains.
   */
  private decide(
    candidate: HyperVUbuntuDrainFacts,
    now: number,
  ): HyperVUbuntuDrainDecision | undefined {
    if (
      candidate.desiredState !== "present" ||
      candidate.releaseRequestedAtMs === null ||
      candidate.activeChildClaims !== 0
    ) {
      return undefined;
    }
    return {
      allocationId: candidate.allocationId,
      generation: candidate.generation,
      controlVersion: candidate.controlVersion,
      releaseRequestedAtMs: candidate.releaseRequestedAtMs,
      now,
      deadlineMs: now + 300_000,
    };
  }
}
