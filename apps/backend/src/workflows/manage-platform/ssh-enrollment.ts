import type {
  DeviceSshEnrollment,
  DeviceSshEnrollmentResult,
} from "@hitchlet/contracts/admin";
import type { DeviceConnections } from "@hitchlet/device-session";
import type { HostEnrollmentRecord } from "@hitchlet/inventory";
type DeploymentResult =
  | Exclude<DeviceSshEnrollmentResult, { status: "installed" }>
  | {
      status: "installed";
      identity: string;
      binding: string;
      fingerprint: string;
    };

/** Only the verified device binding crosses from the temporary SSH session to the
 * durable dialer. Online status comes from its authenticated hello. */
export async function enrollOverSsh(
  input: DeviceSshEnrollment,
  options: {
    deploy: (input: DeviceSshEnrollment) => Promise<DeploymentResult>;
    connections: DeviceConnections;
    find: (identity: string) => Promise<HostEnrollmentRecord | undefined>;
  },
): Promise<DeviceSshEnrollmentResult> {
  const hostName = input.host.toLowerCase();
  const knownHost = options.connections.sshFingerprint(hostName, input.port);
  if (knownHost && input.fingerprint && input.fingerprint !== knownHost)
    return { status: "failed", stage: "host_changed" };
  const result = await options.deploy(
    knownHost ? { ...input, fingerprint: knownHost } : input,
  );
  if (result.status !== "installed") return result;
  try {
    const host = input.host.includes(":") ? "[" + input.host + "]" : input.host;
    const endpoint = new URL("https://" + host + ":" + input.servicePort);
    const { identity } = result;
    const origin = endpoint.origin;
    const record = await options.find(identity);
    if (record?.retirement) throw new Error("Device is retiring");
    await options.connections.apply(identity, {
      direction: "controller",
      origin,
      binding: result.binding,
      ssh: {
        host: hostName,
        port: input.port,
        fingerprint: result.fingerprint,
      },
    });
    return { status: "installed", identity, origin };
  } catch {
    return { status: "failed", stage: "pair" };
  }
}
