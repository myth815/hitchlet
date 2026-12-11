import {
  DevicePowerReceiptSchema,
  DeviceWolReceiptSchema,
  DeviceWolRequestSchema,
  type WolRoute,
  PowerSettingsViewSchema,
  type DevicePowerAction,
  type DevicePowerView,
  type DevicePowerReceipt,
  type PowerSettingsUpdate,
} from "@hitchlet/contracts/admin";
import {
  ApplicationError,
  notFound,
} from "@hitchlet/contracts/application-errors";
import type { EnvironmentPower } from "@hitchlet/environments";
import {
  usesExternalSupply,
  canWakeForDemand,
  evaluateEnergy,
  wakeRelays,
  type WakePeer,
} from "@hitchlet/maintenance";
import type {
  EnergyOperation,
  EnergySnapshot,
  SQLiteEnergyStore,
} from "@hitchlet/sqlite/maintenance";
import type { DeviceChannels } from "./device-channels.js";
import type { PlugPort } from "@hitchlet/inventory";
import type { SmartPlugs } from "./smart-plugs.js";
import { sendLocalWol } from "./power-accessories.js";

const command = "device.power";
const sendCommand = "device.wol";
/** Coordinates the device socket, independent start route and metered power supply. */
export class DevicePower implements EnvironmentPower {
  private readonly pending = new Set<string>();
  private readonly submitting = new Set<string>();
  private readonly sampled = new Map<string, number>();
  constructor(
    private readonly store: SQLiteEnergyStore,
    private readonly channels: Pick<DeviceChannels, "call" | "commandState">,
    readonly plugs: SmartPlugs,
    private readonly now = Date.now,
    private readonly wol = sendLocalWol,
  ) {}
  async canRestoreParent(id: string) {
    const s = await this.store.read(id, this.now());
    return (
      !s.retired &&
      canWakeForDemand(
        s.reason,
        s.lifecycle,
        s.settings,
        s.admission,
        s.wakePlan.routes,
      ) &&
      this.describe(s).wake
    );
  }
  private async wakePeers(s: EnergySnapshot) {
    if (!s.wakePlan.routes.some((route) => !route.interfaceAddress)) return [];
    return (await this.store.wakePeers(s.id, this.now())).filter(
      (peer) =>
        this.channels.commandState(peer.enrollmentId, [sendCommand]) ===
        "ready",
    );
  }
  async settings(id: string) {
    const snapshot = await this.store.read(id, this.now());
    const settings = snapshot.settings;
    const { options, routes } = snapshot.wakePlan;
    const peers = await this.wakePeers(snapshot);
    const wolOptions = options.map((option) => {
      const route = routes.find(
        (r) =>
          r.macAddress === option.macAddress &&
          r.broadcastAddress === option.broadcastAddress,
      );
      const sender = route && wakeRelays(route, options, peers)[0];
      return sender ? { ...option, relayName: sender.peer.name } : option;
    });
    return PowerSettingsViewSchema.parse({
      ...settings,
      wolOptions,
      reportedAcRecovery: snapshot.reportedAcRecovery,
    });
  }
  async configure(id: string, input: PowerSettingsUpdate) {
    const snapshot = await this.store.read(id, this.now());
    const {
      acRecoveryFallback,
      preference,
      energySaving,
      idleMinutes,
      graceMinutes,
      wol,
    } = input;
    await this.store.save(snapshot, {
      acRecoveryFallback,
      preference,
      energySaving,
      idleMinutes,
      graceMinutes,
      wol,
    });
    return this.settings(id);
  }
  async abandon(
    peripheralId: string,
    bindingId: string,
    operationId: string,
    actor: string,
  ) {
    const p = await this.store.plugs.get(peripheralId);
    const id = p.machineId;
    if (
      !id ||
      p.pendingOperationId !== operationId ||
      p.bindingId !== bindingId ||
      this.pending.has(id) ||
      this.submitting.has(id)
    )
      throw new ApplicationError("conflict");
    this.pending.add(id);
    try {
      await this.store.abandon(
        id,
        peripheralId,
        bindingId,
        operationId,
        actor,
        this.now(),
      );
      return await this.plugs.list();
    } finally {
      this.pending.delete(id);
    }
  }
  async samples(id: string, since: number) {
    return this.store.samples(id, since);
  }
  async view(id: string) {
    return this.describe(await this.store.read(id, this.now()));
  }
  private describe(s: EnergySnapshot, dispatch = false): DevicePowerView {
    if (s.retired) throw notFound();
    const state = s.enrollment
      ? this.channels.commandState(s.enrollment, [command])
      : "offline";
    const connected = state !== "offline" && !s.cutPending;
    const ready = state === "ready" && s.online;
    const transition = !!s.transition && !dispatch;
    const free = !transition && !s.review;
    const interrupt = free && !s.protection;
    const plug = s.plug?.status === "verified";
    const decision = evaluateEnergy(
      {
        settings: s.settings,
        protection: s.protection,
        available: ready,
        wake: s.wakePlan.routes.length > 0,
        transition,
        busy: s.allocations > 0 || !!s.work,
        hold: !!s.hold,
        bootSeenAtMs: s.bootSeen,
        idleSinceMs: s.idle,
        review: !!s.review,
        stopped: !!s.reason,
      },
      s.now,
    );
    return {
      ...decision,
      connected,
      bindingId: s.binding?.id ?? null,
      shutdown: interrupt && ready,
      restart: interrupt && ready,
      wake:
        free &&
        !connected &&
        (s.wakePlan.routes.length > 0 ||
          (plug && s.plug?.on === false && s.acPlan.wake)),
      restorePower: free && plug && !connected,
      forceShutdown: interrupt && plug && s.plug?.on === true,
      forceRestart:
        interrupt &&
        plug &&
        s.plug?.on === true &&
        s.acPlan.canRestart(connected && s.online),
      protection: s.protection,
      affectedAllocations: s.allocations,
    };
  }
  async request(
    machineId: string,
    action: DevicePowerAction,
    expectedBindingId?: string | null,
  ): Promise<DevicePowerReceipt> {
    const s = await this.store.read(machineId, this.now());
    if (
      usesExternalSupply(action) &&
      (s.binding?.id ?? null) !== (expectedBindingId ?? null)
    )
      throw new ApplicationError("conflict");
    if (!this.describe(s)[action]) throw new ApplicationError("conflict");
    if (this.submitting.has(machineId)) throw new ApplicationError("conflict");
    this.submitting.add(machineId);
    try {
      const id = await this.store.begin(s, action, "manual");
      const op = await this.store.operation(id, this.now());
      if (!op) throw new ApplicationError("conflict");
      return await this.run(op);
    } finally {
      this.submitting.delete(machineId);
    }
  }
  async tick() {
    await this.plugs.cleanup().catch(() => undefined);
    const targets = await this.store.targets();
    await Promise.allSettled(
      targets.map(async ({ id }) => {
        if (this.pending.has(id)) return;
        const s = await this.store.read(id, this.now());
        if (s.transition) {
          const op = await this.store.operation(s.transition, s.now);
          if (op && !this.pending.has(id) && !this.submitting.has(id)) {
            if (op.state === "planned") {
              if (
                op.intent.origin === "manual" ||
                s.retired ||
                op.deadline <= s.now
              )
                await this.store.finish(op, "cancelled", s.now);
              else await this.run(op);
            } else {
              this.pending.add(id);
              try {
                const current = await this.store.operation(op.id, this.now());
                if (current) await this.observe(s, current);
              } finally {
                this.pending.delete(id);
              }
            }
          }
        } else if (s.retired) {
          await this.store.plugs.releaseRetired(id);
        } else {
          const decision = this.describe(s);
          if (decision.policyStatus === "due") {
            const id = await this.store.begin(s, "shutdown", "energy");
            const op = await this.store.operation(id, this.now());
            if (op) await this.run(op);
          } else await this.store.idle(s, decision.idleSinceMs);
        }
        if (
          s.plug &&
          s.binding &&
          !s.retired &&
          s.now - (this.sampled.get(s.binding.id) ?? -Infinity) >= 15000
        ) {
          this.sampled.set(s.binding.id, s.now);
          const reading = await this.plugs.read(s.plug, false);
          if ((reading?.metered ?? s.plug.metered) !== false)
            await this.store.recordMeter(
              id,
              s.binding.id,
              s.now,
              reading?.watts ?? null,
            );
        }
      }),
    ).then((results) => {
      const failed = results.find((r) => r.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
  }
  private async run(op: EnergyOperation): Promise<DevicePowerReceipt> {
    const { action, origin } = op.intent;
    const rejected = { action, state: "rejected" } as const;
    if (this.pending.has(op.machineId)) return rejected;
    this.pending.add(op.machineId);
    try {
      let s = await this.store.read(op.machineId, this.now());
      const view = s.retired ? null : this.describe(s, true);
      if (
        !view?.[action] ||
        s.transition !== op.id ||
        op.deadline <= s.now ||
        (origin === "energy" && view.policyStatus !== "due") ||
        (origin === "demand" &&
          (!op.wanted ||
            !canWakeForDemand(
              s.reason,
              s.lifecycle,
              s.settings,
              s.admission,
              s.wakePlan.routes,
            ))) ||
        (op.intent.bindingId !== undefined &&
          op.intent.bindingId !== (s.binding?.id ?? null))
      ) {
        await this.store.finish(op, "cancelled", s.now);
        return rejected;
      }
      let verified: PlugPort | undefined;
      // A socket that was already off must never be turned on by crash recovery.
      if (action === "forceShutdown" || action === "forceRestart") {
        const reading = s.plug && (await this.plugs.read(s.plug, true));
        verified = reading?.client;
        if (!reading?.on) {
          await this.store.finish(op, "failed", this.now());
          return rejected;
        }
        const latest = await this.store.read(s.id, this.now());
        if (
          latest.retired ||
          !this.describe(latest, true)[action] ||
          latest.transition !== op.id ||
          latest.now >= op.deadline ||
          latest.binding?.id !== s.binding?.id
        ) {
          await this.store.finish(op, "cancelled", latest.now);
          return rejected;
        }
        s = latest;
      }
      if (!(await this.store.dispatch(s, op))) {
        await this.store.finish(op, "cancelled", this.now());
        return rejected;
      }
      let accepted: boolean | "cancelled";
      try {
        accepted = await this.execute(s, op, verified);
      } catch {
        await this.store.receipt(op, this.now(), false);
        throw new ApplicationError("management_result_unknown");
      }
      if (accepted !== true) {
        await this.store.finish(
          { ...op, state: "running" },
          accepted === "cancelled" ? "cancelled" : "failed",
          this.now(),
        );
        return rejected;
      }
      await this.store.receipt(op, this.now(), true);
      if (
        action === "forceRestart" ||
        action === "forceShutdown" ||
        action === "restorePower"
      ) {
        const current = await this.store.operation(op.id, this.now());
        if (current) await this.observe(s, current);
      }
      return { action, state: "accepted" };
    } finally {
      this.pending.delete(op.machineId);
    }
  }
  private async wakeStillNeeded(s: EnergySnapshot, op: EnergyOperation) {
    const latest = await this.store.read(s.id, this.now());
    return (
      !latest.online &&
      latest.transition === op.id &&
      !latest.review &&
      canWakeForDemand(
        latest.reason,
        latest.lifecycle,
        latest.settings,
        latest.admission,
        latest.wakePlan.routes,
      ) &&
      JSON.stringify(latest.wakePlan.routes) ===
        JSON.stringify(s.wakePlan.routes) &&
      latest.binding?.id === s.binding?.id &&
      this.store.recheckWake(latest, op)
    );
  }
  private async sendWake(
    s: EnergySnapshot,
    route: WolRoute,
    peers: readonly WakePeer[],
  ) {
    const signal = AbortSignal.timeout(8000);
    for (const { peer, nic } of wakeRelays(route, s.wakePlan.options, peers)) {
      if (
        this.channels.commandState(peer.enrollmentId, [sendCommand]) !== "ready"
      )
        continue;
      const receipt = await this.channels.call(
        peer.enrollmentId,
        (id) => ({ type: sendCommand, id }),
        signal,
        {
          request: DeviceWolRequestSchema.parse({
            macAddress: route.macAddress,
            interfaceAddress: nic.address,
            prefix: nic.prefix,
          }),
          maxBytes: 128,
          decode: (value) => DeviceWolReceiptSchema.parse(value),
        },
      );
      if (receipt.state === "sent") return;
      // Only 'unavailable' guarantees that no packet was attempted. A lost
      // response must propagate instead of repeating the send on another path.
    }
    signal.throwIfAborted();
    await this.wol(route);
  }
  private async execute(
    s: EnergySnapshot,
    op: EnergyOperation,
    verified?: PlugPort,
  ): Promise<boolean | "cancelled"> {
    const { action } = op.intent;
    if (action === "wake" || action === "restorePower") {
      if (s.plug) {
        const reading = await this.plugs.read(s.plug, true);
        if (reading && !reading.on) {
          const plug = reading.client;
          if (
            op.intent.origin === "demand" &&
            !(await this.wakeStillNeeded(s, op))
          )
            return "cancelled";
          await this.store.recordCut(op, this.now());
          await plug.set(true);
          if (action === "restorePower") return true;
          if (!(await plug.state())) return false;
          if (s.acPlan.wake) return true;
        } else if (action === "restorePower") return !!reading;
      }
      if (action === "restorePower" || !s.wakePlan.routes.length) return false;
      const peers = await this.wakePeers(s);
      if (op.intent.origin === "demand" && !(await this.wakeStillNeeded(s, op)))
        return "cancelled";
      // All packets belong to this single operation. A local send can only
      // acknowledge dispatch; the device must still reconnect to prove startup.
      const sends = await Promise.allSettled(
        s.wakePlan.routes.map((route) => this.sendWake(s, route, peers)),
      );
      if (!sends.some((result) => result.status === "fulfilled"))
        throw new Error("WOL dispatch failed");
      return true;
    }
    if (action === "forceRestart" || action === "forceShutdown") {
      if (!verified) return false;
      const check = await this.store.read(s.id, this.now());
      if (
        check.protection ||
        check.retired ||
        (action === "forceRestart" &&
          !this.describe(check, true).forceRestart) ||
        check.transition !== s.transition ||
        check.usage !== s.usage
      )
        return false;
      await verified.set(false);
      return true;
    }
    if (!s.enrollment) return false;
    const receipt = await this.channels.call(
      s.enrollment,
      (id) => ({ type: command, id }),
      AbortSignal.timeout(15000),
      {
        request: {
          action,
          ...(s.usage === "shared" ? { requireVacant: true } : {}),
        },
        maxBytes: 256,
        decode(value) {
          const result = DevicePowerReceiptSchema.parse(value);
          if (result.action !== action)
            throw new Error("Power receipt mismatch");
          return result;
        },
      },
    );
    return receipt.state === "accepted";
  }
  private async restored(id: string, op: EnergyOperation) {
    const latest = await this.store.read(id, this.now());
    return this.store.finish(
      op,
      "succeeded",
      latest.now,
      latest.online ? "online" : "unknown",
    );
  }
  private async observe(s: EnergySnapshot, op: EnergyOperation) {
    const { action, boot } = op.intent;
    const now = this.now();
    if (
      action === "forceRestart" ||
      action === "forceShutdown" ||
      action === "restorePower"
    ) {
      if (
        !s.plug ||
        s.binding?.id !== op.plugBindingId ||
        s.binding?.deviceId !== op.plugDid
      )
        return;
      const reading = await this.plugs.read(s.plug, true);
      if (!reading) return;
      const plug = reading.client;
      let on = reading.on;
      if (action === "restorePower") {
        if (on) {
          // Reading an already powered outlet changes no OS state. Preserve
          // the original reason for a graceful stop and its demand wake route.
          if (op.stage !== "cut" && s.lifecycle !== "off_confirmed")
            return this.store.finish(op, "succeeded", this.now());
          return this.restored(s.id, op);
        }
        if (now >= op.deadline)
          await this.store.finish(op, "failed", now, "off");
        return;
      }
      if (action === "forceShutdown") {
        if (!on) return this.store.finish(op, "succeeded", now, "off");
        if (now >= op.deadline)
          await this.store.finish(
            op,
            "failed",
            now,
            s.online ? "online" : "unknown",
          );
        return;
      }
      // Only restore after reading OFF from the originally bound device. No retry ever cuts AC.
      if (!on) {
        if (op.stage !== "cut") await this.store.recordCut(op, this.now());
        await plug.set(true);
        on = await plug.state();
        if (!on) return;
      } else if (op.stage !== "cut") {
        if ((s.boot && s.boot !== boot && s.online) || now >= op.deadline)
          await this.store.finish(
            op,
            s.online && s.boot !== boot ? "succeeded" : "failed",
            now,
            s.online ? "online" : "unknown",
          );
        return;
      }
      return this.restored(s.id, op);
    }
    if (
      s.online &&
      s.seen !== null &&
      s.seen > op.created &&
      (action === "wake" || (s.boot && boot && s.boot !== boot))
    )
      return this.store.finish(op, "succeeded", now, "online");
    if (action === "shutdown" && op.accepted && !s.online)
      return this.store.finish(op, "succeeded", now, "expected");
    if (now >= op.deadline)
      await this.store.finish(
        op,
        "failed",
        now,
        s.online
          ? "online"
          : action === "wake" && s.reason
            ? "expected"
            : "unknown",
      );
  }
}
