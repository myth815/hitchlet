import type { HyperVInspectionProcess } from "./hyperv-inspection-process.js";
import { measureHyperV } from "./hyperv-timings.js";
import type { HyperVNativeCommand } from "./hyperv.js";

type NativeReader = {
  target: string;
  process: HyperVInspectionProcess;
};
type Reader = NativeReader & {
  scope: string;
  idle?: NodeJS.Timeout;
};

/** Retains a read-only process for one exact allocation attempt and native VM. */
export class HyperVProvisionInspection {
  private readonly readers = new Map<string, Reader>();

  private primed: (NativeReader & { ready: boolean }) | undefined;

  constructor(private readonly start: () => HyperVInspectionProcess) {}

  /** Load the native provider in the background and discard the observation. */
  primeStandby(command: HyperVNativeCommand, signal: AbortSignal): () => void {
    signal.throwIfAborted();
    this.discardPrime(this.primed);
    const primed = {
      target: targetOf(command),
      process: this.start(),
      ready: false,
    };
    this.primed = primed;
    void measureHyperV(
      "native.inspect.warmup",
      command.vmId ?? command.owner,
      () => primed.process.read(command, signal),
    ).then(
      () => {
        if (signal.aborted) this.discardPrime(primed);
        else primed.ready = true;
      },
      () => this.discardPrime(primed),
    );
    return () => this.discardPrime(primed);
  }

  private discardPrime(reader: NativeReader | undefined): void {
    if (!reader || this.primed !== reader) return;
    this.primed = undefined;
    reader.process.close();
  }

  read(
    allocation: string,
    scope: string,
    command: HyperVNativeCommand,
    signal: AbortSignal,
    begin: boolean,
  ): Promise<unknown> | undefined {
    const target = targetOf(command);
    let reader = this.readers.get(allocation);
    if (!reader || reader.scope !== scope || reader.target !== target) {
      if (!begin) return undefined;
      this.close(allocation);
      signal.throwIfAborted();
      const candidate =
        this.primed?.target === target ? this.primed : undefined;
      const primed = candidate?.ready ? candidate : undefined;
      if (primed) this.primed = undefined;
      else this.discardPrime(candidate);
      reader = { scope, target, process: primed?.process ?? this.start() };
      this.readers.set(allocation, reader);
      if (primed) {
        const claimed = reader;
        return measureHyperV(
          "native.inspect.primed",
          command.vmId ?? command.owner,
          () => this.readCurrent(allocation, claimed, command, signal),
        );
      }
    }
    return this.readCurrent(allocation, reader, command, signal);
  }

  private async readCurrent(
    allocation: string,
    reader: Reader,
    command: HyperVNativeCommand,
    signal: AbortSignal,
  ): Promise<unknown> {
    clearTimeout(reader.idle);
    try {
      return await reader.process.read(command, signal);
    } catch (error) {
      if (this.readers.get(allocation) === reader) this.close(allocation);
      throw error;
    } finally {
      if (this.readers.get(allocation) === reader) {
        // The native inspect budget also bounds an abandoned optimization.
        // A later request simply opens a fresh reader.
        reader.idle = setTimeout(
          () => this.close(allocation, reader.scope),
          15_000,
        );
        reader.idle.unref();
      }
    }
  }

  close(allocation: string, scope?: string): void {
    const reader = this.readers.get(allocation);
    if (!reader || (scope !== undefined && reader.scope !== scope)) return;
    this.readers.delete(allocation);
    clearTimeout(reader.idle);
    reader.process.close();
  }

  closeAll(): void {
    this.discardPrime(this.primed);
    for (const allocation of this.readers.keys()) this.close(allocation);
  }
}

function targetOf(command: HyperVNativeCommand): string {
  return JSON.stringify([
    command.vmId,
    command.owner,
    command.directory,
    command.specHash,
  ]);
}
