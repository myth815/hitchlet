import type { HostCleanupTarget } from "@hitchlet/contracts/admin";
import { unixCleanup } from "./enrollment-unix-ownership.js";
import { windowsCleanup } from "./enrollment-windows-ownership.js";

interface CleanupScriptConfiguration {
  readonly origin: string;
  readonly controllerId: string;
  readonly automaticCleanup?: boolean;
  readonly target?: HostCleanupTarget;
}

/** Renders a self-contained script for retired SSH authorizations for the selected shell. */
export function renderHostCleanupScript(
  script: "sh" | "cmd",
  settings: CleanupScriptConfiguration,
): string {
  const { origin, controllerId, target } = settings;
  const cleanupGrants = retiredGrants(target);
  const assign = (value: string): string =>
    "'" + value.replaceAll("'", "'\\''") + "'";
  if (script === "sh") {
    return [
      "#!/bin/sh",
      "set -eu",
      "origin=" + assign(origin),
      "controller_id=" + assign(controllerId),
      "cleanup_identity=" + assign(target?.identity ?? ""),
      "cleanup_grants=" + assign(cleanupGrants),
      "automatic_cleanup=" + (settings.automaticCleanup ? "1" : "0"),
      unixCleanup,
    ].join("\n");
  }
  return [
    "@echo off",
    'set "HITCHLET_CLEANUP_FILE=%~f0"',
    "powershell.exe -NoLogo -NoProfile -NonInteractive -Command \"& ([ScriptBlock]::Create(([regex]::Split((Get-Content -Raw -Encoding UTF8 -LiteralPath $env:HITCHLET_CLEANUP_FILE),'(?m)^#HITCHLET-POWERSHELL\\r?\\n'))[1]))\"",
    "exit /b %errorlevel%",
    "#HITCHLET-POWERSHELL",
    windowsCleanupProgram(settings, controllerId, cleanupGrants),
  ].join("\r\n");
}

function windowsCleanupProgram(
  settings: CleanupScriptConfiguration,
  controllerId: string,
  cleanupGrants: string,
): string {
  const { origin, target } = settings;
  const psLiteral = (value: string): string =>
    "'" + value.replaceAll("'", "''") + "'";
  return [
    "$ErrorActionPreference = 'Stop'",
    "$origin = " + psLiteral(origin),
    "$controllerId = " + psLiteral(controllerId),
    "$cleanupIdentity = " + psLiteral(target?.identity ?? ""),
    "$cleanupGrants = " + psLiteral(cleanupGrants),
    "$automaticCleanup = " + (settings.automaticCleanup ? "$true" : "$false"),
    windowsCleanup,
  ].join("\n");
}

function retiredGrants(target: HostCleanupTarget | undefined): string {
  return (
    target?.publicKeys
      .map((key) =>
        [
          target.account?.username ?? "",
          target.account?.platform ?? "",
          target.account?.principal ?? "",
          target.account?.marker ?? "",
          key,
        ].join("|"),
      )
      .join("\n") ?? ""
  );
}

/** Reuses the targeted cleanup under the pinned management SSH session. */
export function renderManagedHostCleanup(
  platform: "linux" | "macos" | "windows",
  origin: string,
  controllerId: string,
  target: HostCleanupTarget,
): string {
  const settings = {
    origin,
    controllerId,
    target,
    automaticCleanup: true,
  };
  if (platform === "windows")
    return windowsCleanupProgram(settings, controllerId, retiredGrants(target));
  const program = renderHostCleanupScript("sh", settings);
  if (platform !== "linux") return program;
  // Linux userdel requires the SSH user to have logged out. Queue a root
  // process independently of that session, with an owner-only temporary file.
  return [
    "set -eu",
    "umask 077",
    `script=$(mktemp /tmp/hitchlet-retire.XXXXXXXX)`,
    `trap 'rm -f "$script"' EXIT`,
    `cat > "$script" <<'HITCHLET_TARGETED_CLEANUP'`,
    program,
    "HITCHLET_TARGETED_CLEANUP",
    String.raw`runner='trap "rm -f \"$1\"" EXIT; /bin/sh "$1"'`,
    `if command -v systemd-run >/dev/null 2>&1 && systemd-run --quiet --on-active=2s /bin/sh -c "$runner" hitchlet-retire "$script"; then`,
    "  trap - EXIT",
    "else",
    `  nohup /bin/sh -c 'sleep 2; exec /bin/sh -c "$1" hitchlet-retire "$2"' hitchlet-retire "$runner" "$script" </dev/null >/dev/null 2>&1 &`,
    "  trap - EXIT",
    "fi",
  ].join("\n");
}
