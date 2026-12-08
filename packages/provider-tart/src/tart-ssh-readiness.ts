import type { TartSshProbeEvidence } from "./tart-provider.js";
import {
  guestOsRelease,
  linuxGuestReleaseCommand,
  runSshReadinessCommand,
} from "@hitchlet/provider-ssh";
const REMOTE_CHECK =
  "id -un && uname -s && uname -m && test -w /tmp && printf 'hitchlet-scratch-writable\\n'";
const MACOS_RELEASE = "sw_vers -productVersion 2>/dev/null | sed 's/^/macOS /'";
export type TartSshProbeInput = Readonly<{
  host: string;
  port: number;
  username: string;
  privateKey: string;
  hostPublicKey: string;
  hostKeyFingerprint: string;
  clientPublicKeyFingerprint: string;
  guestOS: "linux" | "macos";
  architecture: "arm64";
  includeOsRelease?: boolean;
  deadlineMs: number;
}>;

/** Fixed Tart guest readback; wire/command semantics retained. */
export async function probeTartSsh(
  input: TartSshProbeInput,
  now = Date.now,
): Promise<TartSshProbeEvidence> {
  const releaseCheck =
    input.guestOS === "macos" ? MACOS_RELEASE : linuxGuestReleaseCommand;
  const command = input.includeOsRelease
    ? `${REMOTE_CHECK} && (${releaseCheck})`
    : REMOTE_CHECK;
  const output = await runSshReadinessCommand(input, command, "Tart", now);
  const lines = output.stdout.replace(/\r/g, "").trimEnd().split("\n");
  const observedOS =
    lines[1] === "Darwin"
      ? "macos"
      : lines[1] === "Linux"
        ? "linux"
        : undefined;
  const observedArch =
    lines[2] === "arm64" || lines[2] === "aarch64" ? "arm64" : undefined;
  if (
    output.exitCode !== 0 ||
    (lines.length !== 4 && !(input.includeOsRelease && lines.length === 5)) ||
    lines[0] !== input.username ||
    observedOS !== input.guestOS ||
    observedArch !== input.architecture ||
    lines[3] !== "hitchlet-scratch-writable"
  ) {
    throw new Error("Tart SSH guest facts or scratch check did not match");
  }
  const release = guestOsRelease(lines[4]);
  return {
    authenticated: true,
    username: input.username,
    hostKeyFingerprint: input.hostKeyFingerprint,
    clientPublicKeyFingerprint: input.clientPublicKeyFingerprint,
    guestOS: observedOS,
    architecture: observedArch,
    scratchWritable: true,
    ...(release ? { guestOsRelease: release } : {}),
  };
}
