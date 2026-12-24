import type { Duplex } from "node:stream";
import ssh2 from "ssh2";
import type {
  DesktopEndpoint,
  DesktopTransport,
} from "@hitchlet/device-remote";
import { notFound } from "@hitchlet/contracts/application-errors";
import type { HostEnrollmentRecord } from "@hitchlet/inventory";
import {
  enrollmentTerminalProgram,
  type HostEnrollmentSshConnection,
} from "@hitchlet/provider-ssh";
import { connectTcp, readBytes } from "./network.js";
import { probeRdp } from "./rdcleanpath.js";

/** Relay callback provided by the desktop domain for the selected machine. */
type DesktopRelay = Parameters<DesktopTransport["verifyConnection"]>[2];
/** Stream bridge passed through a relayed desktop connection. */
type StreamBridge = Parameters<DesktopRelay>[1];

/** Performs native desktop probes, terminals and SSH VNC forwarding for one Controller. */
export class NativeDesktopTransport implements DesktopTransport {
  /**
   * Creates the native desktop transport.
   * @param ssh - Authenticated SSH connection for enrolled hosts.
   */
  public constructor(private readonly ssh: HostEnrollmentSshConnection) {}

  /**
   * Check the selected native endpoint before publishing its binding.
   * @param record - Current enrollment of the machine.
   * @param endpoint - Native endpoint to verify.
   * @param relay - Open the channel for an unattached machine or Linux VNC tunnel.
   */
  public async verifyConnection(
    record: HostEnrollmentRecord,
    endpoint: DesktopEndpoint,
    relay: DesktopRelay,
  ): Promise<void> {
    const signal: AbortSignal = AbortSignal.timeout(8000);
    const checkVnc: (socket: Duplex) => Promise<void> = async (
      socket: Duplex,
    ): Promise<void> => {
      const version: Buffer = await readBytes(socket, 12, signal);
      if (!/^RFB 003\.(?:007|008|889)\n$/.test(version.toString("ascii"))) {
        throw new Error("Unexpected VNC server");
      }
    };
    const platform: HostEnrollmentRecord["platform"] =
      record.attachment?.account?.platform ?? record.platform;
    if (!record.attachment?.account || platform === "linux") {
      await relay(
        signal,
        (socket: Duplex): Promise<void> =>
          platform === "windows"
            ? probeRdp(signal, async (): Promise<Duplex> => socket)
            : checkVnc(socket),
      );
      return;
    }
    const attachment: HostEnrollmentRecord["attachment"] = record.attachment;
    if (!attachment) {
      throw notFound();
    }
    if (platform === "windows") {
      await probeRdp(
        signal,
        (deadline: AbortSignal): Promise<Duplex> =>
          connectTcp(
            { host: attachment.host, port: endpoint.port, binding: record.id },
            deadline,
          ),
      );
      return;
    }
    const socket: Awaited<ReturnType<typeof connectTcp>> = await connectTcp(
      { host: attachment.host, port: endpoint.port, binding: record.id },
      signal,
    );
    try {
      await checkVnc(socket);
    } finally {
      socket.destroy();
    }
  }

  /**
   * Prepare a terminal only for a previously authorized SSH attachment.
   * @param record - Current enrollment of the machine.
   * @param privateKey - Key of the authorized SSH attachment.
   * @param signal - Cancellation for the current operation.
   * @returns Account and authorized private key.
   */
  public async terminal(
    record: HostEnrollmentRecord,
    privateKey: string,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<DesktopTransport["terminal"]>>> {
    const key: ReturnType<typeof ssh2.utils.parseKey> =
      ssh2.utils.parseKey(privateKey);
    if (key instanceof Error || key.type !== "ssh-ed25519") {
      throw notFound();
    }
    const attachment: HostEnrollmentRecord["attachment"] = record.attachment;
    const account: NonNullable<HostEnrollmentRecord["attachment"]>["account"] =
      attachment?.account;
    if (!attachment || !account) {
      throw notFound();
    }
    if (record.deviceService) {
      return { username: account.username, privateKey };
    }
    const program: string = enrollmentTerminalProgram(
      account,
      "ssh-ed25519 " + key.getPublicSSH().toString("base64"),
    );
    const ready: Awaited<
      ReturnType<HostEnrollmentSshConnection["managedLinuxCommand"]>
    > =
      account.platform === "windows"
        ? await this.ssh.managedWindowsCommand(attachment, privateKey, program)
        : await this.ssh.managedLinuxCommand(
            attachment,
            privateKey,
            program,
            signal,
          );
    if (ready.code !== 0) {
      throw notFound();
    }
    return { username: account.username, privateKey };
  }

  /**
   * Forward Linux VNC over the device's existing SSH attachment.
   * @param record - Current enrollment of the machine.
   * @param privateKey - Key of the authorized SSH attachment.
   * @param bridge - Callback owning the stream lifetime.
   * @param signal - Cancellation for the current operation.
   */
  public async tunnelVnc(
    record: HostEnrollmentRecord,
    privateKey: string,
    bridge: StreamBridge,
    signal: AbortSignal,
  ): Promise<void> {
    const attachment: HostEnrollmentRecord["attachment"] = record.attachment;
    const account: NonNullable<HostEnrollmentRecord["attachment"]>["account"] =
      attachment?.account;
    if (!attachment || !account) {
      throw notFound();
    }
    if (account.platform !== "linux") {
      throw notFound();
    }
    await this.ssh.managedLinuxStream(
      attachment,
      privateKey,
      "exec nc 127.0.0.1 5900",
      bridge,
      signal,
    );
  }
}
