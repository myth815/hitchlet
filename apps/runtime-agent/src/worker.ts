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
    isolatedPeerId,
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
    const same =
      allocation?.generation === plan.generation ? allocation : undefined;
    const saved = same?.isolatedProject;
    const group = plan.isolatedWorkloadId;
    const cid = group ?? plan.containerIds[0] ?? saved?.workloadId;
    if (group !== undefined) {
      const complete =
        command.kind === "network.ensure" || command.kind === "network.inspect";
      if (
        !plan.isolatedProject ||
        plan.containerIds.length > 2 ||
        new Set(plan.containerIds).size !== plan.containerIds.length ||
        (complete &&
          (!plan.memberLinks?.length ||
            plan.containerIds.length !== 2 ||
            !plan.containerIds.includes(group))) ||
        plan.memberLinks?.some(
          (l) =>
            l.fromContainerId === l.toContainerId ||
            (l.fromContainerId !== group && l.toContainerId !== group),
        )
      )
        throw Error("Invalid project group identity");
    }
    const peerId = plan.isolatedPeerId ?? saved?.peerId;
    // The workload row can be gone on remove. Only a previously bound
    // tombstone can supply a missing replacement ID, never a new attempt.
    const replacementId =
      plan.isolatedReplacementId ??
      (command.kind === "network.remove" ? saved?.replacementId : undefined);
    if (
      peerId !== undefined &&
      (!plan.isolatedProject ||
        !/^[a-f0-9]{64}$/.test(peerId) ||
        peerId === cid ||
        (saved?.peerId !== undefined && peerId !== saved.peerId))
    )
      throw Error("Isolated peer identity changed");
    if (
      (plan.isolatedStateId && !plan.isolatedProject) ||
      (plan.isolatedReplacementId &&
        (!plan.isolatedStateId ||
          (command.kind !== "network.revoke" &&
            command.kind !== "network.remove"))) ||
      (saved &&
        (saved.stateId !== plan.isolatedStateId ||
          (same?.state !== "active" && saved.replacementId !== replacementId)))
    )
      throw Error("Isolated project state identity changed");
    if (same && !!saved !== !!plan.isolatedProject)
      throw Error("Isolated project mode changed");
    if (
      plan.isolatedProject &&
      ((!group && (plan.memberLinks || plan.containerIds.length > 1)) ||
        (cid !== undefined && !/^[a-f0-9]{64}$/.test(cid)) ||
        (saved &&
          (saved.networkId !== plan.networkId ||
            saved.engineId !== plan.nativeEngineId ||
            (saved.workloadId !== undefined && cid !== saved.workloadId))))
    )
      throw Error("Isolated project identity changed");
    const binding = plan.isolatedProject
      ? {
          isolatedProject: {
            networkId: plan.networkId,
            engineId: plan.nativeEngineId,
            ...(plan.isolatedStateId && { stateId: plan.isolatedStateId }),
            ...(plan.isolatedReplacementId && {
              replacementId: plan.isolatedReplacementId,
            }),
            ...(cid && { workloadId: cid }),
            ...(peerId && { peerId }),
            verified: false,
          },
        }
      : {};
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
        ...binding,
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
        ...binding,
        rulesetHash: plan.expectedRulesetHash,
        ...(pending && { prestartRevoke: pending }),
      };
      this.journal.setAllocation(plan.allocationId, tombstone);
      await this.journal.save(); // Durable tombstone precedes firewall side effects and blocks late ensure after restart.
      const drop = async () => {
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
        return { local, rulesetHash };
      };
      // Independently attempt both paths, even on bridge failure. Wait for
      // both before releasing the journal lock or acknowledging revocation.
      const [firewall, endpoint] = await Promise.allSettled([
        drop(),
        plan.isolatedProject
          ? this.engine.revokeIsolatedProject(
              plan,
              cid,
              peerId,
              async (observed) => {
                const bound = tombstone.isolatedProject!;
                if (bound.peerId === observed) return;
                if (bound.peerId !== undefined)
                  throw Error("Isolated peer identity changed");
                // Preserve the verified PID namespace owner before removal. A
                // delayed helper may be the sole survivor on the next attempt.
                tombstone.isolatedProject = { ...bound, peerId: observed };
                this.journal.setAllocation(plan.allocationId, tombstone);
                await this.journal.save();
              },
            )
          : Promise.resolve(),
      ]);
      if (firewall.status === "rejected") throw firewall.reason;
      if (endpoint.status === "rejected") throw endpoint.reason;
      const { local, rulesetHash } = firewall.value;
      if (pending || tombstone.isolatedProject) {
        // Persist verification with the receipt, never with the initial fence.
        const { prestartRevoke: _candidate, ...strict } = tombstone;
        this.journal.setAllocation(plan.allocationId, {
          ...strict,
          ...(tombstone.isolatedProject && {
            isolatedProject: { ...tombstone.isolatedProject, verified: true },
          }),
          ...(local.prestartRevoke &&
            prestartRevoke && {
              prestartRevoke: { ...prestartRevoke, verified: true },
            }),
        });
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
    if (saved) {
      if (saved.verified !== true)
        throw Error("Missing verified project revocation");
      await this.engine.assertIsolatedProjectAbsent(plan, cid, peerId);
    }
    await this.engine.assertAllocationAbsent(plan);
    await this.firewall.remove(plan, plan.bridgeInterface, plan.bridgeGateway);
    this.journal.setAllocation(plan.allocationId, {
      generation: plan.generation,
      controlVersion: Math.max(plan.controlVersion, allocation.controlVersion),
      state: "removed",
      ...(saved && {
        isolatedProject: { ...saved, ...(peerId && { peerId }) },
      }),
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
