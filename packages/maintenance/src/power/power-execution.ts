import type { HostPowerEvent, PowerExecution } from "@hitchlet/contracts/admin";
import { evaluateMachineAdmission } from "@hitchlet/capacity";
import { powerReadyReasons } from "./power-execution-policy.js";
import type { PowerContext } from "./power-policy.js";

const shutdownObservationDelayMs: number = 120_000;
const hostEvidenceWindowMs: number = 30_000;
const idleObservationGapMs: number = 30_000;

/**
 * A typed set of machine fields written with a power-execution transition.
 * @property admission - Optional machine admission state.
 * @property desiredPower - Optional desired power state.
 * @property observedPower - Optional observed power state.
 * @property lifecycle - Optional machine power lifecycle state.
 * @property powerCycleId - Optional active power-cycle identifier.
 * @property powerTransitionId - Optional power transition identifier.
 * @property powerTransitionDeadlineMs - Optional transition deadline in milliseconds.
 * @property wakeAttemptCount - Optional reserved Wake-on-LAN attempt count.
 * @property wakeNotBeforeMs - Optional earliest next Wake-on-LAN attempt.
 * @property shutdownOperationId - Optional shutdown operation identifier.
 * @property acceptedShutdownReceiptId - Optional accepted shutdown receipt identifier.
 * @property shutdownAcceptedAtMs - Optional accepted shutdown time in milliseconds.
 * @property incrementMachineEpoch - Whether to increment the machine epoch.
 * @property incrementVersion - Whether to increment the machine version.
 */
export type PowerMachinePatch = {
  /** Optional machine admission state. */
  admission?: "enabled" | "draining";
  /** Optional desired power state. */
  desiredPower?: "unchanged" | "on" | "off";
  /** Optional observed power state. */
  observedPower?: "on" | "off" | "unknown";
  /** Optional machine power lifecycle state. */
  lifecycle?: "idle" | "draining" | "shutdown_requested" | "off_expected" | "waking" | "unknown";
  /** Optional active power-cycle identifier. */
  powerCycleId?: string | null;
  /** Optional power transition identifier. */
  powerTransitionId?: string | null;
  /** Optional transition deadline in milliseconds. */
  powerTransitionDeadlineMs?: number | null;
  /** Optional reserved Wake-on-LAN attempt count. */
  wakeAttemptCount?: number;
  /** Optional earliest next Wake-on-LAN attempt. */
  wakeNotBeforeMs?: number | null;
  /** Optional shutdown operation identifier. */
  shutdownOperationId?: string | null;
  /** Optional accepted shutdown receipt identifier. */
  acceptedShutdownReceiptId?: string | null;
  /** Optional accepted shutdown time in milliseconds. */
  shutdownAcceptedAtMs?: number | null;
  /** Whether to increment the machine epoch. */
  incrementMachineEpoch?: boolean;
  /** Whether to increment the machine version. */
  incrementVersion?: boolean;
};

/** Describes a typed machine field update. */
export interface PowerMachinePatchEffect
{
  /** Discriminant for a machine field update. */
  type: "machine.patch";
  /** Fields to update on the machine. */
  patch: PowerMachinePatch;
}

/** Describes an atomic machine drain reservation. */
export interface PowerMachineBeginDrainEffect
{
  /** Discriminant for beginning a machine drain. */
  type: "machine.begin-drain";
  /** Power cycle that owns the drain. */
  cycleId: string;
  /** Deadline for the drain transition. */
  deadlineMs: number;
}

/** Describes the durable shutdown command queued for a host agent. */
export interface PowerShutdownCommandEffect
{
  /** Discriminant for queuing a shutdown command. */
  type: "agent-command.enqueue-shutdown";
  /** Power cycle and operation identifier. */
  cycleId: string;
  /** Safety guard digest bound to the cycle. */
  guardHash: string;
  /** Request idempotency digest. */
  requestHash: string;
  /** Target host agent. */
  agentId: string;
  /** Controller epoch bound to the command. */
  controllerEpoch: number;
  /** Machine epoch bound to the command. */
  machineEpoch: number;
  /** Command expiry time. */
  deadlineMs: number;
  /** Command creation time. */
  createdAtMs: number;
}

/** Describes the accepted shutdown receipt persisted from the host agent. */
export interface PowerAcceptedReceiptEffect
{
  /** Discriminant for recording an accepted shutdown receipt. */
  type: "agent-receipt.accepted";
  /** New receipt identifier. */
  receiptId: string;
  /** Source command identifier. */
  commandId: string;
  /** Host agent that accepted the command. */
  agentId: string;
  /** Host agent boot identifier. */
  agentBootId: string;
  /** Request digest copied from the command. */
  requestHash: string;
  /** Safe accepted receipt result. */
  result: PowerAcceptedReceiptResult;
  /** Time the agent observed the action. */
  observedAtMs: number;
  /** Time the controller received the receipt. */
  receivedAtMs: number;
}

/** Describes idle-cycle invalidation caused by releasing a maintenance Hold. */
export interface PowerMaintenanceHoldReleaseEffect
{
  /** Discriminant for invalidating an idle power evaluation. */
  type: "maintenance-hold.release-invalidates-idle-power";
  /** Machine whose idle power condition must be invalidated. */
  machineId: string;
  /** Consumer that released the Hold. */
  consumerId: string;
  /** Request identifier used for durable audit entries. */
  requestId: string;
  /** New condition key that forces a fresh idle observation window. */
  conditionKey: string;
  /** Time in milliseconds used by the hold transaction. */
  now: number;
}

/** Safe receipt payload recorded when the host accepts a shutdown command. */
export interface PowerAcceptedReceiptResult
{
  /** Indicates that the host accepted the command. */
  accepted: true;
  /** Indicates that force shutdown was not requested. */
  force: false;
  /** Power cycle associated with the accepted command. */
  cycleId: string;
}

/** A persistence effect emitted by a power-domain decision. */
export type PowerExecutionEffect =
  | PowerMachinePatchEffect
  | PowerMachineBeginDrainEffect
  | PowerShutdownCommandEffect
  | PowerAcceptedReceiptEffect
  | PowerMaintenanceHoldReleaseEffect;

/**
 * The result of applying one power-execution lifecycle action.
 * @property execution - The updated execution state.
 * @property effects - Persistence effects that must commit with the state.
 */
export interface PowerExecutionTransition
{
  /**
   * Updated execution state.
   */
  execution: PowerExecution;
  /**
   * Persistence effects that must commit with the state.
   */
  effects: PowerExecutionEffect[];
}

/** A domain decision from observing an execution after requesting shutdown. */
type PowerObservationDecision =
  | {
    /** A normal transition, or an authorized WOL attempt to dispatch after commit. */
    readonly action: "commit" | "wake";
    /** State and typed writes that must commit together. */
    readonly transition: PowerExecutionTransition;
  }
  | {
    /** A new safety observation requires cancellation. */
    readonly action: "cancel";
    /** Operator-facing reason for the cancellation. */
    readonly reason: string;
  }
  | {
    /** Neither state nor external work is due. */
    readonly action: "wait";
  };

/** A Host handshake outcome selected from authenticated Host facts and lifecycle state. */
export type HostPowerHandshakeDecision =
    | HostPowerFinishCancellationDecision
    | HostPowerCancelDirectiveDecision
    | HostPowerIgnoreDecision
    | HostPowerCancelDecision
    | HostPowerPrepareDecision
    | HostPowerCommitDecision
    | HostPowerAcceptedDecision;

/** Host confirmed an explicit cancellation. */
export interface HostPowerFinishCancellationDecision
{
    /** Decision identifier. */
    readonly action: "finish-cancellation";
}

/** Controller must repeat the explicit cancel directive. */
export interface HostPowerCancelDirectiveDecision
{
    /** Decision identifier. */
    readonly action: "cancel-directive";
}

/** Event does not advance this lifecycle. */
export interface HostPowerIgnoreDecision
{
    /** Decision identifier. */
    readonly action: "ignore";
}

/** Host event invalidates the current execution. */
export interface HostPowerCancelDecision
{
    /** Decision identifier. */
    readonly action: "cancel";
    /** Reason recorded for cancellation. */
    readonly reason: string;
    /** Whether the Host should receive a cancel directive. */
    readonly respondWithCancel: boolean;
}

/** Host should prepare the final shutdown check. */
export interface HostPowerPrepareDecision
{
    /** Decision identifier. */
    readonly action: "prepare";
    /** Latest time for the Host to prepare the shutdown. */
    readonly expiresAtMs: number;
}

/** Prepared Host token is ready for one commit delivery. */
export interface HostPowerCommitDecision
{
    /** Decision identifier. */
    readonly action: "commit";
    /** Lifecycle transition to persist atomically. */
    readonly transition: PowerExecutionTransition;
}

/** Host accepted the shutdown command. */
export interface HostPowerAcceptedDecision
{
    /** Decision identifier. */
    readonly action: "accepted";
    /** Lifecycle transition containing the accepted receipt. */
    readonly transition: PowerExecutionTransition;
}

/**
 * Owns legal lifecycle transitions for one persisted power execution.
 */
export class PowerExecutionLifecycle
{
  /**
   * Determines whether a new power execution may be initiated from current installation and Host facts.
   * @param input - Trusted installation, maintenance, demand, Host, and operation facts.
   * @returns Whether a cycle can start under the current observed conditions.
   */
  public canStart(input: {
    /** Whether trusted installation configuration enables native power. */
    readonly enabled: boolean;
    /** Whether this is a qualification cycle that may establish verification. */
    readonly qualification: boolean;
    /** Whether the current installation binding passed qualification. */
    readonly verified: boolean;
    /** Whether maintenance is active, storage is healthy, and recovery is clear. */
    readonly maintenanceReady: boolean;
    /** Whether queued demands currently exist. */
    readonly hasDemand: boolean;
    /** Whether current Host evidence is authenticated and has an OS boot identifier. */
    readonly hostAuthenticated: boolean;
    /** Whether the observed Host identity matches the installed Agent. */
    readonly hostMatchesAgent: boolean;
    /** Whether machine admission currently permits work. */
    readonly machineEnabled: boolean;
    /** Whether an unresolved power execution already exists. */
    readonly hasPowerOperation: boolean;
  }): boolean
  {
    return input.enabled &&
      (input.qualification || input.verified) &&
      input.maintenanceReady &&
      !input.hasDemand &&
      input.hostAuthenticated &&
      input.hostMatchesAgent &&
      input.machineEnabled &&
      !input.hasPowerOperation;
  }

  /**
   * Determines whether a requested wake is legal for the current execution.
   * @param current - Current execution state.
   * @param now - Current time in milliseconds.
   * @returns Whether the accepted shutdown has aged enough for an explicit wake request.
   */
  public canRequestWake(current: PowerExecution, now: number): boolean
  {
    return ["off_expected", "waking"].includes(current.phase) &&
      current.acceptedReceiptId !== null &&
      current.acceptedAtMs !== null &&
      Boolean(current.acceptedAtMs) &&
      now - current.acceptedAtMs >= 120_000;
  }

  /**
   * Determines whether a queued demand may wake an expected-off machine automatically.
   * @param input - Execution phase, demand, trusted automatic setting, qualification, and current fence facts.
   * @returns Whether automatic wake work may be requested.
   */
  public canWakeOnDemand(input: {
    /** Current execution phase. */
    readonly phase: string;
    /** Whether any queued demand remains eligible. */
    readonly hasEligibleDemand: boolean;
    /** Whether trusted installation configuration permits automatic wake. */
    readonly automatic: boolean;
    /** Whether the exact installation binding remains qualified. */
    readonly verified: boolean;
    /** Whether execution and machine epochs still match. */
    readonly fenced: boolean;
  }): boolean
  {
    return input.phase === "off_expected" &&
      input.hasEligibleDemand &&
      input.automatic &&
      input.verified &&
      input.fenced;
  }

  /**
   * Determines whether cancellation may finish as expected-off to resume an accepted wake demand.
   * @param input - Cancellation state, Host freshness facts, queued demand, and installation eligibility.
   * @returns Whether the cancellation observation can transition to expected-off.
   */
  public canResumeWakeAfterCancellation(input: {
    /** Whether the original shutdown requested wake-on-demand resumption. */
    readonly resumeWakeOnDemand: boolean;
    /** Whether Host evidence permits treating the machine as expected-off. */
    readonly canExpectOff: boolean;
    /** Whether an eligible queued demand remains. */
    readonly hasEligibleDemand: boolean;
    /** Whether trusted installation configuration permits automatic wake. */
    readonly automatic: boolean;
    /** Whether the exact installation binding remains qualified. */
    readonly verified: boolean;
  }): boolean
  {
    return input.resumeWakeOnDemand &&
      input.canExpectOff &&
      input.hasEligibleDemand &&
      input.automatic &&
      input.verified;
  }

  /**
   * Selects the lifecycle response to an authenticated Host power event.
   * @param input - Current execution, Host event, safety result, time, and receipt identity.
   * @returns The state transition or directive action for the backend to persist or return.
   */
  public decideHostEvent(input: {
    /** Current execution. */
    readonly current: PowerExecution;
    /** Authenticated Host event. */
    readonly event: HostPowerEvent;
    /** Whether current controller safety and execution fences still match. */
    readonly safetyValid: boolean;
    /** Current time in milliseconds. */
    readonly now: number;
    /** New receipt identifier allocated by the backend. */
    readonly receiptId: string;
  }): HostPowerHandshakeDecision
  {
    const current: PowerExecution = input.current;
    const event: HostPowerEvent = input.event;
    if (current.phase === "cancel_pending")
    {
      return event.event === "cancelled" ? { action: "finish-cancellation" } : { action: "cancel-directive" };
    }
    if (
      event.event === "cancelled" &&
      event.cycleId === current.id &&
      event.osBootId === current.bootId &&
      ["draining", "committing", "shutdown_requested"].includes(current.phase)
    )
    {
      return { action: "finish-cancellation" };
    }
    if (["idle", "shutdown_requested", "off_expected", "waking"].includes(current.phase))
    {
      return { action: "ignore" };
    }
    if (current.phase === "draining" && (current.deadlineMs === null || input.now >= current.deadlineMs))
    {
      return { action: "cancel", reason: "Shutdown preparation deadline elapsed", respondWithCancel: true };
    }
    if (!input.safetyValid)
    {
      return { action: "cancel", reason: "Final controller safety recheck failed", respondWithCancel: true };
    }
    if (event.event === "rejected")
    {
      return { action: "cancel", reason: "Host refused local final check", respondWithCancel: false };
    }
    if (current.phase === "draining")
    {
      if (event.event === "prepared" && event.token)
      {
        return { action: "commit", transition: this.markCommitting(current, input.now, event.token) };
      }
      return { action: "prepare", expiresAtMs: Math.min(input.now + 5000, current.deadlineMs ?? input.now) };
    }
    if (
      event.event === "accepted" &&
      current.phase === "committing" &&
      event.token === current.token &&
      current.tokenExpiresAtMs !== null &&
      input.now <= current.tokenExpiresAtMs
    )
    {
      return {
        action: "accepted",
        transition: this.acceptShutdown(current, {
          now: input.now,
          receiptId: input.receiptId,
          agentBootId: event.bootId,
          observedAtMs: input.now,
          receivedAtMs: input.now,
        }),
      };
    }
    return { action: "ignore" };
  }

  /**
   * Records an authorized wake request without extending the original cycle deadline.
   * @param current - Current power execution.
   * @param now - Current time in milliseconds.
   * @param requestedDeadlineMs - Optional caller deadline.
   * @returns The waking execution.
   */
  public requestWake(current: PowerExecution, now: number, requestedDeadlineMs: number | undefined): PowerExecutionTransition
  {
    return {
      execution: {
        ...current,
        version: current.version + 1,
        updatedAtMs: now,
        phase: "waking",
        deadlineMs: Math.min(current.deadlineMs ?? Infinity, requestedDeadlineMs ?? Infinity, now + 300000),
      },
      effects: [],
    };
  }

  /**
   * Records the host's prepared token for a single commit delivery.
   * @param current - Current power execution.
   * @param now - Current time in milliseconds.
   * @param token - Prepared host token.
   * @returns The committing execution.
   */
  public markCommitting(current: PowerExecution, now: number, token: string): PowerExecutionTransition
  {
    return {
      execution: {
        ...current,
        version: current.version + 1,
        updatedAtMs: now,
        phase: "committing",
        token,
        tokenExpiresAtMs: Math.min(now + 5000, current.deadlineMs ?? now),
      },
      effects: [],
    };
  }

  /**
   * Records accepted shutdown and emits receipt plus machine effects atomically.
   * @param current - Current power execution.
   * @param input - Receipt identity and host observation facts.
   * @returns The shutdown-requested execution and persistence effects.
   */
  public acceptShutdown(current: PowerExecution, input: {
    /** Current controller time. */
    now: number;
    /** New accepted receipt identifier. */
    receiptId: string;
    /** Host boot identifier. */
    agentBootId: string;
    /** Receipt observed time. */
    observedAtMs: number;
    /** Receipt controller-received time. */
    receivedAtMs: number;
  }): PowerExecutionTransition
  {
    const execution: PowerExecution = {
      ...current,
      version: current.version + 1,
      updatedAtMs: input.now,
      phase: "shutdown_requested",
      acceptedAtMs: input.now,
      acceptedReceiptId: input.receiptId,
      observedPower: "unknown",
      token: null,
      tokenExpiresAtMs: null,
    };
    return {
      execution,
      effects: [
        {
          type: "agent-receipt.accepted",
          receiptId: input.receiptId,
          commandId: current.id,
          agentId: current.agentId,
          agentBootId: input.agentBootId,
          requestHash: current.bindingHash,
          result: { accepted: true, force: false, cycleId: current.id },
          observedAtMs: input.observedAtMs,
          receivedAtMs: input.receivedAtMs,
        },
        {
          type: "machine.patch",
          patch: {
            lifecycle: "shutdown_requested",
            desiredPower: "off",
            observedPower: "unknown",
            shutdownOperationId: current.id,
            acceptedShutdownReceiptId: input.receiptId,
            shutdownAcceptedAtMs: input.now,
            wakeNotBeforeMs: input.now + shutdownObservationDelayMs,
          },
        },
      ],
    };
  }
  /**
   * Moves a power execution to manual inspection without another shutdown request.
   * @param current - Current power execution.
   * @param now - Current time in milliseconds.
   * @param reason - Explanation recorded for the operator.
   * @param updateMachine - Whether this execution owns the machine drain.
   * @returns The manual execution and optional machine state effect.
   */
  public markManual(current: PowerExecution, now: number, reason: string, updateMachine: boolean): PowerExecutionTransition
  {
    const execution: PowerExecution = {
      ...current,
      version: current.version + 1,
      updatedAtMs: now,
      phase: "manual",
      observedPower: "unknown",
      reasons: [reason],
    };
    const effects: PowerExecutionEffect[] = updateMachine
      ? [{ type: "machine.patch", patch: { lifecycle: "unknown", observedPower: "unknown" } }]
      : [];
    return { execution, effects };
  }

  /**
   * Determines whether an accepted shutdown has had time to settle without a new Host observation.
   * @param current - Current power execution with its accepted receipt.
   * @param hostReceivedAtMs - Time of the last Host observation, if available.
   * @param now - Time at which the controller evaluates the evidence.
   * @returns Whether the accepted shutdown can be treated as expected off.
   */
  public canExpectOff(current: PowerExecution, hostReceivedAtMs: number | undefined, now: number): boolean
  {
    return current.acceptedReceiptId !== null &&
      current.acceptedAtMs !== null &&
      now - current.acceptedAtMs >= shutdownObservationDelayMs &&
      hostReceivedAtMs !== undefined &&
      now - hostReceivedAtMs > hostEvidenceWindowMs;
  }

  /**
   * Evaluates Host readiness and safety after requesting shutdown.
   * @param current - Original shutdown, expected-off or wake execution.
   * @param context - Current admission, Host, capacity and operation observations.
   * @param shutdownReasons - Current safety exclusions from the controller's observations.
   * @param now - Evaluation time in milliseconds.
   * @returns The state transition, cancellation, wake or wait decision to execute.
   */
  public observeAfterShutdown(current: PowerExecution, context: PowerContext, shutdownReasons: readonly string[], now: number): PowerObservationDecision
  {
    const host: PowerContext["admission"]["observation"] = context.admission.observation;
    const freshHost: boolean = evaluateMachineAdmission(context.admission, now).hostObservation.state === "fresh";
    const acceptedAtMs: number = current.acceptedAtMs ?? now;
    const bootId: string | undefined = host?.snapshot.osBootId;
    const sameBootOnline: boolean = freshHost && host?.authenticated === true && bootId === current.bootId;
    if (current.phase === "waking" && current.wakeAttempts > 0 && freshHost && host?.authenticated &&
        bootId !== undefined && bootId !== current.bootId && Date.parse(host.snapshot.observedAt) > acceptedAtMs &&
        powerReadyReasons(context, now).length === 0)
    {
      return { action: "commit", transition: this.markReady(current, now, bootId) };
    }
    if ((current.phase === "off_expected" || current.phase === "waking") && sameBootOnline)
    {
      return { action: "cancel", reason: "Fresh same-boot online evidence invalidated expected-off" };
    }
    if (context.admission.claims.length || context.admission.holds.length || context.operations.some(
      (operation: PowerContext["operations"][number]): boolean => operation.kind !== "power.execution" && ["planned", "running", "unknown"].includes(operation.state),
    ))
    {
      return { action: "cancel", reason: "New claim, Hold or unresolved operation cancelled power cycle" };
    }
    if (sameBootOnline && host && host.receivedAtMs > acceptedAtMs &&
        shutdownReasons.some((reason: string): boolean => !reason.includes("Node")))
    {
      return { action: "cancel", reason: "New online safety evidence invalidated shutdown" };
    }
    if (current.deadlineMs !== null && now >= current.deadlineMs)
    {
      return { action: "commit", transition: this.markManual(current, now, "Original cycle deadline exhausted; inspect without another shutdown", true) };
    }
    if (current.phase === "shutdown_requested" && this.canExpectOff(current, host?.receivedAtMs, now))
    {
      return { action: "commit", transition: this.expectOff(current, now) };
    }
    const wake: PowerExecutionTransition | undefined = this.reserveWakeAttempt(current, now);
    return wake ? { action: "wake", transition: wake } : { action: "wait" };
  }

  /**
   * Advances an accepted shutdown to expected-off after the observation timeout.
   * @param current - Current power execution.
   * @param now - Current time in milliseconds.
   * @returns The expected-off execution and machine effect.
   */
  public expectOff(current: PowerExecution, now: number): PowerExecutionTransition
  {
    return {
      execution: {
        ...current,
        version: current.version + 1,
        updatedAtMs: now,
        phase: "off_expected",
        observedPower: "unknown",
      },
      effects: [{ type: "machine.patch", patch: { lifecycle: "off_expected", observedPower: "unknown" } }],
    };
  }

  /**
   * Records readiness after a fresh boot observation.
   * @param current - Current power execution.
   * @param now - Current time in milliseconds.
   * @param bootId - Newly observed operating-system boot identifier.
   * @returns The ready execution and machine restoration effect.
   */
  public markReady(current: PowerExecution, now: number, bootId: string): PowerExecutionTransition
  {
    return {
      execution: {
        ...current,
        version: current.version + 1,
        updatedAtMs: now,
        phase: "ready",
        observedPower: "on",
        recoveredBootId: bootId,
        reasons: [],
      },
      effects: [{
        type: "machine.patch",
        patch: {
          admission: "enabled",
          desiredPower: "on",
          observedPower: "on",
          lifecycle: "idle",
          incrementMachineEpoch: true,
          incrementVersion: true,
        },
      }],
    };
  }

  /**
   * Updates the idle observation and begins draining if all observed idle time is continuous.
   * @param input - Existing power cycle and the observed safety and timing facts.
   * @returns The refreshed idle state or the atomic transition to a drain.
   */
  public observeIdle(input: {
    /** Current power cycle. */
    current: PowerExecution;
    /** Evaluation time in milliseconds. */
    now: number;
    /** Write time for a refreshed idle observation. */
    writeAtMs: number;
    /** Current safety exclusions. */
    reasons: string[];
    /** Identity of the evaluated safety conditions. */
    conditionKey: string;
    /** Most recent Host observation time, if available. */
    hostReceivedAtMs: number | undefined;
    /** Configured idle time required to start draining. */
    idleSeconds: number;
  }): PowerExecutionTransition
  {
    const { current, now, writeAtMs, reasons, conditionKey, hostReceivedAtMs, idleSeconds }: typeof input = input;
    const awaitsQualificationObservation: boolean = current.qualification && current.onlineWolAtMs !== null &&
      (hostReceivedAtMs === undefined || hostReceivedAtMs <= current.onlineWolAtMs);
    let idleSinceMs: number | null = null;
    if (reasons.length === 0 && !awaitsQualificationObservation)
    {
      const continuous: boolean = conditionKey === current.conditionKey && now - current.lastEvaluationAtMs <= idleObservationGapMs;
      idleSinceMs = continuous ? (current.idleSinceMs ?? now) : now;
    }
    const observed: Pick<PowerExecution, "reasons" | "conditionKey" | "lastEvaluationAtMs" | "idleSinceMs"> = {
      reasons, conditionKey, lastEvaluationAtMs: now, idleSinceMs,
    };
    if (idleSinceMs !== null && now - idleSinceMs >= idleSeconds * 1000)
    {
      const transition: PowerExecutionTransition = this.beginDrain(current, now);
      return { ...transition, execution: { ...transition.execution, ...observed } };
    }
    return {
      execution: { ...current, ...observed, version: current.version + 1, updatedAtMs: writeAtMs },
      effects: [],
    };
  }

  /**
   * Starts the durable drain and shutdown command after the idle threshold.
   * @param current - Current power execution.
   * @param now - Current time in milliseconds.
   * @returns The draining execution and ordered machine/agent effects.
   */
  public beginDrain(current: PowerExecution, now: number): PowerExecutionTransition
  {
    const deadlineMs: number = now + 300000;
    const execution: PowerExecution = {
      ...current,
      version: current.version + 1,
      updatedAtMs: now,
      machineEpoch: current.machineEpoch + 1,
      machineVersion: current.machineVersion + 1,
      phase: "draining",
      deadlineMs,
    };
    return {
      execution,
      effects: [
        { type: "machine.begin-drain", cycleId: current.id, deadlineMs },
        {
          type: "agent-command.enqueue-shutdown",
          cycleId: current.id,
          guardHash: current.guardHash,
          requestHash: current.bindingHash,
          agentId: current.agentId,
          controllerEpoch: current.controllerEpoch,
          machineEpoch: execution.machineEpoch,
          deadlineMs,
          createdAtMs: now,
        },
      ],
    };
  }

  /**
   * Determines whether an automatic cycle may start for the current installation.
   * @param input - Installation flags, qualification, and current execution history.
   * @returns True only when enabled, verified, automatic, and without active work.
   */
  public shouldStartAutomatic(input: {
    /** Whether this machine has power execution enabled. */
    enabled: boolean;
    /** Whether this installation permits automatic cycles. */
    automatic: boolean;
    /** Whether the exact installation binding is verified. */
    verified: boolean;
    /** Existing executions for this machine. */
    executions: PowerExecution[];
  }): boolean
  {
    return (
      input.enabled &&
      input.automatic &&
      input.verified &&
      input.executions.every((execution: PowerExecution) =>
        ["ready", "cancelled", "manual"].includes(execution.phase),
      )
    );
  }

  /**
   * Reserves one bounded Wake-on-LAN retry and its next eligible time.
   * @param current - Current power execution.
   * @param now - Current time in milliseconds.
   * @returns The next execution and typed effect, or undefined when no retry is due.
   */
  public reserveWakeAttempt(
    current: PowerExecution,
    now: number,
  ): PowerExecutionTransition | undefined
  {
    if (
      current.phase !== "waking" ||
      current.wakeAttempts >= 3 ||
      (current.nextWakeAtMs !== null && now < current.nextWakeAtMs)
    )
    {
      return undefined;
    }
    const nextWakeAtMs: number = now + 30000;
    const execution: PowerExecution = {
      ...current,
      version: current.version + 1,
      updatedAtMs: now,
      wakeAttempts: current.wakeAttempts + 1,
      nextWakeAtMs,
    };
    return {
      execution,
      effects: [
        {
          type: "machine.patch",
          patch: {
            lifecycle: "waking",
            wakeAttemptCount: execution.wakeAttempts,
            wakeNotBeforeMs: nextWakeAtMs,
          },
        },
      ],
    };
  }

  /**
   * Invalidates an idle power evaluation when a maintenance Hold is released.
   * @param input - Machine, actor, invalidation key, and transaction time.
   * @returns The typed domain effect for the hold transaction.
   */
  public invalidateIdleForMaintenanceHold(input: {
    /** Machine associated with the Hold. */
    machineId: string;
    /** Consumer that released the Hold. */
    consumerId: string;
    /** Request identifier used for durable audit entries. */
    requestId: string;
    /** Condition key that starts a new idle observation period. */
    conditionKey: string;
    /** Time in milliseconds shared by all writes in the transaction. */
    now: number;
  }): PowerMaintenanceHoldReleaseEffect
  {
    return {
      type: "maintenance-hold.release-invalidates-idle-power",
      ...input,
    };
  }

  /**
   * Records cancellation and releases a machine drain only when it is still owned.
   * @param input - The current execution, reason, time, and drain ownership fact.
   * @returns The next execution and effects to commit atomically.
   */
  public cancel(input: {
    /** Current power execution. */
    execution: PowerExecution;
    /** Current time in milliseconds. */
    now: number;
    /** Reason recorded for cancellation. */
    reason: string;
    /** Whether an accepted demand may resume wake-on-demand. */
    resumeWakeOnDemand: boolean;
    /** Whether the execution still owns the machine drain. */
    restoreMachine: boolean;
  }): PowerExecutionTransition
  {
    const current: PowerExecution = input.execution;
    const execution: PowerExecution = {
      ...current,
      version: current.version + 1,
      updatedAtMs: input.now,
      reasons: [input.reason],
      cancelRequestedAtMs: input.now,
      resumeWakeOnDemand:
        input.resumeWakeOnDemand && current.acceptedReceiptId !== null,
      token: null,
      tokenExpiresAtMs: null,
      phase: [
        "committing",
        "shutdown_requested",
        "off_expected",
        "waking",
        "cancel_pending",
      ].includes(current.phase)
        ? "cancel_pending"
        : "cancelled",
    };
    const effects: PowerExecutionEffect[] = [];
    if (execution.phase === "cancelled" && input.restoreMachine)
    {
      effects.push({
        type: "machine.patch",
        patch: {
          admission: "enabled",
          desiredPower: "unchanged",
          lifecycle: "idle",
          incrementMachineEpoch: true,
          incrementVersion: true,
        },
      });
    }
    return { execution, effects };
  }

  /**
   * Finishes a confirmed cancellation without erasing accepted receipt history.
   * @param current - The current power execution.
   * @param now - The current time in milliseconds.
   * @param restoreMachine - Whether this execution still owns the machine drain.
   * @returns The next execution and effects to commit atomically.
   */
  public finishCancellation(
    current: PowerExecution,
    now: number,
    restoreMachine: boolean,
  ): PowerExecutionTransition
  {
    const execution: PowerExecution = {
      ...current,
      version: current.version + 1,
      updatedAtMs: now,
      phase: "cancelled",
      token: null,
      tokenExpiresAtMs: null,
      cancelRequestedAtMs: current.cancelRequestedAtMs ?? now,
      resumeWakeOnDemand: false,
      observedPower: "on",
      reasons: current.reasons.length
        ? current.reasons
        : ["Host confirmed normal shutdown cancellation"],
    };
    const effects: PowerExecutionEffect[] = restoreMachine
      ? [
          {
            type: "machine.patch",
            patch: {
              admission: "enabled",
              desiredPower: "unchanged",
              observedPower: "on",
              lifecycle: "idle",
              incrementMachineEpoch: true,
              incrementVersion: true,
            },
          },
        ]
      : [];
    return { execution, effects };
  }
}
