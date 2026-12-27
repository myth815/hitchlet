import { spawn } from "node:child_process";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";
import type { HyperVNativeCommand } from "./hyperv.js";
import { windowsPowerShell } from "../windows-powershell.js";

export interface HyperVPowerShellProcess<Command> {
  read(command: Command, signal: AbortSignal): Promise<unknown>;
  close(): void;
  available(): boolean;
}

export type HyperVInspectionProcess = Pick<
  HyperVPowerShellProcess<HyperVNativeCommand>,
  "read" | "close"
>;

/** A fixed PowerShell program returns exactly one JSON line per native inspection. */
export function startHyperVInspectionProcess(
  binary = windowsPowerShell(),
  args = hyperVPowerShellProgram(
    new URL("./hyperv-inspect-worker.ps1", import.meta.url),
  ),
): HyperVInspectionProcess {
  return startHyperVPowerShellProcess(binary, args);
}

/** Fixed request/response pipes for native worker assets. */
export function startHyperVPowerShellProcess<Command>(
  binary: string,
  args: string[],
  maxOutput = 1024 * 1024,
): HyperVPowerShellProcess<Command> {
  const child = spawn(binary, args, {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let closed = false;
  let pending:
    | {
        resolve(result: unknown): void;
        reject(error: Error): void;
        detach(): void;
      }
    | undefined;
  let response = Buffer.alloc(0);

  const stop = () => {
    if (closed) return;
    closed = true;
    const current = pending;
    pending = undefined;
    current?.detach();
    current?.reject(Error("Hyper-V inspection process stopped"));
    child.stdin.destroy();
    child.kill();
  };
  child.on("close", stop);
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stderr.resume();
  child.stdout.on("data", (chunk: Buffer) => {
    if (!pending || response.length + chunk.length > maxOutput) {
      stop();
      return;
    }
    response = Buffer.concat([response, chunk]);
    const end = response.indexOf(10);
    if (end === -1) return;
    if (end !== response.length - 1) {
      stop();
      return;
    }
    let result: unknown;
    try {
      result = JSON.parse(response.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      stop();
      return;
    }
    const current = pending;
    pending = undefined;
    response = Buffer.alloc(0);
    current.detach();
    current.resolve(result);
  });

  return {
    read(command, signal) {
      if (closed || pending || signal.aborted)
        return Promise.reject(Error("Hyper-V inspection process unavailable"));
      return new Promise((resolve, reject) => {
        pending = {
          resolve,
          reject,
          detach: () => signal.removeEventListener("abort", stop),
        };
        signal.addEventListener("abort", stop, { once: true });
        child.stdin.write(JSON.stringify(command) + "\n");
      });
    },
    available: () => !closed && !pending && child.exitCode === null,
    close() {
      if (closed) return;
      if (pending) {
        stop();
        return;
      }
      closed = true;
      child.stdin.end();
      const deadline = setTimeout(() => child.kill(), 1_000);
      deadline.unref();
      child.once("close", () => clearTimeout(deadline));
    },
  };
}
