import { createHash } from "node:crypto";
import ssh2 from "ssh2";
import { VmToolDiskSchema, type VmToolDisk } from "@hitchlet/contracts";
import type {
  HyperVExecutionProviderOptions,
  HyperVSshEvidence,
} from "./hyperv-provider.js";
import {
  guestOsRelease,
  linuxGuestReleaseCommand,
  runSshReadinessCommand,
  type SshReadinessInput,
} from "@hitchlet/provider-ssh";

const LINUX_CHECK =
  "id -un && uname -s && uname -m && test -w /tmp && printf 'hitchlet-scratch-writable\\n'";
const INFRASTRUCTURE_CHECK = [
  "uname -m",
  "systemd-detect-virt --vm",
  "sed -n 's/^ID=//p' /etc/os-release",
  "sudo -n cat /sys/class/dmi/id/product_uuid",
  "sudo -n docker --host unix:///var/run/docker.sock info --format '{{.ID}}'",
  "cat /sys/class/net/*/address",
].join(" && ");
const INFRASTRUCTURE_RELEASE = `(release=$(${linuxGuestReleaseCommand}); printf 'os-release=%s\\n' "$release")`;

/** Returns the SSH fingerprint of the specified public or private key. */
export function hyperVSshKeyFingerprint(key: string, privateKey = false) {
  const parsed = ssh2.utils.parseKey(key);
  if (parsed instanceof Error || parsed.isPrivateKey() !== privateKey)
    throw Error(
      privateKey ? "Hyper-V private key invalid" : "Hyper-V public key invalid",
    );
  return (
    "SHA256:" +
    createHash("sha256")
      .update(parsed.getPublicSSH())
      .digest("base64")
      .replace(/=+$/, "")
  );
}

/** Read the Ubuntu identity and local Docker Engine over the pinned guest SSH channel. */
export async function probeHyperVInfrastructure(
  input: SshReadinessInput & { readonly includeOsRelease?: boolean },
  now = Date.now,
): Promise<
  Readonly<{
    guestSystemUuid: string;
    engineId: string;
    ethernetMacs: readonly string[];
    guestOsRelease?: string;
  }>
> {
  const output = await runSshReadinessCommand(
    input,
    input.includeOsRelease
      ? `${INFRASTRUCTURE_CHECK} && ${INFRASTRUCTURE_RELEASE}`
      : INFRASTRUCTURE_CHECK,
    "Hyper-V",
    now,
  );
  const [architecture, virtualization, os, rawUuid, engineId, ...details] =
    output.stdout.trimEnd().split("\n");
  const guestSystemUuid = rawUuid?.trim().toLowerCase();
  if (
    output.exitCode !== 0 ||
    architecture !== "x86_64" ||
    virtualization !== "microsoft" ||
    os !== "ubuntu" ||
    !guestSystemUuid ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(guestSystemUuid) ||
    !engineId ||
    !/^[A-Za-z0-9:._-]{1,120}$/.test(engineId)
  )
    throw Error(
      "Hyper-V Ubuntu guest or native Docker Engine was not verified",
    );
  const release = !input.includeOsRelease
    ? undefined
    : guestOsRelease(
        details
          .find((line) => line.startsWith("os-release="))
          ?.slice("os-release=".length),
      );
  return {
    guestSystemUuid,
    engineId,
    ethernetMacs: details
      .filter((line) => !line.startsWith("os-release="))
      .map((mac) => mac.replaceAll(":", "").trim().toLowerCase()),
    ...(release ? { guestOsRelease: release } : {}),
  };
}
// The tenant runs this with its normal SSH identity. The tool VHDX has already
// been exposed by the guest's storage service. Only explicitly named links are examined.
const WINDOWS_TOOL_CHECK = String.raw`
function Confirm-Directory([string]$path, [bool]$create) {
  try { $attributes = [IO.File]::GetAttributes($path) }
  catch [IO.FileNotFoundException] {
    if (!$create) { throw }
    $null = [IO.Directory]::CreateDirectory($path)
    $attributes = [IO.File]::GetAttributes($path)
  }
  if (!($attributes -band [IO.FileAttributes]::Directory) -or ($attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'guest_workspace_directory_invalid'
  }
}
function Read-Directory([string]$path) {
  $files = [IO.Directory]::EnumerateFileSystemEntries($path).GetEnumerator()
  try { $null = $files.MoveNext() } finally { $files.Dispose() }
}
$toolVolume = [IO.DriveInfo]::new('U:\')
if ($toolVolume.DriveType -ne [IO.DriveType]::Fixed -or $toolVolume.DriveFormat -ne 'NTFS') { throw 'guest_tool_volume_not_local_ntfs' }
Read-Directory 'U:\'
$workspace = 'W:\Workspace'
if ($junctions.Count) {
  if ([IO.DriveInfo]::new('W:\').DriveType -ne [IO.DriveType]::Fixed) { throw 'guest_workspace_not_local' }
  Confirm-Directory $workspace $false
}
foreach ($relative in $junctions) {
  $parts = $relative.Split('\')
  $source = 'U:\'
  for ($i = 0; $i -lt $parts.Length - 1; $i++) {
    $source = [IO.Path]::Combine($source, $parts[$i])
    Confirm-Directory $source $false
  }
  # Read the requested directory entry, including a Junction whose lease-local
  # target directory has yet to be created.
  $entries = @(Get-ChildItem -LiteralPath $source -Filter $parts[-1] -Force | Where-Object Name -eq $parts[-1])
  if ($entries.Count -ne 1) { throw 'guest_tool_junction_required' }
  $link = $entries[0]
  $source = [IO.Path]::Combine($source, $parts[-1])
  $targets = @($link.Target)
  if (!$link.PSIsContainer -or $link.LinkType -ne 'Junction' -or $targets.Count -ne 1) { throw 'guest_tool_junction_required' }
  $target = ([string]$targets[0]).TrimEnd('\')
  if ($target.StartsWith('\??\') -or $target.StartsWith('\\?\')) { $target = $target.Substring(4) }
  if ($target -ine $workspace) {
    if (!$target.StartsWith($workspace + '\', [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFullPath($target) -ine $target) { throw 'guest_tool_junction_outside_workspace' }
    $current = $workspace
    foreach ($part in $target.Substring($workspace.Length + 1).Split('\')) {
      if (!$part -or $part -match '[ .]$|^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(\.|$)' -or
          $part.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ne -1) { throw 'guest_tool_junction_target_invalid' }
      $current = [IO.Path]::Combine($current, $part)
      Confirm-Directory $current $verifyWrites
    }
  }
  if (!$verifyWrites) {
    Read-Directory $source
    continue
  }
  $token = [Guid]::NewGuid().ToString('N')
  $name = 'hitchlet-probe-' + $token
  $viaLink = [IO.Path]::Combine($source, $name)
  $direct = [IO.Path]::Combine($target, $name)
  $owned = $null
  try {
    $file = [IO.File]::Open($viaLink, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $owned = $viaLink
    try {
      $bytes = [Text.Encoding]::UTF8.GetBytes($token)
      $file.Write($bytes, 0, $bytes.Length)
    } finally { $file.Dispose() }
    if ([IO.File]::ReadAllText($direct) -cne $token) { throw 'guest_tool_junction_write_mismatch' }
    [IO.File]::Move($viaLink, $viaLink + '.renamed')
    $owned = $viaLink + '.renamed'
    if ([IO.File]::Exists($direct) -or [IO.File]::ReadAllText($direct + '.renamed') -cne $token) { throw 'guest_tool_junction_rename_mismatch' }
    [IO.File]::Delete($owned)
    $owned = $null
    if ([IO.File]::Exists($direct + '.renamed')) { throw 'guest_tool_junction_delete_mismatch' }
  } finally { if ($owned) { [IO.File]::Delete($owned) } }
}
[Console]::Out.WriteLine('hitchlet-tool-volume-verified')
`;

const WINDOWS_SCRIPT = String.raw`
# TOOL_PARAMETERS
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$path=$null
try {
  # Read native OS facts without WMI access, which an ordinary SSH user need not have.
  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -ne 'X64') { throw 'guest_environment_mismatch' }
  $name=[Security.Principal.WindowsIdentity]::GetCurrent().Name
  $name=$name.Substring($name.LastIndexOf('\')+1)
  $path=[IO.Path]::Combine([IO.Path]::GetTempPath(),('hitchlet-probe-'+[Guid]::NewGuid().ToString('N')))
  $file=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try { $file.WriteByte(0); $file.Flush() } finally { $file.Dispose() }
  [Console]::Out.WriteLine($name)
  [Console]::Out.WriteLine('Windows')
  [Console]::Out.WriteLine('amd64')
  [Console]::Out.WriteLine('hitchlet-scratch-writable')
  # TOOL_CHECK
  # OPTIONAL_OS_RELEASE
} finally { if ($path -and [IO.File]::Exists($path)) { [IO.File]::Delete($path) } }
`;
function encodedPowerShell(script: string): string {
  return (
    "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
    Buffer.from(script, "utf16le").toString("base64")
  );
}

function windowsCheck(
  includeOsRelease: boolean,
  toolDisk?: VmToolDisk,
  verifyWrites = true,
) {
  const script = WINDOWS_SCRIPT.replace(
    "# TOOL_PARAMETERS",
    toolDisk ? "param([string[]]$junctions, [bool]$verifyWrites)" : "",
  )
    .replace("# TOOL_CHECK", toolDisk ? WINDOWS_TOOL_CHECK : "")
    .replace(
      "# OPTIONAL_OS_RELEASE",
      includeOsRelease
        ? "try { [Console]::Out.WriteLine((Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).Caption) } catch {}"
        : "",
    );
  if (!toolDisk) return { command: encodedPowerShell(script) };
  // Windows OpenSSH's default cmd.exe limits each command line to 8,191
  // characters. Supply the fixed program and path data as separate JSON fields
  // on stdin. Names from the Ticket never enter the PowerShell program.
  const command = encodedPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
try {
  $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())) | ConvertFrom-Json
  & ([ScriptBlock]::Create($payload.script)) $payload.junctions $payload.verifyWrites
} catch { exit 1 }
`);
  return {
    command,
    stdin:
      Buffer.from(
        JSON.stringify({
          script,
          junctions: toolDisk.workspaceJunctions ?? [],
          verifyWrites,
        }),
      ).toString("base64") + "\n",
  };
}
export type HyperVSshProbeInput = Parameters<
  HyperVExecutionProviderOptions["ssh"]["verify"]
>[0];
/** Native guest check only; does not require Node, Python, administrator elevation or host changes. */
export async function probeHyperVSsh(
  input: HyperVSshProbeInput,
  now = Date.now,
): Promise<HyperVSshEvidence> {
  if (
    input.architecture !== "amd64" ||
    !["windows", "linux"].includes(input.guestOs)
  )
    throw Error("Hyper-V SSH guest environment is unsupported");
  const toolDisk = input.toolDisk
    ? VmToolDiskSchema.parse(input.toolDisk)
    : undefined;
  if (toolDisk && input.guestOs !== "windows")
    throw Error("Tool volume verification requires a Windows guest");
  const probe =
    input.guestOs === "windows"
      ? windowsCheck(
          input.includeOsRelease === true,
          toolDisk,
          input.checkWorkspaceWrites,
        )
      : {
          command: input.includeOsRelease
            ? `cloud-init status --wait >/dev/null && ${LINUX_CHECK} && (${linuxGuestReleaseCommand})`
            : LINUX_CHECK,
        };
  const output = await runSshReadinessCommand(
    input,
    probe.command,
    "Hyper-V",
    now,
    probe.stdin,
  );
  const lines = output.stdout.replace(/\r/g, "").trimEnd().split("\n");
  const os =
    lines[1] === "Windows"
      ? "windows"
      : lines[1] === "Linux"
        ? "linux"
        : undefined;
  const arch =
    lines[2] === "amd64" || lines[2] === "x86_64" ? "amd64" : undefined;
  const accountMatches =
    input.guestOs === "windows"
      ? lines[0]?.toLowerCase() === input.username.toLowerCase()
      : lines[0] === input.username;
  const releaseIndex = toolDisk ? 5 : 4;
  if (
    output.exitCode !== 0 ||
    (lines.length !== releaseIndex &&
      !(input.includeOsRelease && lines.length === releaseIndex + 1)) ||
    !accountMatches ||
    os !== input.guestOs ||
    arch !== input.architecture ||
    lines[3] !== "hitchlet-scratch-writable" ||
    (toolDisk && lines[4] !== "hitchlet-tool-volume-verified")
  )
    throw Error("Hyper-V SSH guest facts or scratch check did not match");
  const release = guestOsRelease(lines[releaseIndex]);
  return {
    authenticated: true,
    username: input.username,
    hostKeyFingerprint: input.hostKeyFingerprint,
    clientPublicKeyFingerprint: input.clientPublicKeyFingerprint,
    guestOs: os,
    architecture: arch,
    scratchWritable: true,
    ...(toolDisk ? { toolDiskVerified: true as const } : {}),
    ...(release ? { guestOsRelease: release } : {}),
  };
}
export function createHyperVReadinessPorts(): Pick<
  HyperVExecutionProviderOptions,
  "ssh"
> {
  return { ssh: { verify: probeHyperVSsh } };
}
