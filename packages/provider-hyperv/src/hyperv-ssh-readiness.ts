import { createHash } from "node:crypto";
import ssh2 from "ssh2";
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
// Fixed public source, never interpolates a path, credential or command from a tenant.
// Only the guest's random one-byte TEMP file is written; it is deleted in finally.
const WINDOWS_SCRIPT = String.raw`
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
  # OPTIONAL_OS_RELEASE
} finally { if ($path -and [IO.File]::Exists($path)) { [IO.File]::Delete($path) } }
`;
function windowsCheck(includeOsRelease: boolean): string {
  const script = WINDOWS_SCRIPT.replace(
    "# OPTIONAL_OS_RELEASE",
    includeOsRelease
      ? "try { [Console]::Out.WriteLine((Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).Caption) } catch {}"
      : "",
  );
  return (
    "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
    Buffer.from(script, "utf16le").toString("base64")
  );
}
const WINDOWS_CHECK = windowsCheck(false);
const WINDOWS_CHECK_WITH_RELEASE = windowsCheck(true);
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
  let command = input.guestOs === "windows" ? WINDOWS_CHECK : LINUX_CHECK;
  if (input.includeOsRelease) {
    command =
      input.guestOs === "windows"
        ? WINDOWS_CHECK_WITH_RELEASE
        : `${LINUX_CHECK} && (${linuxGuestReleaseCommand})`;
  }
  const output = await runSshReadinessCommand(input, command, "Hyper-V", now);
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
  if (
    output.exitCode !== 0 ||
    (lines.length !== 4 && !(input.includeOsRelease && lines.length === 5)) ||
    !accountMatches ||
    os !== input.guestOs ||
    arch !== input.architecture ||
    lines[3] !== "hitchlet-scratch-writable"
  )
    throw Error("Hyper-V SSH guest facts or scratch check did not match");
  const release = guestOsRelease(lines[4]);
  return {
    authenticated: true,
    username: input.username,
    hostKeyFingerprint: input.hostKeyFingerprint,
    clientPublicKeyFingerprint: input.clientPublicKeyFingerprint,
    guestOs: os,
    architecture: arch,
    scratchWritable: true,
    ...(release ? { guestOsRelease: release } : {}),
  };
}
export function createHyperVReadinessPorts(): Pick<
  HyperVExecutionProviderOptions,
  "ssh"
> {
  return { ssh: { verify: probeHyperVSsh } };
}
