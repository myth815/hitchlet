import type {
  HyperVExecutionProviderOptions,
  HyperVSshEvidence,
} from "./hyperv-provider.js";
import {
  runSshReadinessCommand,
  type SshReadinessInput,
} from "../ssh/ssh-readiness-command.js";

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

/** Read the Ubuntu identity and local Docker Engine over the pinned guest SSH channel. */
export async function probeHyperVInfrastructure(
  input: SshReadinessInput,
  now = Date.now,
): Promise<
  Readonly<{
    guestSystemUuid: string;
    engineId: string;
    ethernetMacs: readonly string[];
  }>
> {
  const output = await runSshReadinessCommand(
    input,
    INFRASTRUCTURE_CHECK,
    "Hyper-V",
    now,
  );
  const [architecture, virtualization, os, rawUuid, engineId, ...macs] =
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
  return {
    guestSystemUuid,
    engineId,
    ethernetMacs: macs.map((mac) =>
      mac.replaceAll(":", "").trim().toLowerCase(),
    ),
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
} finally { if ($path -and [IO.File]::Exists($path)) { [IO.File]::Delete($path) } }
`;
const WINDOWS_CHECK =
  "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
  Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64");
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
  const output = await runSshReadinessCommand(
    input,
    input.guestOs === "windows" ? WINDOWS_CHECK : LINUX_CHECK,
    "Hyper-V",
    now,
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
  if (
    output.exitCode !== 0 ||
    lines.length !== 4 ||
    !accountMatches ||
    os !== input.guestOs ||
    arch !== input.architecture ||
    lines[3] !== "hitchlet-scratch-writable"
  )
    throw Error("Hyper-V SSH guest facts or scratch check did not match");
  return {
    authenticated: true,
    username: input.username,
    hostKeyFingerprint: input.hostKeyFingerprint,
    clientPublicKeyFingerprint: input.clientPublicKeyFingerprint,
    guestOs: os,
    architecture: arch,
    scratchWritable: true,
  };
}
export function createHyperVReadinessPorts(): Pick<
  HyperVExecutionProviderOptions,
  "ssh"
> {
  return { ssh: { verify: probeHyperVSsh } };
}
