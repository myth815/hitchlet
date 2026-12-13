import { setTimeout as delay } from "node:timers/promises";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  TartNodeRuntimeConfigSchema,
  HyperVNodeRuntimeConfigSchema,
  type DevicePowerAction,
  type InstancePowerAction,
  type DevicePowerReceipt,
  type DevicePowerView,
} from "@hitchlet/contracts/admin";
import {
  instancePowerActions,
  type InstancePowerState as Observed,
  type EnvironmentPower,
} from "@hitchlet/environments";
import { DockerAllocationRuntime } from "@hitchlet/provider-docker";
import type {
  AllocationPowerTarget,
  SQLiteAllocationPower,
} from "@hitchlet/sqlite/execution";
import type { DockerSshConnections } from "./providers/runtime/docker-connections.js";
import type { DeviceVmRuntime } from "./providers/runtime/device-vm-runtime.js";
import {
  createTartRuntimeClient,
  createHyperVRuntimeClient,
} from "./providers/runtime/runtime-credentials.js";
import type { LocalSecretStore } from "./local-secret-store.js";
import type { DevicePower } from "./device-power.js";

export async function dockerAllocationRuntime(
  docker: Pick<DockerSshConnections, "forRevision">,
  target: AllocationPowerTarget,
) {
  return new DockerAllocationRuntime(
    await docker.forRevision(
      target.revisionId,
      false,
      target.parent ? target.controllerEpoch : undefined,
    ),
    target,
  );
}

function confirmed(value: string | undefined): Observed {
  if (value === "running" || value === "stopped") return value;
  throw new ApplicationError("management_result_unknown");
}

export class AllocationPower implements EnvironmentPower {
  private readonly sending = new Set<string>();
  constructor(
    private readonly store: Pick<
      SQLiteAllocationPower,
      "target" | "revalidate" | "begin" | "finish" | "unresolved" | "fail"
    >,
    private readonly host: Pick<
      DevicePower,
      "view" | "request" | "canRestoreParent"
    >,
    private readonly docker:
      | Pick<DockerSshConnections, "forRevision">
      | undefined,
    private readonly devices: Pick<DeviceVmRuntime, "forRevision">,
    private readonly secrets: LocalSecretStore | undefined,
  ) {}
  async view(id: string): Promise<DevicePowerView> {
    const t = await this.store.target(id);
    let state: Observed | undefined;
    try {
      state = await this.native(t);
    } catch {
      /* Parent unreachable. Online is not inferred from the last IP. */
    }
    const actions = instancePowerActions(
      state,
      t.protection,
      t.provider !== "tart",
    );
    return {
      ...actions,
      connected: !!state,
      wake: actions.wake || (!state && (await this.canRestoreAncestor(t))),
      restorePower: false,
      policyStatus: !state
        ? "unavailable"
        : state === "running"
          ? "disabled"
          : state,
      affectedAllocations: t.affected,
      protection: t.protection,
      idleSinceMs: null,
      graceUntilMs: null,
    };
  }
  private async canRestoreAncestor(t: AllocationPowerTarget) {
    const seen = new Set<string>();
    while (!seen.has(t.identity.allocationId)) {
      seen.add(t.identity.allocationId);
      if (await this.host.canRestoreParent(t.machineId)) return true;
      if (!t.parent) break;
      const parent = await this.store.target(t.parent);
      try {
        return instancePowerActions(
          await this.native(parent),
          parent.protection,
          parent.provider !== "tart",
        ).wake;
      } catch {
        t = parent;
      }
    }
    return false;
  }

  async request(
    id: string,
    action: DevicePowerAction,
  ): Promise<DevicePowerReceipt> {
    if (action === "restorePower")
      throw new ApplicationError("execution_mode_unsupported");
    return this.apply(id, action, new Set(), Date.now() + 120000);
  }
  private async apply(
    id: string,
    action: InstancePowerAction,
    path: Set<string>,
    until: number,
  ): Promise<DevicePowerReceipt> {
    if (path.has(id)) throw new ApplicationError("conflict");
    path.add(id);
    let t = await this.store.target(id);
    if (action !== "wake" && t.protection)
      throw new ApplicationError("conflict");
    let waitForEngine = false;
    if (action === "wake") {
      if (t.parent) {
        const result = await this.apply(t.parent, "wake", path, until);
        if (result.state !== "accepted") return { action, state: "rejected" };
        waitForEngine = true;
      } else if (await this.host.canRestoreParent(t.machineId)) {
        const parent = await this.host.view(t.machineId);
        const result = await this.host.request(
          t.machineId,
          "wake",
          parent.bindingId,
        );
        if (result.state !== "accepted") return { action, state: "rejected" };
        while (!(await this.host.view(t.machineId)).connected) {
          if (Date.now() >= until)
            throw new ApplicationError("management_result_unknown");
          await delay(1000);
        }
        waitForEngine = true;
      }
    }
    let initial: Observed;
    // Only retry read-only readiness probes. The original reservation, runtime
    // and native resources must still match, even if the connection moved.
    for (;;) {
      if (waitForEngine) {
        const latest = await this.store.target(id);
        if (
          latest.parent !== t.parent ||
          latest.machineId !== t.machineId ||
          latest.engineId !== t.engineId ||
          latest.contractHash !== t.contractHash ||
          JSON.stringify(latest.identity) !== JSON.stringify(t.identity) ||
          JSON.stringify(latest.nativeIds) !== JSON.stringify(t.nativeIds)
        )
          throw new ApplicationError("conflict");
        t = latest;
      }
      if (Date.now() >= until)
        throw new ApplicationError("management_result_unknown");
      try {
        initial = await this.native(t);
        break;
      } catch (error) {
        if (!waitForEngine || error instanceof ApplicationError) throw error;
        await delay(1000);
      }
    }
    if (Date.now() >= until)
      throw new ApplicationError("management_result_unknown");
    if (action === "wake" && initial === "running")
      return { action, state: "accepted" };
    const graceful = t.provider !== "tart";
    if (!instancePowerActions(initial, t.protection, graceful)[action]) {
      if (!graceful && (action === "restart" || action === "shutdown"))
        throw new ApplicationError("execution_mode_unsupported");
      throw new ApplicationError("conflict");
    }
    const operation = await this.store.begin(t, action);
    this.sending.add(operation);
    try {
      const state = await this.native(t, action);
      if (state !== expected(action))
        throw new ApplicationError("management_result_unknown");
      await this.store.finish(operation, state);
      return { action, state: "accepted" };
    } catch {
      // Make a verified mixed group repairable immediately. If the engine is
      // unreachable, leave the operation open for the read-only recovery pass.
      const partial =
        t.provider === "docker" &&
        t.nativeIds.length > 1 &&
        (await this.native(t).then(
          (observed) => observed === "partial",
          () => false,
        ));
      await this.store.finish(operation, partial ? "partial" : null);
      throw new ApplicationError("management_result_unknown");
    } finally {
      this.sending.delete(operation);
    }
  }
  // On lost receipts, read only. A running instance alone cannot prove a restart.
  async recover() {
    for (const op of await this.store.unresolved()) {
      if (this.sending.has(op.id)) continue;
      try {
        const t = await this.store.target(op.allocation_id);
        const original = JSON.parse(op.intent_json);
        if (
          JSON.stringify(original.identity) !== JSON.stringify(t.identity) ||
          JSON.stringify(original.nativeIds) !== JSON.stringify(t.nativeIds)
        )
          throw new ApplicationError("conflict");
        const state = await this.native(t);
        if (state === "partial") {
          await this.store.finish(op.id, state);
          continue;
        }
        if (
          state === expected(op.step_key) &&
          !["restart", "forceRestart"].includes(op.step_key)
        ) {
          await this.store.finish(op.id, state);
          continue;
        }
      } catch {
        /* Retired or offline. No replay. */
      }
      if (Number(op.deadline_ms) <= Date.now()) await this.store.fail(op.id);
    }
  }
  private async native(
    t: AllocationPowerTarget,
    action?: InstancePowerAction,
  ): Promise<Observed> {
    const verify = () => this.store.revalidate(t, action ?? "wake");
    if (t.provider === "docker" && this.docker) {
      const engine = await dockerAllocationRuntime(this.docker, t);
      return action ? engine.power(action, verify) : engine.state();
    }
    const secrets = this.secrets;
    if (!secrets || !["tart", "hyperv"].includes(t.provider))
      throw new ApplicationError("execution_mode_unsupported");
    const { identity, controllerEpoch } = t;
    const common = {
      installationId: identity.installationId,
      runtimeIdentityId: identity.runtimeIdentityId,
      controllerEpoch,
      secrets,
      deadlineMs: Date.now() + 60000,
    };
    const profile = JSON.parse(t.config).runtimeProfile;
    const target = t.nativeIds[0]!;
    if (t.provider === "tart") {
      if (action === "shutdown" || action === "restart")
        throw new ApplicationError("execution_mode_unsupported");
      const client = createTartRuntimeClient(
        { ...common, profile: TartNodeRuntimeConfigSchema.parse(profile) },
        await this.devices.forRevision(t.revisionId, "tart", false, verify),
      );
      await verify();
      const result = action
        ? await client.power(identity, target, action)
        : await client.inspect(identity);
      if (result.presence !== "present" || result.vmName !== target)
        throw new ApplicationError("conflict");
      return confirmed(result.state);
    }
    const client = await createHyperVRuntimeClient(
      {
        ...common,
        profile: HyperVNodeRuntimeConfigSchema.parse(profile),
        revalidateAccess: verify,
      },
      await this.devices.forRevision(t.revisionId, "hyperv", false, verify),
    );
    await verify();
    const result = action
      ? await client.power(identity, target, action)
      : await client.inspect(identity, target);
    if (result.presence !== "present" || result.vm?.id !== target)
      throw new ApplicationError("conflict");
    return confirmed(result.vm.state);
  }
}
function expected(action: string): Observed {
  return action === "shutdown" || action === "forceShutdown"
    ? "stopped"
    : "running";
}
