import { randomBytes } from "node:crypto";
import ssh2 from "ssh2";
import {
  enrollmentTerminalProgram,
  managedVncUnit,
  renderManagedDesktopSetup,
} from "@hitchlet/provider-ssh";
import {
  hostDesktopSecretRefs,
  type LocalSecretStore,
} from "../local-secret-store.js";
import type { Duplex } from "node:stream";
import type { HostEnrollment } from "@hitchlet/inventory";
import type { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import type { SQLiteHostEnrollmentStore } from "@hitchlet/sqlite/inventory";
import { notFound } from "@hitchlet/contracts/application-errors";
import { HostManagedAccountSchema } from "@hitchlet/contracts/admin";
import { connectTcp } from "./network.js";

export class DeviceDesktop {
  constructor(
    private readonly store: Pick<SQLiteHostEnrollmentStore, "find">,
    private readonly enrollment: Pick<HostEnrollment, "managementKey">,
    private readonly ssh: HostEnrollmentSshConnection,
    private readonly secrets: Pick<
      LocalSecretStore,
      "get" | "getOrCreate" | "remove"
    >,
  ) {}

  async terminal(id: string, signal: AbortSignal) {
    const { record, account } = await this.device(id);
    const privateKey = await this.enrollment.managementKey(record.id);
    const key = ssh2.utils.parseKey(privateKey);
    if (key instanceof Error || key.type !== "ssh-ed25519") throw notFound();
    const program = enrollmentTerminalProgram(
      account,
      "ssh-ed25519 " + key.getPublicSSH().toString("base64"),
    );
    const ready =
      account.platform === "windows"
        ? await this.ssh.managedWindowsCommand(
            record.attachment,
            privateKey,
            program,
          )
        : await this.ssh.managedLinuxCommand(
            record.attachment,
            privateKey,
            program,
            signal,
          );
    if (ready.code !== 0) throw notFound();
    return { username: account.username, privateKey };
  }

  async configuredProtocol(id: string): Promise<"rdp" | "vnc" | null> {
    const { record, account } = await this.device(id);
    const configured = await this.secrets
      .get(hostDesktopSecretRefs(record.id).configured)
      .catch(() => "");
    return configured ? (account.platform === "windows" ? "rdp" : "vnc") : null;
  }

  async credentials(id: string, protocol: "rdp" | "vnc") {
    const { record, account } = await this.device(id);
    if ((account.platform === "windows" ? "rdp" : "vnc") !== protocol)
      throw notFound();
    const refs = hostDesktopSecretRefs(record.id);
    const [configured, password] = await Promise.all([
      this.secrets.get(refs.configured).catch(() => ""),
      this.secrets.get(refs.password).catch(() => ""),
    ]);
    if (!configured || !password) return;
    return {
      username: account.platform === "linux" ? "" : account.username,
      password,
    };
  }

  async enable(id: string) {
    const { record, account } = await this.device(id);
    const os = account.platform;
    const protocol = os === "windows" ? "rdp" : "vnc";
    if (os === "macos" && !(await listening(record.attachment.host, 5900))) {
      return { protocol, state: "manual" } as const;
    }
    const refs = hostDesktopSecretRefs(record.id);
    try {
      const key = await this.enrollment.managementKey(record.id);
      const password = await this.secrets.getOrCreate(
        refs.password,
        () =>
          randomBytes(os === "linux" ? 6 : 24).toString("base64url") +
          (os === "linux" ? "" : "aA1!"),
      );
      const app = renderManagedDesktopSetup(account, password);
      const result =
        os === "windows"
          ? await this.ssh.managedWindowsCommand(record.attachment, key, app)
          : await this.ssh.managedLinuxCommand(record.attachment, key, app);
      const ready =
        result.code === 0 &&
        (os !== "windows" ||
          (await listening(record.attachment.host, 3389, 5000)));
      if (ready) {
        await this.device(id);
        await this.secrets.getOrCreate(refs.configured, () => "configured");
        try {
          await this.device(id);
        } catch {
          await this.secrets.remove(refs.configured);
          await this.secrets.remove(refs.password);
          return { protocol, state: "unavailable" } as const;
        }
      }
      return {
        protocol,
        state: ready
          ? "ready"
          : result.code === 42
            ? "unsupported"
            : "unavailable",
      } as const;
    } catch {
      return { protocol, state: "unavailable" } as const;
    }
  }

  private async device(machineId: string) {
    const record = await this.store.find(machineId, "machine");
    const account = HostManagedAccountSchema.safeParse(
      record?.attachment?.account,
    );
    if (
      !record?.attachment ||
      record.machineId !== machineId ||
      record.retirement ||
      !account.success
    )
      throw notFound();
    return {
      record: { id: record.id, attachment: record.attachment },
      account: account.data,
    };
  }

  async tunnelVnc(
    id: string,
    bridge: (channel: Duplex) => Promise<void>,
    signal: AbortSignal,
  ) {
    const { record, account } = await this.device(id);
    if (account.platform !== "linux") return false;
    const key = await this.enrollment.managementKey(record.id);
    const unit = managedVncUnit(account.marker);
    const ready = await this.ssh.managedLinuxCommand(
      record.attachment,
      key,
      "systemctl is-active --quiet " + unit,
      AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    );
    if (ready.code !== 0) throw notFound();
    await this.ssh.managedLinuxStream(
      record.attachment,
      key,
      "nc 127.0.0.1 5900",
      bridge,
      signal,
    );
    return true;
  }
}

async function listening(
  host: string,
  port: number,
  timeout = 1200,
): Promise<boolean> {
  try {
    const socket = await connectTcp(
      { host, port, binding: "desktop" },
      AbortSignal.timeout(timeout),
    );
    socket.end();
    socket.destroy();
    return true;
  } catch {
    return false;
  }
}
