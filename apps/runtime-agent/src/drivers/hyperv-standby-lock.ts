import { spawn } from "node:child_process";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";
import { currentCommandDeadlineMs } from "../command-exec.js";
import { windowsPowerShell } from "../windows-powershell.js";

export type HyperVStandbyLock = <T>(
  path: string,
  work: () => Promise<T>,
  wait?: boolean,
) => Promise<T>;

/** The native file handle is closed when either process exits. The file itself
 * has no ownership meaning and is never unlinked while another process may open it. */
export const withHyperVStandbyLock: HyperVStandbyLock = async (
  path,
  work,
  wait = true,
) => {
  if (process.platform !== "win32")
    throw Error("Windows standby locks require Windows");
  const child = spawn(
    windowsPowerShell(),
    hyperVPowerShellProgram(
      new URL("./hyperv-standby-lock.ps1", import.meta.url),
    ),
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  child.stdin.on("error", () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () =>
        reject(Error("Windows standby lock unavailable")),
      );
      child.stdout.once("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").trim() === "held") resolve();
        else reject(Error("Windows standby lock unavailable"));
      });
      child.stdin.write(
        JSON.stringify({
          path,
          wait,
          deadlineMs: currentCommandDeadlineMs() ?? Date.now() + 30_000,
        }) + "\n",
      );
    });
    return await work();
  } finally {
    child.stdin.end();
    await closed;
  }
};
