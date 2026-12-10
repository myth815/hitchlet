import type { HostCleanupTarget } from "@hitchlet/contracts/admin";
import { unixCleanup, unixOwnership } from "./enrollment-unix-ownership.js";
import {
  windowsCleanup,
  windowsOwnership,
} from "./enrollment-windows-ownership.js";

export interface EnrollmentScriptConfiguration {
  readonly origin: string;
  readonly sshSource: string;
  readonly controllerId?: string;
  readonly clean?: boolean;
  readonly automaticCleanup?: boolean;
  readonly target?: HostCleanupTarget;
}

/** Renders a reusable, self-contained setup script for the selected shell. */
export function renderEnrollmentScript(
  script: "sh" | "cmd",
  settings: EnrollmentScriptConfiguration,
): string {
  const { origin, sshSource } = settings;
  const controllerId =
    settings.controllerId ?? "00000000-0000-4000-8000-000000000000";
  const target = settings.target;
  const cleanupGrants = retiredGrants(target);
  const assign = (value: string): string =>
    "'" + value.replaceAll("'", "'\\''") + "'";
  if (script === "sh") {
    return [
      "#!/bin/sh",
      "set -eu",
      "origin=" + assign(origin),
      "controller_host=" + assign(new URL(origin).hostname),
      "source=" + assign(sshSource),
      "controller_id=" + assign(controllerId),
      "cleanup_identity=" + assign(target?.identity ?? ""),
      "cleanup_grants=" + assign(cleanupGrants),
      "automatic_cleanup=" + (settings.automaticCleanup ? "1" : "0"),
      settings.clean ? unixCleanup : unixBootstrap,
    ].join("\n");
  }
  return [
    "@echo off",
    'set "HITCHLET_BOOTSTRAP_FILE=%~f0"',
    "powershell.exe -NoLogo -NoProfile -NonInteractive -Command \"& ([ScriptBlock]::Create(([regex]::Split((Get-Content -Raw -Encoding UTF8 -LiteralPath $env:HITCHLET_BOOTSTRAP_FILE),'(?m)^#HITCHLET-POWERSHELL\\r?\\n'))[1]))\"",
    "exit /b %errorlevel%",
    "#HITCHLET-POWERSHELL",
    windowsEnrollmentProgram(settings, controllerId, cleanupGrants),
  ].join("\r\n");
}

function windowsEnrollmentProgram(
  settings: EnrollmentScriptConfiguration,
  controllerId: string,
  cleanupGrants: string,
): string {
  const { origin, sshSource, target } = settings;
  const psLiteral = (value: string): string =>
    "'" + value.replaceAll("'", "''") + "'";
  return [
    "$ErrorActionPreference = 'Stop'",
    "$origin = " + psLiteral(origin),
    "$source = " + psLiteral(sshSource),
    "$controllerId = " + psLiteral(controllerId),
    "$cleanupIdentity = " + psLiteral(target?.identity ?? ""),
    "$cleanupGrants = " + psLiteral(cleanupGrants),
    "$automaticCleanup = " + (settings.automaticCleanup ? "$true" : "$false"),
    settings.clean ? windowsCleanup : windowsBootstrap,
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
    sshSource: "",
    clean: true,
    automaticCleanup: true,
  };
  if (platform === "windows")
    return windowsEnrollmentProgram(
      settings,
      controllerId,
      retiredGrants(target),
    );
  const program = renderEnrollmentScript("sh", settings);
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

const unixBootstrap = [
  'display=""',
  'if [ "$#" -ne 0 ]; then',
  '  if [ "$#" -ne 2 ] || [ "$1" != "--name" ]; then printf "%s\\n" "Usage: RegisterMachine.sh [--name MACHINE_NAME]" >&2; exit 2; fi',
  '  display="$2"',
  "fi",
  'test "$(id -u)" = 0 || { printf "%s\\n" "Run the command as an administrator (sudo)." >&2; exit 1; }',
  "system=$(uname -s)",
  'case "$system" in Linux) state=/var/lib/hitchlet; platform=linux ;; Darwin) state=/var/db/hitchlet; platform=macos ;; *) exit 2 ;; esac',
  unixOwnership,
  "identity=$(stored_identity)",
  'if [ -z "$identity" ]; then identity=$(new_marker); fi',
  'valid_marker "$identity" || { printf "%s\\n" "Invalid local installation identity." >&2; exit 3; }',
  'if ! test -s "$state/identity"; then printf "%s\\n" "$identity" > "$work/record"; mv -f "$work/record" "$state/identity"; fi',
  'enrollment_url="$origin/v1/host-enrollments"',
  "post_linux() {",
  '  wget -4 -qO - -T "$3" -t 1 --max-redirect=0 --header="Content-Type: text/plain" --post-data="$2" "$enrollment_url/$1"',
  "}",
  'if [ "$system" = Linux ]; then',
  "  peer=$(getent ahostsv4 \"$controller_host\" | awk 'NR == 1 { print $1; exit }')",
  '  address=$(ip -4 route get "$peer" | awk \'{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }\')',
  '  if [ -z "$address" ]; then printf "%s\\n" "Unable to find the local IPv4 route to the Controller." >&2; exit 4; fi',
  '  post_linux bootstrap "$identity" 20 > "$work/public"',
  "else",
  '  address=$(/usr/bin/curl -fsS --max-time 20 -H "Content-Type: text/plain" --data-binary "$identity" --output "$work/public" --write-out "%{local_ip}" "$enrollment_url/bootstrap")',
  "fi",
  'key=$(cat "$work/public")',
  'valid_key "$key" || { printf "%s\\n" "Controller returned an invalid SSH key." >&2; exit 3; }',
  'grant="$grants/$controller_id.pub"',
  'history=""',
  'if [ -f "$manifest" ] || [ -e "$state/managed-user" ] || id hitchlet >/dev/null 2>&1; then history=$(retired_grants || :); fi',
  "choose_account",
  "prune_archived_grants",
  'case "$system" in',
  "  Linux)",
  "    if ! command -v sshd >/dev/null 2>&1 && ! test -x /usr/sbin/sshd; then",
  "      if command -v apt-get >/dev/null 2>&1; then",
  "        apt-get -q update && DEBIAN_FRONTEND=noninteractive apt-get -qy install openssh-server sudo",
  "      elif command -v dnf >/dev/null 2>&1; then dnf -qy install openssh-server sudo; else exit 3; fi",
  "    fi",
  '    if ! id "$username" >/dev/null 2>&1; then',
  '      useradd --create-home --comment "Hitchlet-managed-$marker" --shell /bin/sh "$username"',
  "      nonce=$(openssl rand -hex 24)",
  '      printf "%s:%s\\n" "$username" "$nonce" | chpasswd',
  "    fi",
  "    install -d -m 0755 /run/sshd",
  "    sshPort=$(/usr/sbin/sshd -T | awk '$1 == \"port\" {print $2; exit}')",
  '    if command -v ufw >/dev/null 2>&1 && LC_ALL=C ufw status | grep -q "^Status: active"; then',
  '      ufw allow from "$source" to any port "$sshPort" proto tcp comment "hitchlet:$controller_id"',
  "    fi",
  "    if ! systemctl is-active --quiet ssh.service && ! systemctl is-active --quiet sshd.service; then",
  "      systemctl enable --now ssh.service || systemctl enable --now sshd.service",
  "    fi",
  "    ;;",
  "  Darwin)",
  "    sshPort=22",
  '    if ! id "$username" >/dev/null 2>&1; then',
  '      /usr/sbin/sysadminctl -addUser "$username" -fullName "Hitchlet-managed-$marker" -password "$(openssl rand -hex 24)" -admin',
  "    fi",
  '    if ! /usr/sbin/systemsetup -getremotelogin | grep -q ": On"; then /usr/sbin/systemsetup -setremotelogin on; fi',
  "    if dscl . -read /Groups/com.apple.access_ssh >/dev/null 2>&1; then",
  '      /usr/sbin/dseditgroup -o edit -a "$username" -t user com.apple.access_ssh',
  "    fi",
  "    ;;",
  "esac",
  'native_principal=$(principal "$username")',
  'owned "$username" "$native_principal" "$marker" || exit 3',
  'save_account "$native_principal"',
  'previous_key=""',
  'if [ -f "$grant" ]; then previous_key=$(cat "$grant"); fi',
  'change_authorized_keys "$username" "$previous_key" "$key"',
  'printf "%s\\n" "$key" > "$work/record"; mv -f "$work/record" "$grant"',
  'printf "%s ALL=(ALL) NOPASSWD: ALL\\n" "$username" > "/etc/sudoers.d/hitchlet-$marker"',
  'chmod 440 "/etc/sudoers.d/hitchlet-$marker"',
  'visudo -c -f "/etc/sudoers.d/hitchlet-$marker" >/dev/null',
  "hostkey=$(awk '{print $1 \" \" $2}' /etc/ssh/ssh_host_ed25519_key.pub)",
  'body=$(printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s" "$identity" "$address" "$sshPort" "$hostkey" "$display" "$username" "$platform" "$native_principal" "$marker")',
  'if [ "$system" = Linux ]; then',
  '  result=$(post_linux ready "$body" 30)',
  "else",
  '  result=$(/usr/bin/curl -fsS --max-time 30 -H "Content-Type: text/plain" --data-binary "$body" "$enrollment_url/ready")',
  "fi",
  'if ! printf "%s" "$result" | grep -q \'"error":null\'; then',
  '  printf "Controller registration failed: %s\\n" "$result" >&2',
  "  exit 1",
  "fi",
  'printf "%s\\n" "$result"',
  "",
].join("\n");

const windowsBootstrap = [
  "$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())",
  'if (!$admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run the command as an administrator." }',
  "$displayName = $env:HITCHLET_BOOTSTRAP_NAME",
  windowsOwnership,
  '$idFile = Join-Path $state "identity"',
  "$identity = Read-Installation",
  "if (!$identity) { $identity = [guid]::NewGuid().ToString() }",
  'if (!(Is-Marker $identity)) { throw "Invalid local installation identity." }',
  "if (!(Test-Path -LiteralPath $idFile)) { Save-Text $idFile $identity }",
  '$enrollmentUrl = "$origin/v1/host-enrollments"',
  '$key = Invoke-RestMethod -UseBasicParsing -Uri "$enrollmentUrl/bootstrap" -ContentType "text/plain" -Method Post -Body $identity -TimeoutSec 20',
  'if (!(Is-Key $key)) { throw "Controller returned an invalid SSH key." }',
  '$history = ""',
  "if ((Test-Path -LiteralPath $manifest) -or (Get-LocalUser -Name hitchlet -ErrorAction SilentlyContinue)) { $history = Read-RetiredGrants }",
  "Select-ManagedAccount",
  "Remove-RetiredGrants $history",
  "$rule = Get-NetFirewallRule -Name OpenSSH-Server-In-TCP -ErrorAction SilentlyContinue",
  "if (!(Get-Service sshd -ErrorAction SilentlyContinue)) { Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null }",
  "if (!$rule) {",
  "  if (Get-NetFirewallRule -Name OpenSSH-Server-In-TCP -ErrorAction SilentlyContinue) { Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -RemoteAddress $source }",
  "  else { New-NetFirewallRule -Name OpenSSH-Server-In-TCP -Direction Inbound -Action Allow -Protocol TCP -LocalPort 22 -RemoteAddress $source | Out-Null }",
  "}",
  "if (!(Get-LocalUser -Name $script:username -ErrorAction SilentlyContinue)) {",
  '  $password = ConvertTo-SecureString ("Vs7!"+[guid]::NewGuid().ToString()+[guid]::NewGuid().ToString()) -AsPlainText -Force',
  '  New-LocalUser -Name $script:username -Password $password -Description "Hitchlet:$script:marker" | Out-Null',
  '  $group = Get-LocalGroup -SID "S-1-5-32-544"',
  "  Add-LocalGroupMember -Group $group -Member $script:username",
  "}",
  "$nativePrincipal = (Get-LocalUser -Name $script:username).SID.Value",
  "Save-Account $nativePrincipal",
  "Set-Service -Name sshd -StartupType Automatic",
  "Start-Service sshd",
  '$authFile = Join-Path $sshRoot ("hitchlet-" + $script:marker + "-authorized_keys")',
  '$previousKey = if (Test-Path -LiteralPath $grant) { [IO.File]::ReadAllText($grant).Trim() } else { "" }',
  "Update-AuthorizedKeys $authFile $previousKey $key",
  "Save-Text $grant $key",
  "Set-AccountSshConfiguration",
  '$hostKey = ((Get-Content (Join-Path $env:ProgramData "ssh\\ssh_host_ed25519_key.pub")).Split(" ") | Select-Object -First 2) -join " "',
  "$url = [uri]$origin",
  "$socket = [Net.Sockets.UdpClient]::new()",
  "$socket.Connect($url.DnsSafeHost, $url.Port)",
  "$address = $socket.Client.LocalEndPoint.Address.IPAddressToString",
  "$socket.Dispose()",
  '$body = [Text.Encoding]::UTF8.GetBytes(($identity,$address,"22",$hostKey,$displayName,$script:username,"windows",$nativePrincipal,$script:marker -join [char]10))',
  '$result = Invoke-RestMethod -UseBasicParsing -Uri "$enrollmentUrl/ready" -ContentType "text/plain; charset=utf-8" -Method Post -Body $body -TimeoutSec 30',
  'if ($result.error -or !$result.machineId) { throw "Controller registration failed: $($result.error)" }',
  "$result",
  "",
].join("\n");
