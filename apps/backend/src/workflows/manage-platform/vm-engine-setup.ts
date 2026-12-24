import type { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  VmEngineSetupDeviceRequestSchema,
  DeviceVmEngineRetireSchema,
  DeviceVmEngineRetireResultSchema,
  VmEngineSetupDeviceReceiptSchema,
  type EngineInstallOption,
  type HostInventorySnapshot,
  type PreparedVmRuntime,
  type VmEngineAssets,
  type VmEngineProvider,
  type VmEngineSetupReceipt,
  type VmEngineSetupView,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
  EngineInventoryNode,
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
    },
  ) {}

  read(machineId: string) {
    return this.store.read(machineId);
  }

  installation(
    view: VmEngineSetupView,
    snapshot: HostInventorySnapshot | undefined,
    nodes: readonly EngineInventoryNode[],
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
    const reported =
      snapshot?.backends.includes(provider) &&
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
        status: installing
          ? "installing"
          : attached || reported
            ? "installed"
            : "available",
      },
      discovered: reported && !attached ? provider : null,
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
    return this.store.start(machineId, actor, this.now(), provider, assets);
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
      const managedRuntimeId = result.runtime.managedByDevice
        ? result.runtime.runtimeIdentityId
        : null;
      if (
        !(await this.store.recordManagedRuntime(
          saved.id,
          owner,
          managedRuntimeId,
        ))
      )
        return staged;
      const nodeId = await this.bind(task, enrollmentId, result.runtime);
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
    identity: PreparedVmRuntime,
  ): Promise<string | null> {
    const { provider } = task.receipt;
    const endpoint = "device://" + enrollmentId;
    let binding = await this.store.readBinding(provider, identity);
    if (binding?.machineId && binding.machineId !== task.machineId)
      throw new ApplicationError("conflict");
    // Existing HTTP writers have an explicit takeover workflow.
    if (
      binding &&
      binding.endpoint !== endpoint &&
      !binding.endpoint.startsWith("device://")
    )
      return null;
    if (
      binding &&
      (binding.endpoint !== endpoint ||
        (!binding.enabled && !binding.retired) ||
        binding.runtimeIdentityId !== identity.runtimeIdentityId)
    )
      throw new ApplicationError("conflict");
    const facts = await this.runtime.preparedFacts(
      enrollmentId,
      provider,
      identity,
    );
    if (!binding || !binding.enabled)
      binding = await this.store.bindRuntime(
        task.machineId,
        enrollmentId,
        provider,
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
      if (current?.nodeId && current.machineId === task.machineId)
        return { id: current.nodeId };
      throw error;
    });
    return node.id;
  }
}
