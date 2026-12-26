import type { HyperVInspectionProcess } from "./hyperv-inspection-process.js";
import { measureHyperV } from "./hyperv-timings.js";
import type { HyperVNativeCommand } from "./hyperv.js";

type PrimedReader = {
  target: string;
  process: HyperVInspectionProcess;
};
type Reader = PrimedReader & {
  scope: string;
  idle?: NodeJS.Timeout;
};

/** Retains a read-only process for one exact allocation attempt and native VM. */
export class HyperVProvisionInspection {
  private readonly readers = new Map<string, Reader>();

  private primed: PrimedReader | undefined;

  constructor(private readonly start: () => HyperVInspectionProcess) {}

  /** Load the native provider for this VM and discard the pre-claim observation. */
  async primeStandby(
    command: HyperVNativeCommand,
    signal: AbortSignal,
  ): Promise<() => void> {
    signal.throwIfAborted();
    this.discardPrime(this.primed);
    const primed = { target: targetOf(command), process: this.start() };
    this.primed = primed;
    try {
      await primed.process.read(command, signal);
      signal.throwIfAborted();
      return () => this.discardPrime(primed);
    } catch (error) {
      this.discardPrime(primed);
      throw error;
    }
  }

  private discardPrime(reader: PrimedReader | undefined): void {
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
      const primed = this.primed?.target === target ? this.primed : undefined;
      if (primed) this.primed = undefined;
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
