import type { HyperVInspectionProcess } from "./hyperv-inspection-process.js";
import type { HyperVNativeCommand } from "./hyperv.js";

type Reader = {
  scope: string;
  target: string;
  process: HyperVInspectionProcess;
  idle?: NodeJS.Timeout;
};

/** Retains a read-only process for one exact allocation attempt and native VM. */
export class HyperVProvisionInspection {
  private readonly readers = new Map<string, Reader>();

  constructor(private readonly start: () => HyperVInspectionProcess) {}

  read(
    allocation: string,
    scope: string,
    command: HyperVNativeCommand,
    signal: AbortSignal,
    begin: boolean,
  ): Promise<unknown> | undefined {
    const target = JSON.stringify([
      command.vmId,
      command.owner,
      command.directory,
      command.specHash,
    ]);
    let reader = this.readers.get(allocation);
    if (!reader || reader.scope !== scope || reader.target !== target) {
      if (!begin) return undefined;
      this.close(allocation);
      signal.throwIfAborted();
      reader = { scope, target, process: this.start() };
      this.readers.set(allocation, reader);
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
    for (const allocation of this.readers.keys()) this.close(allocation);
  }
}
