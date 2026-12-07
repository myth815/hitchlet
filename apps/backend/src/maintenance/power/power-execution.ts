import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import dgram from "node:dgram";
import {
  PowerExecutionSchema,
  type PowerExecution,
  type PowerInstallation,
  type PowerInstallationMachine,
  type HostPowerEvent,
  type HostPowerDirective,
  type MachineDependencyView,
} from "@hitchlet/contracts/admin";
import { PowerExecutionStore } from "../storage/power-execution-store.js";
import type { Storage } from "../../persistence/index.js";
import type { PowerSnapshot, PowerActor } from "../storage/power-store.js";
import { PowerExecutionLifecycle } from "@hitchlet/maintenance";
import {
  bindingHash,
  executionConditionKey,
  realShutdownReasons,
  ownsDrain,
} from "./power-execution-policy.js";
import { ApplicationError } from "../../common/application-error.js";
const terminal = (p: PowerExecution) =>
  ["ready", "cancelled", "manual"].includes(p.phase);
const none: HostPowerDirective = {
  action: "none",
  cycleId: null,
  machineEpoch: null,
  token: null,
  expiresAtMs: null,
};

/** Only trusted installation configuration grants a fixed LAN target; HTTP cannot supply addresses. */
export async function sendLocalWol(route: PowerInstallationMachine["route"]) {
  if (
    !Object.values(networkInterfaces())
      .flat()
      .some(
        (i) =>
          i?.family === "IPv4" &&
          i.address === route.interfaceAddress &&
          !i.internal &&
          i.netmask === "255.255.255.0",
      )
  )
    throw new Error("power_lan_interface_unavailable");
  const ip = route.interfaceAddress.split(".").map(Number),
    broadcast = route.broadcastAddress.split(".").map(Number);
  if (
    ip[0] !== broadcast[0] ||
    ip[1] !== broadcast[1] ||
    ip[2] !== broadcast[2] ||
    broadcast[3] !== 255 ||
    !(
      ip[0] === 10 ||
      (ip[0] === 192 && ip[1] === 168) ||
      (ip[0] === 172 && ip[1]! >= 16 && ip[1]! <= 31)
    )
  )
    throw new Error("power_lan_route_requires_private_local_24");
  const mac = Buffer.from(route.macAddress.replaceAll(":", ""), "hex");
  const packet = Buffer.concat([
    Buffer.alloc(6, 255),
    ...Array<Buffer>(16).fill(mac),
  ]);
  const socket = dgram.createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, route.interfaceAddress, resolve);
    });
    socket.setBroadcast(true);
    await new Promise<void>((resolve, reject) =>
      socket.send(packet, 9, route.broadcastAddress, (e) =>
        e ? reject(e) : resolve(),
      ),
    );
  } finally {
    socket.close();
  }
}
export class PowerExecutionService {
  readonly store: PowerExecutionStore;
  readonly lifecycle = new PowerExecutionLifecycle();
  constructor(
    db: Storage,
    private readonly installation: PowerInstallation = { machines: [] },
    private readonly now = Date.now,
    private readonly wol = sendLocalWol,
  ) {
    this.store = new PowerExecutionStore(db);
  }
  private grant(machineId: string) {
    return this.installation.machines.find((m) => m.machineId === machineId);
  }
  private async verified(g: PowerInstallationMachine) {
    const p = g.qualificationId
      ? await this.store.get(g.machineId, g.qualificationId)
      : undefined;
    return (
      !!p &&
      p.qualification &&
      p.phase === "ready" &&
      p.bindingHash === bindingHash(g) &&
      p.onlineWolAtMs !== null &&
      p.recoveredBootId !== null
    );
  }
  /** A paused/recovering controller may cancel or restore, but cannot initiate shutdown. */
  private shutdownReasons(s: PowerSnapshot, now: number, p?: PowerExecution) {
    const control = s.data.maintenance;
    return [
      ...realShutdownReasons(s.context, now, p),
      ...(!control ||
      control.paused !== 0 ||
      control.diskState !== "healthy" ||
      control.recovering !== 0
        ? ["Controller maintenance, storage or recovery blocks new shutdown"]
        : []),
    ];
  }
  async view(machineId: string) {
    const g = this.grant(machineId),
      s = await this.store.safety.load(machineId, this.now());
    return {
      configured: !!g,
      enabled: !!g?.enabled,
      automatic: !!g?.automatic,
      verified: g ? await this.verified(g) : false,
      reasons: [
        ...(!g?.enabled
          ? [
              "Native power is not enabled in trusted installation configuration",
            ]
          : []),
        ...this.shutdownReasons(s, this.now()),
      ],
      executions: (await this.store.list(machineId)).map((p) => ({
        ...p,
        token: null,
      })),
    };
  }
  /** Machine inventory uses the same current grant/qualification as execution. */
  async machineView(
    machine: MachineDependencyView,
  ): Promise<MachineDependencyView> {
    const qualificationId =
      this.grant(machine.machineId)?.qualificationId ?? null;
    const power = await this.view(machine.machineId);
    const reasons = [
      ...(!power.verified && power.configured
        ? [
            "Native power qualification has not passed for the current trusted binding",
          ]
        : []),
      ...power.reasons,
    ];
    return {
      ...machine,
      shutdownDisabledReasons: [...new Set(reasons)],
      powerExecution: {
        source: "power-execution",
        configured: power.configured,
        enabled: power.enabled,
        automatic: power.automatic,
        verified: power.verified,
        qualificationState: !power.configured
          ? "not_configured"
          : power.verified
            ? "verified"
            : "unverified",
        qualificationId,
        reasons: [...new Set(reasons)],
      },
    };
  }
  async start(machineId: string, qualification: boolean, actor?: PowerActor) {
    const g = this.grant(machineId),
      now = this.now();
    if (!g?.enabled || (!qualification && !(await this.verified(g))))
      throw new ApplicationError("execution_mode_unsupported");
    const s = await this.store.safety.load(machineId, now),
      c = s.context,
      host = c.admission.observation;
    if (
      !s.data.maintenance ||
      s.data.maintenance.paused !== 0 ||
      s.data.maintenance.diskState !== "healthy" ||
      s.data.maintenance.recovering !== 0
    )
      throw new ApplicationError("conflict");
    if (
      s.data.demands.length ||
      !host?.authenticated ||
      !host.snapshot.osBootId ||
      host.snapshot.agentId !== g.agentId ||
      s.admission.data.machine?.admission !== "enabled" ||
      s.data.operations.some((o) => o.kind.startsWith("power."))
    )
      throw new ApplicationError("conflict");
    const p = PowerExecutionSchema.parse({
      id: randomUUID(),
      machineId,
      agentId: g.agentId,
      version: 1,
      qualification,
      bindingHash: bindingHash(g),
      guardHash: g.guardHash,
      executorHash: g.executorHash,
      phase: "idle",
      machineEpoch: c.machineEpoch,
      controllerEpoch: c.controllerEpoch,
      machineVersion: c.machineVersion,
      bootId: host.snapshot.osBootId,
      conditionKey: executionConditionKey(c),
      idleSinceMs: null,
      lastEvaluationAtMs: now,
      token: null,
      tokenExpiresAtMs: null,
      cancelRequestedAtMs: null,
      resumeWakeOnDemand: false,
      acceptedAtMs: null,
      acceptedReceiptId: null,
      observedPower: "on",
      onlineWolAtMs: null,
      recoveredBootId: null,
      wakeAttempts: 0,
      nextWakeAtMs: null,
      deadlineMs: null,
      reasons: this.shutdownReasons(s, now),
      createdAtMs: now,
      updatedAtMs: now,
    });
    await this.store.write(s, p, null, [], actor);
    return p;
  }
  private next(p: PowerExecution): PowerExecution {
    return { ...p, version: p.version + 1, updatedAtMs: this.now() };
  }
  private fence(
    s: PowerSnapshot,
    p: PowerExecution,
    g: PowerInstallationMachine | undefined,
  ) {
    return (
      !!g?.enabled &&
      p.bindingHash === bindingHash(g) &&
      p.machineEpoch === s.context.machineEpoch &&
      p.machineVersion === s.context.machineVersion &&
      p.controllerEpoch === s.context.controllerEpoch &&
      (p.phase === "idle"
        ? s.context.admission.admission === "enabled"
        : ownsDrain(s.context, p))
    );
  }
  private async cancel(
    s: PowerSnapshot,
    p: PowerExecution,
    reason: string,
    resumeWakeOnDemand = false,
    actor?: PowerActor,
  ) {
    const transition = this.lifecycle.cancel({
      execution: p,
      now: this.now(),
      reason,
      resumeWakeOnDemand,
      restoreMachine: ownsDrain(s.context, p),
    });
    const n = transition.execution;
    await this.store.write(s, n, p, transition.effects, actor);
    return n;
  }
  private async finishCancellation(s: PowerSnapshot, p: PowerExecution) {
    // Keep accepted receipt/history. Only our still-owned drain may restore machine admission.
    const transition = this.lifecycle.finishCancellation(
      p,
      this.now(),
      ownsDrain(s.context, p),
    );
    await this.store.write(s, transition.execution, p, transition.effects);
  }
  async command(
    machineId: string,
    id: string,
    version: number,
    action: "cancel" | "wake",
    deadline?: number,
    actor?: PowerActor,
  ) {
    const p = await this.store.get(machineId, id);
    if (!p) throw new ApplicationError("not_found");
    if (p.version !== version || terminal(p))
      throw new ApplicationError("conflict");
    const s = await this.store.safety.load(machineId, this.now());
    if (action === "cancel")
      return this.cancel(s, p, "Operator cancelled power cycle", false, actor);
    if (
      !["off_expected", "waking"].includes(p.phase) ||
      !p.acceptedReceiptId ||
      !p.acceptedAtMs ||
      this.now() - p.acceptedAtMs < 120000
    )
      throw new ApplicationError("conflict");
    const transition = this.lifecycle.requestWake(p, this.now(), deadline);
    await this.store.write(
      s,
      transition.execution,
      p,
      transition.effects,
      actor,
    );
    return transition.execution;
  }
  /** A durable collaborator Hold invalidates pre-commit power work before the API confirms it. */
  async cancelForMaintenanceHold(machineId: string, actor: PowerActor) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const p = (await this.store.active()).find(
        (candidate) => candidate.machineId === machineId,
      );
      if (!p) return;
      if (p.phase === "cancel_pending") throw new ApplicationError("conflict");
      if (
        ["committing", "shutdown_requested", "off_expected", "waking"].includes(
          p.phase,
        )
      )
        throw new ApplicationError("conflict");
      const s = await this.store.safety.load(machineId, this.now());
      try {
        await this.cancel(
          s,
          p,
          "Collaborator maintenance hold acquired",
          false,
          actor,
        );
        return;
      } catch (error) {
        if (
          !(error instanceof ApplicationError && error.code === "conflict") ||
          attempt === 1
        )
          throw error;
      }
    }
    throw new ApplicationError("conflict");
  }
  async tick() {
    for (const p of await this.store.active()) {
      try {
        await this.evaluate(p);
      } catch (e) {
        if (!(e instanceof ApplicationError && e.code === "conflict")) throw e;
      }
    }
    for (const g of this.installation.machines)
      if (
        this.lifecycle.shouldStartAutomatic({
          enabled: g.enabled,
          automatic: g.automatic,
          verified: await this.verified(g),
          executions: await this.store.list(g.machineId),
        })
      ) {
        try {
          await this.start(g.machineId, false);
        } catch (e) {
          if (!(e instanceof ApplicationError && e.code === "conflict"))
            throw e;
        }
      }
  }
  private async evaluate(p: PowerExecution) {
    const now = this.now(),
      s = await this.store.safety.load(p.machineId, now),
      g = this.grant(p.machineId),
      c = s.context,
      host = c.admission.observation;
    if (p.phase === "cancel_pending") {
      if (
        !this.fence(s, p, g) ||
        (p.deadlineMs !== null && now >= p.deadlineMs)
      ) {
        const transition = this.lifecycle.markManual(
          p,
          now,
          "Cancellation could not be confirmed before fence/deadline; manual inspection required",
          ownsDrain(s.context, p),
        );
        await this.store.write(s, transition.execution, p, transition.effects);
        return;
      }
      if (
        p.resumeWakeOnDemand &&
        this.lifecycle.canExpectOff(p, host?.receivedAtMs, now) &&
        s.data.demands.some((d) => d.deadlineMs > now) &&
        g?.automatic &&
        (await this.verified(g))
      ) {
        const transition = this.lifecycle.expectOff(p, now);
        const n = { ...transition.execution, reasons: [] };
        await this.store.write(s, n, p, transition.effects);
      }
      return;
    }
    const demands = s.data.demands.filter((d) => d.deadlineMs > now);
    if (demands.length) {
      if (
        p.phase === "off_expected" &&
        g?.automatic &&
        (await this.verified(g)) &&
        this.fence(s, p, g)
      ) {
        const transition = this.lifecycle.requestWake(
          p,
          now,
          Math.min(...demands.map((d) => d.deadlineMs)),
        );
        await this.store.write(s, transition.execution, p, transition.effects);
        return;
      }
      if (
        [
          "idle",
          "draining",
          "prepared",
          "committing",
          "shutdown_requested",
        ].includes(p.phase)
      ) {
        await this.cancel(
          s,
          p,
          "New eligible queued demand cancelled pending shutdown",
          true,
        );
        return;
      }
    }
    if (!this.fence(s, p, g)) {
      await this.cancel(
        s,
        p,
        "Machine, controller or installation fence changed",
      );
      return;
    }
    const reasons = this.shutdownReasons(s, now, p),
      key = executionConditionKey(c, p);
    if (["shutdown_requested", "off_expected", "waking"].includes(p.phase)) {
      const decision = this.lifecycle.observeAfterShutdown(p, c, reasons, now);
      if (decision.action === "cancel") {
        await this.cancel(s, p, decision.reason);
      } else if (decision.action !== "wait") {
        const { execution, effects } = decision.transition;
        await this.store.write(s, execution, p, effects);
        // Reserving the attempt before UDP prevents recovery from sending the same attempt twice.
        if (decision.action === "wake") await this.wol(g!.route);
      }
      return;
    }
    if (p.phase !== "idle") {
      if (
        reasons.length ||
        key !== p.conditionKey ||
        (p.deadlineMs !== null && now >= p.deadlineMs) ||
        now - (p.tokenExpiresAtMs ?? now) > 0
      ) {
        await this.cancel(
          s,
          p,
          "Safety changed or five-second preparation expired",
        );
      }
      return;
    }
    if (p.qualification && p.onlineWolAtMs === null && !reasons.length) {
      const n = this.next(p);
      n.onlineWolAtMs = now;
      n.idleSinceMs = null;
      n.lastEvaluationAtMs = now;
      // Qualification explicitly probes this exact route while online before expected-off is allowed.
      await this.store.write(s, n, p);
      await this.wol(g!.route);
      return;
    }
    const transition = this.lifecycle.observeIdle({
      current: p,
      now,
      writeAtMs: this.now(),
      reasons,
      conditionKey: key,
      hostReceivedAtMs: host?.receivedAtMs,
      idleSeconds: g!.idleSeconds,
    });
    await this.store.write(s, transition.execution, p, transition.effects);
  }
  /** Caller has authenticated the Host credential/session. No administrative synthetic receipt path. */
  async hostEvent(agentId: string, event: HostPowerEvent) {
    const p = (await this.store.active()).find(
      (p) =>
        p.agentId === agentId && (!event.cycleId || p.id === event.cycleId),
    );
    if (!p) return none;
    const s = await this.store.safety.load(p.machineId, this.now()),
      h = s.admission.data.host;
    if (
      !h ||
      h.status !== "active" ||
      h.currentBootId !== event.bootId ||
      h.agentSessionEpoch !== event.sessionEpoch ||
      s.context.controllerEpoch !== event.controllerEpoch ||
      event.guardHash !== p.guardHash ||
      event.executorHash !== p.executorHash ||
      s.context.admission.observation?.snapshot.osBootId !== event.osBootId
    )
      throw new ApplicationError("conflict");
    if (p.phase === "cancel_pending") {
      // This is the existing ACK of an explicit controller cancel. A new live OS boot can
      // confirm the old shutdown cannot remain pending; it is distinct from an unsolicited fact.
      if (event.event === "cancelled") {
        await this.finishCancellation(s, p);
        return none;
      }
      return {
        action: "cancel",
        cycleId: p.id,
        machineEpoch: p.machineEpoch,
        token: null,
        expiresAtMs: null,
      };
    }
    if (
      event.event === "cancelled" &&
      event.cycleId === p.id &&
      event.osBootId === p.bootId &&
      ["draining", "committing", "shutdown_requested"].includes(p.phase)
    ) {
      await this.finishCancellation(s, p);
      return none;
    }
    if (
      ["idle", "shutdown_requested", "off_expected", "waking"].includes(p.phase)
    )
      return none;
    if (
      !this.fence(s, p, this.grant(p.machineId)) ||
      s.data.demands.some((d) => d.deadlineMs > this.now()) ||
      this.shutdownReasons(s, this.now(), p).length ||
      executionConditionKey(s.context, p) !== p.conditionKey ||
      event.osBootId !== p.bootId
    ) {
      await this.cancel(s, p, "Final controller safety recheck failed");
      return {
        action: "cancel",
        cycleId: p.id,
        machineEpoch: p.machineEpoch,
        token: null,
        expiresAtMs: null,
      };
    }
    if (event.event === "rejected") {
      await this.cancel(s, p, "Host refused local final check");
      return none;
    }
    if (p.phase === "draining") {
      if (event.event === "prepared" && event.token) {
        const transition = this.lifecycle.markCommitting(
          p,
          this.now(),
          event.token,
        );
        await this.store.write(s, transition.execution, p, transition.effects);
        return {
          action: "commit",
          cycleId: p.id,
          machineEpoch: p.machineEpoch,
          token: transition.execution.token,
          expiresAtMs: transition.execution.tokenExpiresAtMs,
        };
      }
      return {
        action: "prepare",
        cycleId: p.id,
        machineEpoch: p.machineEpoch,
        token: null,
        expiresAtMs: this.now() + 5000,
      };
    }
    // A commit is delivered once. Poll/retry cannot issue another OS request.
    if (
      event.event === "accepted" &&
      p.phase === "committing" &&
      event.token === p.token &&
      p.tokenExpiresAtMs !== null &&
      this.now() <= p.tokenExpiresAtMs
    ) {
      const transition = this.lifecycle.acceptShutdown(p, {
        now: this.now(),
        receiptId: randomUUID(),
        agentBootId: event.bootId,
        observedAtMs: this.now(),
        receivedAtMs: this.now(),
      });
      await this.store.write(s, transition.execution, p, transition.effects);
      return none;
    }
    return none;
  }
}
