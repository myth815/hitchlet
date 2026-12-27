import { win32 } from "node:path";

/** Selects the sole Windows management interpreter at the native process boundary. */
export function windowsPowerShell(): string {
  if (process.platform !== "win32") return "pwsh";
  return (
    process.env.HITCHLET_PWSH_PATH ||
    win32.join(
      process.env.ProgramFiles || "C:\\Program Files",
      "PowerShell",
      "7",
      "pwsh.exe",
    )
  );
}
