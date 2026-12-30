import {
  type RuntimeNetworkCommand,
  type RuntimeNetworkResult,
} from "@hitchlet/contracts/internal";
import { FileJournal, type JournalAllocation } from "./journal.js";
import { isFixedCommandTimeout, withCommandDeadline } from "./command-exec.js";
import { LocalEngine } from "./engine.js";
import type { Firewall } from "./firewall.js";
import {
  assertRuntimeNetworkCommand,
  hashRuntimeNetworkValue,
} from "./network.js";

// Bind ownership, Engine, bridge, grant, ports and frozen Profile. Command
// versions and the current platform deny list can change during recovery.
// Container identity is checked separately before the empty inventory pass.
function prestartScope(plan: RuntimeNetworkCommand["plan"]): string {
  const {
    operationId,
    controlVersion,
    containerIds,
    managementDeny,
    effectiveDenyRevisionId,
    expectedRulesetHash,
    ...scope
  } = plan;
  return hashRuntimeNetworkValue(scope);
}

export type WorkerConfig = Readonly<{
  installationId: string;
  runtimeIdentityId: string;
  agentId: string;
}>;

type CommandOutcome = Readonly<{
  status: RuntimeNetworkResult["status"];
  rulesetHash: string | null;
  preservePendingCommand: boolean;
}>;

export class NetworkWorker {
  constructor(
    private readonly config: WorkerConfig,
    private readonly journal: FileJournal,
    private readonly engine: LocalEngine,
    private readonly firewall: Firewall,
  ) {}

  execute(command: RuntimeNetworkCommand): Promise<RuntimeNetworkResult> {
    return this.journal.serialize(() =>
      withCommandDeadline(Date.parse(command.deadline), () =>
        this.run(command),
      ),
    );
  }

  private async run(
    command: RuntimeNetworkCommand,
  ): Promise<RuntimeNetworkResult> {
    const plan = command.plan;
    assertRuntimeNetworkCommand(command, this.config);
    await this.advanceControllerEpoch(command.controllerEpoch);
    const prior = this.journal.commandMap[command.commandId];
    if (prior) {
      if (prior.hash !== command.contentHash)
        throw new Error("Command id was replayed with different content");
      if (prior.result) return prior.result;
    }
    const allocation = await this.claimCommand(command);
    const outcome = await this.executeCommand(command, allocation);
    const value: RuntimeNetworkResult = {
      commandId: command.commandId,
      operationId: command.operationId,
      allocationId: command.allocationId,
      generation: command.generation,
      nativeEngineId: outcome.status === "unknown" ? null : plan.nativeEngineId,
      status: outcome.status,
      rulesetHash: outcome.rulesetHash,
      verifiedAt: new Date().toISOString(),
    };
    await this.recordResult(command, value, outcome.preservePendingCommand);
    return value;
  }

  private async advanceControllerEpoch(controllerEpoch: number): Promise<void> {
    if (controllerEpoch < this.journal.epoch)
      throw new Error("Stale controller epoch");
    if (controllerEpoch > this.journal.epoch) {
      this.journal.setEpoch(controllerEpoch);
      await this.journal.save();
    }
  }

  private async claimCommand(
    command: RuntimeNetworkCommand,
  ): Promise<JournalAllocation | undefined> {
    const plan = command.plan;
    const deadlineMs = Date.parse(command.deadline);
    if (deadlineMs > Date.now() + 86400000)
      throw new Error("Runtime command lifetime exceeds one day");
    if (deadlineMs <= Date.now()) throw new Error("Command deadline expired");
    const allocation = this.journal.allocationMap[plan.allocationId];
    if (
      allocation &&
      (plan.generation < allocation.generation ||
        (plan.generation === allocation.generation &&
          plan.controlVersion < allocation.controlVersion))
    ) {
      throw new Error("Stale allocation generation or control version");
    }
    this.journal.setCommand(command.commandId, {
      hash: command.contentHash,
      notAfterMs: deadlineMs,
      allocationId: command.allocationId,
    });
    await this.journal.save();
    return allocation;
  }

  private async executeCommand(
    command: RuntimeNetworkCommand,
    allocation: JournalAllocation | undefined,
  ): Promise<CommandOutcome> {
    const plan = command.plan;
    if (command.kind === "network.ensure") {
      await this.engine.assertEngine();
      if (
        allocation &&
        allocation.generation === plan.generation &&
        allocation.state !== "active"
      )
        throw new Error("Revoked allocation generation cannot be re-enabled");
      if (
        allocation &&
        plan.generation > allocation.generation &&
        allocation.state !== "removed"
      )
        throw new Error("Previous allocation generation has not been removed");
      const local = await this.engine.inspectAllocation(plan, {
        enforceIPv6: true,
        enforceBridgeNetfilter: true,
      });
      const rulesetHash = await this.firewall.apply(
        plan,
        local.bridge,
        local.gateway,
      );
      this.journal.setAllocation(plan.allocationId, {
        generation: plan.generation,
        controlVersion: plan.controlVersion,
        state: "active",
        rulesetHash,
      });
      return {
        status: "installed",
        rulesetHash,
        preservePendingCommand: false,
      };
    }
    if (command.kind === "network.inspect") {
      try {
        await this.engine.assertEngine();
        const local = await this.engine.inspectAllocation(plan);
        const rulesetHash = await this.firewall.inspect(
          plan,
          local.bridge,
          local.gateway,
        );
        return {
          status: rulesetHash ? "present" : "unknown",
          rulesetHash,
          preservePendingCommand: false,
        };
      } catch (error) {
        return {
          status: "unknown",
          rulesetHash: null,
          preservePendingCommand: isFixedCommandTimeout(error),
        };
      }
    }
    if (command.kind === "network.revoke") {
      await this.engine.assertEngine();
      // Preserve eligibility across a failed revoke without granting it to
      // an active generation or a legacy tombstone on the next attempt.
      const first =
        !allocation ||
        (allocation.state === "removed" &&
          allocation.generation < plan.generation);
      const previous =
        allocation?.generation === plan.generation &&
        allocation.state === "revoked"
          ? allocation.prestartRevoke
          : undefined;
      const pending =
        first && plan.containerIds.length === 1 && !plan.memberLinks
          ? {
              scopeHash: prestartScope(plan),
              containerId: plan.containerIds[0]!,
              verified: false,
            }
          : previous;
      if (previous && previous.scopeHash !== prestartScope(plan))
        throw new Error("Pre-start revocation scope changed");
      const prestartRevoke =
        pending &&
        !plan.memberLinks &&
        ((plan.containerIds.length === 1 &&
          plan.containerIds[0] === pending.containerId) ||
          (plan.containerIds.length === 0 && pending.verified === true))
          ? pending
          : undefined;
      const tombstone: JournalAllocation = {
        generation: plan.generation,
        controlVersion: Math.max(
          plan.controlVersion,
          allocation?.controlVersion ?? 0,
        ),
        state: "revoked",
        rulesetHash: plan.expectedRulesetHash,
        ...(pending && { prestartRevoke: pending }),
      };
      this.journal.setAllocation(plan.allocationId, tombstone);
      await this.journal.save(); // Durable tombstone precedes firewall side effects and blocks late ensure after restart.
      const local = await this.engine.inspectAllocation(plan, {
        enforceIPv6: true,
        enforceBridgeNetfilter: true,
        ...(prestartRevoke && { prestartRevoke: true }),
      });
      const rulesetHash = await this.firewall.revoke(
        plan,
        local.bridge,
        local.gateway,
      );
      if (pending) {
        // Commit the verified exception together with the command receipt.
        const { prestartRevoke: _candidate, ...strict } = tombstone;
        this.journal.setAllocation(
          plan.allocationId,
          local.prestartRevoke && prestartRevoke
            ? {
                ...strict,
                prestartRevoke: { ...prestartRevoke, verified: true },
              }
            : strict,
        );
      }
      return { status: "revoked", rulesetHash, preservePendingCommand: false };
    }
    await this.engine.assertEngine();
    if (
      !allocation ||
      allocation.generation !== plan.generation ||
      (allocation.state !== "revoked" && allocation.state !== "removed")
    )
      throw new Error("remove requires a durable revoke tombstone");
    if (
      allocation.prestartRevoke &&
      (allocation.prestartRevoke.verified !== true ||
        allocation.prestartRevoke.scopeHash !== prestartScope(plan))
    )
      throw new Error("Missing verified pre-start revocation for this bridge");
    await this.engine.assertAllocationAbsent(plan);
    await this.firewall.remove(plan, plan.bridgeInterface, plan.bridgeGateway);
    this.journal.setAllocation(plan.allocationId, {
      generation: plan.generation,
      controlVersion: Math.max(plan.controlVersion, allocation.controlVersion),
      state: "removed",
      rulesetHash: null,
    });
    return {
      status: "removed",
      rulesetHash: null,
      preservePendingCommand: false,
    };
  }

  private async recordResult(
    command: RuntimeNetworkCommand,
    value: RuntimeNetworkResult,
    preservePendingCommand: boolean,
  ): Promise<void> {
    if (value.status !== "unknown") {
      this.journal.setCommand(command.commandId, {
        hash: command.contentHash,
        notAfterMs: Date.parse(command.deadline),
        allocationId: command.allocationId,
        result: value,
      });
    } else if (!preservePendingCommand) {
      this.journal.removeCommand(command.commandId);
    }
    await this.journal.save();
  }
}
