import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { win32 } from "node:path";
import { z } from "zod";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";
import { canonical } from "../canonical.js";
import { currentCommandSignal } from "../command-exec.js";
import {
  startHyperVPowerShellProcess,
  type HyperVPowerShellProcess,
} from "./hyperv-inspection-process.js";
import { measureHyperV } from "./hyperv-timings.js";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";
import {
  runPowerShellDirectGuest,
  type HyperVGuestCommand,
  type HyperVGuestRunner,
} from "./hyperv-powershell-direct.js";
import type { HyperVNativeCommand, HyperVNativeRunner } from "./hyperv.js";

type Command =
  | { phase: "prepare"; native: HyperVNativeCommand }
  | { phase: "apply"; guest: HyperVGuestCommand };
type Worker = HyperVPowerShellProcess<Command>;
type Held = {
  vmId: string;
  path: string;
  pin?: string;
  claim?: string;
  watcher?: FSWatcher;
  releaseNative?: () => void;
  worker: Worker;
};

export const windowsStandbyPreparedSchema = z
  .object({
    status: z.literal("prepared"),
    hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  })
  .strict();

const retainedPreparationSchema = z.strictObject({
  prepared: windowsStandbyPreparedSchema,
  session: z.enum(["during_prepare", "after_guest_ready", "unavailable"]),
});
const publishedStandbySchema = z.object({
  vmId: z.string().uuid(),
  phase: z.literal("owned"),
  standby: z.object({ hostKeyFingerprint: z.string() }),
});
const sessionLostBeforeApplySchema = z.strictObject({
  standbySessionLost: z.literal(true),
});

/** A process owns one running slot's guest session until its one authorized bind. */
export class HyperVStandbyGuest {
  private held: Held | undefined;
  private activeBind: Worker | undefined;

  constructor(
    private readonly lifetime: AbortSignal,
    private readonly start: () => Worker = startWorker,
    private readonly oneShot: HyperVGuestRunner = runPowerShellDirectGuest,
  ) {}

  readonly prepare: HyperVNativeRunner = async (native, timeout) => {
    if (!native.vmId || native.action !== "standby" || native.saveStandby)
      throw Error("Expected one running standby");
    this.lifetime.throwIfAborted();
    const worker = this.start();
    const held: Held = { vmId: native.vmId, path: native.directory, worker };
    this.close();
    this.held = held;
    const caller = currentCommandSignal();
    const signals = caller ? [this.lifetime, caller] : [this.lifetime];
    // This uses the caller's remaining deadline when one is set. The native
    // standby preparation keeps its own existing guest readiness budget.
    if (timeout) signals.push(AbortSignal.timeout(timeout));
    try {
      const result = retainedPreparationSchema.parse(
        await worker.read(
          { phase: "prepare", native },
          AbortSignal.any(signals),
        ),
      );
      if (process.env.HITCHLET_HYPERV_TIMINGS === "1")
        process.stderr.write(
          JSON.stringify({
            hypervStandbyGuest: result.session,
            vm: held.vmId,
          }) + "\n",
        );
      if (result.session === "unavailable") this.close(held.vmId);
      else held.pin = result.prepared.hostKeyFingerprint;
      return result.prepared;
    } catch (error) {
      this.close(held.vmId);
      throw error;
    }
  };

  retains(vmId: string): boolean {
    return this.held?.vmId === vmId && this.held.worker.available();
  }

  published(vmId: string, slot: string, releaseNative?: () => void): void {
    const held = this.held;
    if (!held || held.vmId !== vmId) {
      releaseNative?.();
      return;
    }
    if (releaseNative) held.releaseNative = releaseNative;
    try {
      held.watcher = watch(slot, { persistent: false }, () => {
        void this.verifyPublished(held, slot);
      });
      held.watcher.once("error", () => {
        if (this.held === held) this.close(vmId);
      });
    } catch {
      // The slot is already durably prepared. Without a watcher, use one shot.
      this.close(vmId);
    }
  }

  private async verifyPublished(held: Held, slot: string): Promise<void> {
    try {
      const published = publishedStandbySchema.parse(
        JSON.parse(await readFile(slot, "utf8")),
      );
      if (
        published.vmId === held.vmId &&
        published.standby.hostKeyFingerprint === held.pin
      )
        return;
    } catch {
      // A renamed or removed record withdraws this unclaimed standby.
    }
    if (this.held === held && !held.claim) this.close(held.vmId);
  }

  claim(vmId: string, identity: VmAllocationIdentity): void {
    const held = this.held;
    if (!held || held.vmId !== vmId) return;
    held.watcher?.close();
    held.claim = canonical(identity);
  }

  readonly run: HyperVGuestRunner = async (guest) => {
    const held = this.held;
    if (
      !held ||
      guest.mode !== "apply" ||
      !guest.standbyHostKeyFingerprint ||
      held.vmId !== guest.request.vmId ||
      held.claim !== canonical(guest.request.identity) ||
      held.pin !== guest.standbyHostKeyFingerprint ||
      win32.join(held.path, ".hitchlet-guest.xml") !== guest.credentialFile
    )
      return this.oneShot(guest);
    this.held = undefined;
    held.watcher?.close();
    held.releaseNative?.();
    if (!held.worker.available()) {
      held.worker.close();
      return this.oneShot(guest);
    }
    const budget = AbortSignal.timeout(guest.budgetMs);
    const signal = AbortSignal.any([budget, this.lifetime]);
    this.activeBind = held.worker;
    const started = performance.now();
    try {
      signal.throwIfAborted();
      const result = await measureHyperV(
        "guest.apply.retained",
        held.vmId,
        () => held.worker.read({ phase: "apply", guest }, signal),
      );
      // The fixed worker sends this only before dispatching into the guest.
      if (sessionLostBeforeApplySchema.safeParse(result).success) {
        signal.throwIfAborted();
        const budgetMs = Math.floor(
          guest.budgetMs - (performance.now() - started),
        );
        if (budgetMs < 1)
          throw Error("Guest bootstrap outcome unknown: timeout");
        return this.oneShot({ ...guest, budgetMs });
      }
      return result;
    } catch {
      // Once submitted, transport failure is ambiguous. The normal allocation
      // retry inspects the persisted guest intent before attempting any apply.
      if (budget.aborted)
        throw Error("Guest bootstrap outcome unknown: timeout");
      throw Error("Guest bootstrap channel failed");
    } finally {
      this.activeBind = undefined;
      held.worker.close();
    }
  };

  close(vmId?: string): void {
    const held = this.held;
    if (held && (vmId === undefined || held.vmId === vmId)) {
      this.held = undefined;
      held.watcher?.close();
      held.releaseNative?.();
      held.worker.close();
    }
    if (vmId === undefined) this.activeBind?.close();
  }
}

function startWorker(): Worker {
  return startHyperVPowerShellProcess(
    "powershell.exe",
    hyperVPowerShellProgram(
      new URL("./hyperv-standby-guest-worker.ps1", import.meta.url),
    ),
    65536,
  );
}
