import type { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  VmEngineSetupDeviceRequestSchema,
  DeviceVmEngineRetireSchema,
  DeviceVmEngineRetireResultSchema,
  VmEngineSetupDeviceReceiptSchema,
  type EngineInstallOption,
  type DeviceHyperVRole,
  type HostInventorySnapshot,
  type PreparedVmRuntime,
  type VmEngineAssets,
  type VmEngineProvider,
  type VmEngineSetupReceipt,
  type VmEngineSetupView,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { isNodeObservationFresh } from "@hitchlet/capacity";
import type {
  EngineInventoryNode,
  HyperVRoleObservation,
  RegisterInventoryNode,
  RegisteredInventoryNode,
  VmEngineSetupClaim,
  VmEngineSetupStore,
} from "@hitchlet/inventory";
import type {
  TartRuntimeFacts,
  HyperVRuntimeFacts,
} from "@hitchlet/contracts/internal";

/** Commands issued to the enrolled host and decoded at the device boundary. */
interface VmEngineCommands {
  stageAsset?: import("../../entrypoints/device-channel/channels.js").DeviceChannels["stageAsset"];
  call<T>(
    enrollmentId: string,
    command: (id: string) => {
      type: "vm.engine.prepare" | "vm.engine.retire";
      id: string;
    },
    signal: AbortSignal,
    options: {
      request: object;
      maxBytes: number;
      decode: (value: unknown) => T;
    },
  ): Promise<T>;
}

/** Runs native setup and registers a verified VM Runtime through Inventory. */
export class VmEngineSetup {
  constructor(
    private readonly store: VmEngineSetupStore,
    private readonly channels: VmEngineCommands,
    private readonly runtime: {
      preparedFacts(
        enrollmentId: string,
        backend: VmEngineProvider,
        runtime: PreparedVmRuntime,
      ): Promise<TartRuntimeFacts | HyperVRuntimeFacts>;
    },
    private readonly register: (
      input: RegisterInventoryNode,
    ) => Promise<RegisteredInventoryNode>,
    private readonly now: () => number = Date.now,
    private readonly assets?: {
      release(provider: VmEngineProvider): Promise<VmEngineAssets | undefined>;
      open?: import("../../bootstrap/providers/runtime/vm-engine-assets.js").VmEngineAssets["open"];
    },
  ) {}

  read(machineId: string) {
    return this.store.read(machineId);
  }

  installation(
    view: VmEngineSetupView,
    snapshot: HostInventorySnapshot | undefined,
    nodes: readonly EngineInventoryNode[],
    hypervRoleObservation: HyperVRoleObservation | null,
  ): {
    option?: EngineInstallOption;
    discovered: VmEngineSetupView["provider"];
  } {
    const { provider } = view;
    if (!provider) return { discovered: null };
    const operation =
      view.operation?.provider === provider ? view.operation : null;
    const local = nodes.filter(
      (node) => node.provider === provider && node.overDevice,
    );
    const attached = local.some(
      (node) =>
        node.enabled &&
        (provider === "hyperv" ||
          node.installed ||
          node.id === operation?.nodeId),
    );
    let hypervRole: DeviceHyperVRole | undefined;
    if (provider === "hyperv") {
      hypervRole = "unobserved";
      if (
        snapshot?.os === "windows" &&
        hypervRoleObservation &&
        isNodeObservationFresh(hypervRoleObservation.observedAtMs, this.now())
      ) {
        hypervRole = hypervRoleObservation.state;
      }
    }
    const reported =
      (hypervRole === undefined
        ? snapshot?.backends.includes(provider)
        : hypervRole === "enabled") &&
      !local.some((node) => node.retirement?.disposition === "removed");
    const installing =
      operation?.phase === "waiting_for_device" ||
      operation?.phase === "waiting_for_runtime" ||
      operation?.phase === "restart_required";
    return {
      option: {
        id: provider + ":native",
        family: "vm",
        provider,
        name: provider === "hyperv" ? "Hyper-V" : "Tart",
        ...(hypervRole ? { hypervRole } : {}),
        status: installing
          ? "installing"
          : attached || reported
            ? "installed"
            : "available",
      },
      // Windows can report the role before its installation finishes rebooting.
      discovered: reported && !attached && !installing ? provider : null,
    };
  }

  async start(
    machineId: string,
    actor: string,
    selected?: VmEngineSetupView["provider"],
  ) {
    const provider =
      selected === undefined
        ? (await this.store.read(machineId)).provider
        : selected;
    if (!provider) throw new ApplicationError("invalid_request");
    const assets = await this.assets?.release(provider);
    // Only an explicit Hyper-V installation can initiate a host restart.
    return this.store.start(
      machineId,
      actor,
      this.now(),
      provider,
      assets,
      selected === "hyperv",
    );
  }

  async retire(
    enrollmentId: string,
    request: z.input<typeof DeviceVmEngineRetireSchema>,
  ) {
    const result = await this.channels.call(
      enrollmentId,
      (id) => ({ type: "vm.engine.retire", id }),
      AbortSignal.timeout(100_000),
      {
        request: DeviceVmEngineRetireSchema.parse(request),
        maxBytes: 4096,
        decode: (value) => DeviceVmEngineRetireResultSchema.parse(value),
      },
    );
    return result.type;
  }

  async reconcile() {
    const due = await this.store.due(this.now());
    const results = await Promise.allSettled(
      due.map(async ({ id }) => {
        const owner = randomUUID();
        const claimed = await this.store.claim(id, owner, this.now());
        if (!claimed) return;
        let task = claimed;
        const { enrollmentId, receipt } = task;
        if (enrollmentId && !task.assets && this.assets) {
          const release = await this.assets
            .release(receipt.provider)
            .catch(() => undefined);
          if (release) {
            if (!(await this.store.pinAssets(id, owner, release))) return;
            task = { ...task, assets: release };
          }
        }
        const result: VmEngineSetupReceipt = enrollmentId
          ? await this.prepare(task, enrollmentId, owner)
          : { ...receipt, phase: "failed", issue: "unsupported_platform" };
        await this.store.finish(result, owner, this.now());
      }),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(
        failures,
        "VM Engine preparation reconciliation",
      );
  }

  private async prepare(
    task: VmEngineSetupClaim,
    enrollmentId: string,
    owner: string,
  ): Promise<VmEngineSetupReceipt> {
    const saved = task.receipt;
    if (task.assets && this.channels.stageAsset && this.assets?.open) {
      const open = this.assets.open.bind(this.assets);
      const signal = AbortSignal.timeout(240_000);
      try {
        for (const kind of ["runtime", "tart"] as const) {
          const asset = task.assets[kind];
          if (asset)
            await this.channels.stageAsset(
              enrollmentId,
              asset,
              async () =>
                (await open(saved.provider, asset.digest, kind))?.stream,
              signal,
            );
        }
      } catch {
        return { ...saved, issue: "artifact_unavailable" };
      }
    }
    const result = await this.channels
      .call(
        enrollmentId,
        (id) => ({ type: "vm.engine.prepare", id }),
        AbortSignal.timeout(250_000),
        {
          request: VmEngineSetupDeviceRequestSchema.parse({
            operationId: saved.id,
            provider: saved.provider,
            installationId: task.installationId,
            runtimeIdentityId: task.runtimeIdentityId,
            ...(task.assets ? { assets: task.assets } : {}),
          }),
          maxBytes: 4096,
          decode: (value) => VmEngineSetupDeviceReceiptSchema.parse(value),
        },
      )
      .catch(() => null);
    // Preserve a known reboot requirement while the device is unavailable.
    if (!result) return saved;
    if (result.phase === "failed")
      return { ...saved, phase: result.phase, issue: result.issue };
    const prepared = {
      ...saved,
      phase: result.phase,
      ownership: result.ownership,
      issue: null,
    };
    if (result.phase !== "ready") return prepared;
    const staged: VmEngineSetupReceipt = {
      ...prepared,
      phase: "waiting_for_runtime",
    };
    if (!result.runtime) return { ...staged, issue: "artifact_unavailable" };
    try {
      if (result.runtime.installationId !== task.installationId)
        throw new ApplicationError("conflict");
      const nodeId = await this.bind(task, enrollmentId, owner, result.runtime);
      if (!nodeId) return staged;
      if (result.ownership === "managed")
        await this.store.markManaged(nodeId, enrollmentId, this.now());
      return { ...prepared, nodeId };
    } catch (error) {
      if (error instanceof ApplicationError || error instanceof RangeError)
        return { ...prepared, phase: "failed", issue: "runtime_setup_failed" };
      return staged;
    }
  }

  private async bind(
    task: VmEngineSetupClaim,
    enrollmentId: string,
    owner: string,
    identity: PreparedVmRuntime,
  ): Promise<string | null> {
    const { provider } = task.receipt;
    const endpoint = "device://" + enrollmentId;
    const previous = await this.store.readBinding(provider, identity);
    // Existing HTTP writers have an explicit takeover workflow.
    if (
      previous &&
      previous.endpoint !== endpoint &&
      !previous.endpoint.startsWith("device://")
    )
      return null;
    const rebind =
      previous &&
      previous.endpoint !== endpoint &&
      previous.machineId !== task.machineId &&
      !previous.enabled &&
      identity.managedByDevice === true;
    if (
      (identity.runtimeIdentityId !== task.runtimeIdentityId &&
        !rebind &&
        (previous || identity.managedByDevice === true)) ||
      (previous &&
        (previous.runtimeIdentityId !== identity.runtimeIdentityId ||
          (!rebind &&
            (previous.endpoint !== endpoint ||
              (!previous.enabled && !previous.retired) ||
              (previous.machineId !== null &&
                previous.machineId !== task.machineId)))))
    )
      throw new ApplicationError("conflict");
    const facts = await this.runtime.preparedFacts(
      enrollmentId,
      provider,
      identity,
    );
    const binding = await this.store.bindRuntime(
      task,
      owner,
      identity,
      facts,
      this.now(),
    );
    if (
      !binding ||
      binding.runtimeIdentityId !== identity.runtimeIdentityId ||
      binding.endpoint !== endpoint ||
      !binding.enabled ||
      (binding.machineId !== null && binding.machineId !== task.machineId)
    )
      throw new ApplicationError("conflict");
    if (binding.nodeId) return binding.nodeId;
    const node = await this.register({
      machineId: task.machineId,
      connectionId: binding.connectionId,
      expectedHostIdentity: task.hostIdentity,
      expectedNativeId: identity.nativeRuntimeNamespaceId,
      operatorId: task.actor,
      name: provider === "hyperv" ? "Hyper-V Engine" : "Tart Engine",
    }).catch(async (error: unknown) => {
      const current = await this.store.readBinding(provider, identity);
      if (
        current?.nodeId &&
        current.machineId === task.machineId &&
        current.enabled &&
        current.connectionId === binding.connectionId &&
        current.endpoint === endpoint
      )
        return { id: current.nodeId };
      throw error;
    });
    return node.id;
  }
}
