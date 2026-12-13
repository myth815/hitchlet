import { fileURLToPath } from "node:url";

// Run a bundled program as a command. The machine's script execution policy
// stays in effect for scripts launched outside this adapter.
export function hyperVPowerShellProgram(file: URL): string[] {
  const path = fileURLToPath(file).replaceAll("'", "''");
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `$hitchletProgram = '${path}'; & ([ScriptBlock]::Create([IO.File]::ReadAllText($hitchletProgram)))`,
  ];
}
