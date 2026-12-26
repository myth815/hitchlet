import { spawn } from "node:child_process";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";
import type { HyperVNativeCommand } from "./hyperv.js";

export interface HyperVInspectionProcess {
  read(command: HyperVNativeCommand, signal: AbortSignal): Promise<unknown>;
  close(): void;
}

/** A fixed PowerShell program returns exactly one JSON line per native inspection. */
export function startHyperVInspectionProcess(
  binary = "powershell.exe",
  args = hyperVPowerShellProgram(
    new URL("./hyperv-inspect-worker.ps1", import.meta.url),
  ),
): HyperVInspectionProcess {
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

  const close = () => {
    if (closed) return;
    closed = true;
    const current = pending;
    pending = undefined;
    current?.detach();
    current?.reject(Error("Hyper-V inspection process stopped"));
    child.stdin.destroy();
    child.kill();
  };
  child.on("close", close);
  child.on("error", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  child.stderr.resume();
  child.stdout.on("data", (chunk: Buffer) => {
    if (!pending || response.length + chunk.length > 1024 * 1024) {
      close();
      return;
    }
    response = Buffer.concat([response, chunk]);
    const end = response.indexOf(10);
    if (end === -1) return;
    if (end !== response.length - 1) {
      close();
      return;
    }
    let result: unknown;
    try {
      result = JSON.parse(response.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      close();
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
          detach: () => signal.removeEventListener("abort", close),
        };
        signal.addEventListener("abort", close, { once: true });
        child.stdin.write(JSON.stringify(command) + "\n");
      });
    },
    close,
  };
}
