import type { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";
import {
  containerGroupFromRequirements,
  supportsContainerEntrypoint,
} from "@hitchlet/contracts/internal";
import {
  applyLivePlacement,
  assessCandidate,
  canScheduleWake,
  wakeObservationEligible,
  type CandidateArtifact,
  type CandidateDecision,
  type WakeObservation,
} from "@hitchlet/scheduling";
import { supportsNodeSshRecipe } from "../../images/catalog/docker-recipe.js";
import { validAttestedCapability } from "../../inventory/capabilities/attested-capability.js";
import type { ExecutionSelection } from "../../execution/dispatch/execution-dispatcher.js";
import {
  environmentContractReason,
  executionEnabled,
} from "../../execution/dispatch/execution-registry.js";
import type { ReadRow as Row } from "../../persistence/read-projection.js";
import type { SQLiteTicketStore } from "../../tickets/storage/ticket-store.js";
import {
  object,
  parseJson,
  stringList,
  stringListRequired,
} from "../../tickets/storage/reservation-values.js";

type CandidateContract = ReturnType<typeof AcceptedAcquireRequestSchema.parse>;
type CandidateStore = Pick<
  SQLiteTicketStore,
  "machineAdmission" | "schedulingCandidates"
>;

/** Provides facts from inventory, host admission and the execution configuration. */
interface TicketCandidateOptions {
  /** Reads matching inventory and capacity observations. */
  readonly store: CandidateStore;
  /** Checks the active maintenance and Node admission decision. */
  readonly isAdmissionOpen: (nodeId: string, now: number) => Promise<boolean>;
  /** Restricts new reservations to configured execution backends. */
  readonly enabledExecutionMode: ExecutionSelection | undefined;
}

/** Applies one matching decision to admission, previews and reservations. */
export class TicketCandidateMatcher {
  /**
   * Shares inventory and admission sources across all three entry points.
   * @param options - Sources for candidate facts and live admission checks.
   */
  public constructor(private readonly options: TicketCandidateOptions) {}

  /**
   * Finds inventory candidates for the frozen request.
   * @param contract - The accepted request.
   * @param imageVersion - The resolved image version ID.
   * @returns The candidate rows in established scheduling order.
   */
  public findCandidates(
    contract: CandidateContract,
    imageVersion: string,
  ): ReturnType<CandidateStore["schedulingCandidates"]> {
    return this.options.store.schedulingCandidates({
      imageVersion,
      providers: contract.allowedProviders,
      siteIds: contract.siteIds,
      nodeIds: contract.allowedNodeIds ?? [],
      machineIds: contract.allowedMachineIds ?? [],
      kind: contract.kind,
      architectures: contract.allowedArchitectures ?? [],
      ...(contract.guestOs ? { guestOs: contract.guestOs } : {}),
    });
  }

  /**
   * Evaluates the frozen request against structural fit and live host admission.
   * @param candidate - Inventory and observation for one Node.
   * @param contract - The accepted resource request.
   * @param networkRevisionId - Frozen network revision ID.
   * @param frozen - Frozen network and storage selection.
   * @param now - Evaluation time used for observation freshness.
   * @returns Fit and all blockers for this candidate.
   */
  public async decide(
    candidate: Row,
    contract: CandidateContract,
    networkRevisionId: string,
    frozen: Record<string, unknown>,
    now: number,
  ): Promise<CandidateDecision> {
    const mode: ReturnType<typeof executionMode> = executionMode(
      candidate.config_json,
    );
    const caps: Record<string, unknown> = object(
      parseJson(candidate.capabilities_json, "node capabilities"),
    );
    const implementationReason: string | null = environmentContractReason(
      candidate.backend_kind,
      contract,
      candidate.guest_os,
    );
    const labels: Record<string, unknown> = object(
      parseJson(candidate.machine_labels, "machine labels"),
    );
    const network: Record<string, unknown> = object(frozen.network);
    const supportsAccess: boolean =
      contract.access.protocol === "none" ||
      (network.enforcement !== "docker_bridge" &&
        stringListRequired(
          caps.supportedAccess,
          "node access protocols",
        ).includes(contract.access.protocol));
    const storageRevisionIds: string[] = Array.isArray(frozen.storage)
      ? frozen.storage.map(readStorageRevision)
      : [];
    const artifact: CandidateArtifact | null =
      candidate.artifact_id === null
        ? null
        : readCandidateArtifact(candidate, contract, mode);
    const decision: CandidateDecision = assessCandidate(
      {
        kind: contract.kind,
        ...(contract.guestOs ? { guestOs: contract.guestOs } : {}),
        requiredLabels: contract.requiredLabels,
        requiredCapabilities: contract.requiredCapabilities,
        requested: contract.resources.request,
        scratchEnforcement: contract.resources.scratchEnforcement,
        requiresNetworkVerification:
          network.mode !== "trusted_nat" &&
          network.enforcement !== "docker_bridge",
        networkRevisionId,
        storageRevisionIds,
      },
      {
        executionEnabled: executionEnabled(
          this.options.enabledExecutionMode,
          mode,
        ),
        implementationReason,
        labels,
        architecture: String(candidate.architecture),
        guestOs: String(candidate.guest_os),
        resourceKinds: stringList(caps.resourceKinds),
        architectures: stringList(caps.architectures),
        guestOperatingSystems: stringList(caps.guestOs),
        qualification:
          mode === "portainer"
            ? { kind: "attestation", valid: validAttestedCapability(caps) }
            : {
                kind: "expiration",
                expiresAtMs:
                  typeof caps.expiresAt === "string"
                    ? Date.parse(caps.expiresAt)
                    : Number.NaN,
              },
        cpuHardLimit: caps.cpuHardLimit === "verified",
        memoryHardLimit: caps.memoryHardLimit === "verified",
        scratchHardLimit: caps.scratchHardLimit === "verified",
        networkPolicyEnforcement: caps.networkPolicyEnforcement === "verified",
        verifiedCapabilities: Object.entries(caps)
          .filter(hasVerifiedCapability)
          .map(readCapabilityName),
        supportsAccess,
        verifiedNetworkRevisionIds: stringList(
          caps.verifiedNetworkProfileRevisionIds,
        ),
        verifiedStorageRevisionIds: stringList(
          caps.verifiedStorageProfileRevisionIds,
        ),
        artifact,
      },
      now,
    );
    const powerAvailable: boolean =
      candidate.observed_power === "on" || machineCanWake(candidate, now);
    const admissionOpen: boolean = await this.options.isAdmissionOpen(
      String(candidate.node_id),
      now,
    );
    const admission: Awaited<ReturnType<CandidateStore["machineAdmission"]>> =
      await this.options.store.machineAdmission(
        candidate,
        now,
        contract.resources.request,
      );
    return applyLivePlacement(decision, {
      connected: candidate.connection_revision_id !== null,
      powerAvailable,
      admissionOpen,
      admissionReasons: admission.reasonCodes,
    });
  }
}

export { availability } from "@hitchlet/scheduling";

/**
 * Reads the selected artifact and validates its access recipe against the provider.
 * @param candidate - Inventory row for the published artifact.
 * @param contract - Accepted resource and access options.
 * @param mode - Configured implementation of the placement.
 * @returns Artifact facts for the independent scheduling decision.
 */
function readCandidateArtifact(
  candidate: Row,
  contract: CandidateContract,
  mode: ReturnType<typeof executionMode>,
): CandidateArtifact {
  const requirements: Record<string, unknown> = object(
    parseJson(candidate.requirements_json, "artifact requirements"),
  );
  const group: ReturnType<typeof containerGroupFromRequirements> =
    containerGroupFromRequirements(requirements);
  const requiredCapabilities: string[] =
    requirements.requiredCapabilities === undefined
      ? []
      : stringListRequired(
          requirements.requiredCapabilities,
          "artifact required capabilities",
        );
  const recipe: Record<string, unknown> = object(
    parseJson(candidate.access_recipe_json, "artifact access recipe"),
  );
  const recipeProtocols: string[] = stringListRequired(
    recipe.accessProtocols,
    "artifact protocols",
  );
  const recipePorts: number[] =
    recipe.ports === undefined
      ? [22]
      : Array.isArray(recipe.ports) && recipe.ports.every(isIntegerPort)
        ? recipe.ports
        : [];
  const tartSshRecipeInvalid: boolean =
    contract.kind === "vm" &&
    candidate.backend_kind === "tart" &&
    (recipeProtocols.length !== 1 ||
      recipeProtocols[0] !== "ssh" ||
      recipePorts.length !== 1 ||
      recipePorts[0] !== 22 ||
      (typeof recipe.account === "string" &&
        !/^[a-z_][a-z0-9_-]{0,31}$/.test(recipe.account)));
  const accessProtocol: CandidateContract["access"]["protocol"] =
    contract.access.protocol;
  const supportsAccess: boolean =
    accessProtocol === "none"
      ? mode === "portainer" &&
        supportsContainerEntrypoint(requirements, recipe)
      : recipeProtocols.includes(accessProtocol) &&
        (mode !== "portainer" ||
          supportsNodeSshRecipe({ bootstrap: requirements.bootstrap }, recipe));
  return {
    minimum: {
      cpuMillis: Number(candidate.minimum_cpu_millis),
      memoryMiB: Number(candidate.minimum_memory_mib),
      scratchMiB: Number(candidate.minimum_scratch_mib),
    },
    gateway: group?.gateway.resources,
    requiredCapabilities,
    supportsAccess: supportsAccess && !tartSshRecipeInvalid,
  };
}

/**
 * Extracts the exact storage revision identifier frozen with the accepted request.
 * @param value - One frozen storage record.
 * @returns Its storage profile revision ID.
 */
function readStorageRevision(value: unknown): string {
  return String(object(value).storageProfileRevisionId);
}

/**
 * Identifies a proof with the persisted verified value.
 * @param entry - Name and value from normalized Node capability evidence.
 * @returns Whether the named capability has verified proof.
 */
function hasVerifiedCapability(entry: [string, unknown]): boolean {
  return entry[1] === "verified";
}

/**
 * Reads the capability name for the placement input.
 * @param entry - Verified capability field.
 * @returns The original capability name.
 */
function readCapabilityName(entry: [string, unknown]): string {
  return entry[0];
}

/**
 * Checks the existing safe-integer schema for a persisted recipe port.
 * @param value - A candidate image access port.
 * @returns Whether the recipe contains a safe integer.
 */
function isIntegerPort(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * Reads the execution mode from the persisted runtime configuration.
 * @param value - Frozen or current node configuration JSON.
 * @returns The registered mode, or unconfigured for an invalid configuration.
 */
export function executionMode(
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

/**
 * Projects shutdown and wake evidence from a machine observation.
 * @param candidate - Node candidate and parent machine facts.
 * @param now - Existing scheduling timestamp.
 * @returns Whether placement may wait for a verified wake.
 */
function machineCanWake(candidate: Row, now: number): boolean {
  const observation: WakeObservation = {
    observedPower: String(candidate.observed_power),
    desiredPower: String(candidate.desired_power),
    updatedAtMs: safeInteger(candidate.machine_updated_at_ms),
  };
  if (
    !wakeObservationEligible(observation, now) ||
    typeof candidate.machine_capabilities !== "string" ||
    typeof candidate.power_policy_json !== "string"
  ) {
    return false;
  }
  const capabilities: Record<string, unknown> = object(
    parseJson(candidate.machine_capabilities, "machine power capabilities"),
  );
  const policy: Record<string, unknown> = object(
    parseJson(candidate.power_policy_json, "machine power policy"),
  );
  return canScheduleWake(
    {
      observation,
      lifecycle: String(candidate.power_lifecycle),
      attempts: safeInteger(candidate.wake_attempt_count),
      policy: {
        enabled: policy.enabled === true,
        realActions: policy.dryRun === false,
        wakeOnDemand: policy.wakeOnDemand === true,
        forbidsForcedPowerOff: policy.permitForcedPhysicalPowerOff === false,
        maximumWakeAttempts:
          typeof policy.maximumWakeAttempts === "number"
            ? policy.maximumWakeAttempts
            : undefined,
      },
      capabilities: {
        routeVerified:
          typeof capabilities.wakeRouteRef === "string" &&
          capabilities.wakeRouteRef.length > 0 &&
          stringList(capabilities.verificationReportIds).length > 0,
        wakeFromSleep: capabilities.wakeFromSleep === "verified",
        coldBoot: capabilities.coldBoot === "verified",
        wakeWhilePossiblyOn: capabilities.wolWhilePossiblyOn === "verified",
      },
      shutdown: {
        outOfBandConfirmed:
          typeof candidate.out_of_band_evidence_id === "string" &&
          candidate.out_of_band_evidence_id.length > 0,
        accepted:
          safeInteger(candidate.shutdown_evidence) === 1 &&
          typeof candidate.power_cycle_id === "string" &&
          typeof candidate.power_transition_id === "string" &&
          typeof candidate.shutdown_operation_id === "string" &&
          typeof candidate.accepted_shutdown_receipt_id === "string" &&
          safeInteger(candidate.shutdown_accepted_at_ms) !== undefined,
        wakeNotBeforeMs: safeInteger(candidate.wake_not_before_ms),
        transitionDeadlineMs: safeInteger(
          candidate.power_transition_deadline_ms,
        ),
      },
    },
    now,
  );
}

/**
 * Preserves the existing safe SQLite integer projection for wake facts.
 * @param value - Number or bigint read from storage.
 * @returns A usable integer or undefined if absent or invalid.
 */
function safeInteger(value: unknown): number | undefined {
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value === "bigint")
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : undefined;
  return undefined;
}
