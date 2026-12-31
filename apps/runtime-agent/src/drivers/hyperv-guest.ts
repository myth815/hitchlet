import { createHash } from "node:crypto";
import type { HyperVGuestBootstrapRequest } from "@hitchlet/contracts/internal";
/** Windows guest channel for read-before-apply on an already running VM.
 * Linux uses allocation-bound NoCloud media before its first boot. */
export type HyperVGuestBootstrapPort = Readonly<{
  inspect(
    request: HyperVGuestBootstrapRequest,
    deadlineMs: number,
    standbyHostKeyFingerprint?: string,
  ): Promise<unknown>;
  apply(
    request: HyperVGuestBootstrapRequest,
    deadlineMs: number,
    expectedHostKeyFingerprint?: string,
    standbyHostKeyFingerprint?: string,
  ): Promise<unknown>;
  /** Rotates a retained guest's access over PowerShell Direct while its NIC is isolated. */
  rekey?(
    request: HyperVGuestBootstrapRequest,
    deadlineMs: number,
  ): Promise<unknown>;
}>;
export function hyperVPublicKeyFingerprint(key: string): string {
  const encoded = key.trim().split(/ +/)[1] ?? "";
  const blob = Buffer.from(encoded, "base64");
  if (
    blob.length !== 51 ||
    blob.readUInt32BE(0) !== 11 ||
    blob.subarray(4, 15).toString("ascii") !== "ssh-ed25519" ||
    blob.readUInt32BE(15) !== 32 ||
    blob.toString("base64") !== encoded
  )
    throw Error("Hyper-V bootstrap public key is invalid");
  return (
    "SHA256:" +
    createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")
  );
}
