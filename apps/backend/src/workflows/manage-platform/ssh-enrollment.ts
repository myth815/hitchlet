import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path";
import type {
  DeviceSshEnrollment,
  DeviceSshEnrollmentResult,
} from "@hitchlet/contracts/admin";
import type { DeviceConnections } from "@hitchlet/device-session";
import type { HostEnrollmentRecord } from "@hitchlet/inventory";
import { deployDevice } from "@hitchlet/provider-ssh";

/** Only the device declaration crosses from the temporary SSH session to the
 * durable dialer. Online status comes from its authenticated hello. */
export async function enrollOverSsh(
  input: DeviceSshEnrollment,
  options: {
    directory: string | undefined;
    installationId: () => Promise<string>;
    connections: DeviceConnections;
    find: (identity: string) => Promise<HostEnrollmentRecord | undefined>;
  },
): Promise<DeviceSshEnrollmentResult> {
  const directory = options.directory;
  if (!directory) return { status: "failed", stage: "upload" };
  const result = await deployDevice(
    input,
    await options.installationId(),
    (os, arch) =>
      join(
        directory,
        `hitchlet-${os}-${arch}${os === "windows" ? ".exe" : ""}`,
      ),
  );
  if (result.status !== "installed") return result;
  const { identity, origin, certificate, credential } = result.declaration;
  try {
    const host = input.host.includes(":") ? "[" + input.host + "]" : input.host;
    const endpoint = new URL("https://" + host + ":" + input.servicePort);
    const cert = new X509Certificate(certificate);
    const name = isIP(input.host)
      ? cert.checkIP(input.host)
      : cert.checkHost(input.host);
    if (
      !name ||
      cert.ca ||
      !cert.verify(cert.publicKey) ||
      endpoint.origin !== origin
    )
      throw new Error("Invalid listener identity");
    const record = await options.find(identity);
    if (record?.retirement) throw new Error("Device is retiring");
    await options.connections.apply(identity, {
      direction: "controller",
      origin,
      credential,
      certificate,
    });
    return { status: "installed", identity, origin };
  } catch {
    return { status: "failed", stage: "pair" };
  }
}
