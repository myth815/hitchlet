import { randomBytes } from "node:crypto";
import ssh2 from "ssh2";
import { enrollmentTerminalProgram } from "@hitchlet/provider-ssh";
import {
  ConfiguredDesktopSchema,
  DesktopSetupReasonSchema,
  RemoteDesktopStatusSchema,
} from "@hitchlet/contracts";
import { z } from "zod";
import {
  hostDesktopSecretRefs,
  type LocalSecretStore,
} from "../local-secret-store.js";
import type { Duplex } from "node:stream";
import {
  enrollmentManagementKey,
  hostEnrollmentSecretRef,
} from "@hitchlet/inventory";
import type { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import type { SQLiteHostEnrollmentStore } from "@hitchlet/sqlite/inventory";
import { notFound } from "@hitchlet/contracts/application-errors";
import { HostManagedAccountSchema } from "@hitchlet/contracts/admin";
import { connectTcp, readBytes } from "./network.js";
import { probeRdp } from "./rdcleanpath.js";
import type { DeviceChannels } from "../device-channels.js";

const command = "device.desktop";
type Protocol = "rdp" | "vnc";
type Reason = z.infer<typeof DesktopSetupReasonSchema>;
type Configuration = z.infer<typeof ConfiguredDesktopSchema>;
type Result = z.infer<typeof RemoteDesktopStatusSchema>;
const port = z.number().int().min(1).max(65535);
const receipt = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), port }),
  z.object({
    state: z.enum(["available", "manual", "unsupported", "unavailable"]),
    reason: DesktopSetupReasonSchema.optional(),
  }),
]);

function protocolFor(platform: string): Protocol {
  return platform === "windows" ? "rdp" : "vnc";
}

export class DeviceDesktop {
  private readonly enabling = new Map<string, Promise<Result>>();
  constructor(
    private readonly store: Pick<SQLiteHostEnrollmentStore, "find">,
    private readonly ssh: HostEnrollmentSshConnection,
    private readonly secrets: Pick<
      LocalSecretStore,
      "get" | "getOrCreate" | "remove"
    >,
    private readonly channels?: Pick<DeviceChannels, "call" | "commandState">,
  ) {}

  async terminal(id: string, signal: AbortSignal) {
    const { record, account } = await this.device(id);
    const privateKey = await this.managementKey(record);
    const key = ssh2.utils.parseKey(privateKey);
    if (key instanceof Error || key.type !== "ssh-ed25519") throw notFound();
    if (record.deviceService) return { username: account.username, privateKey };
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

  async configuredEndpoint(id: string) {
    const { record, account } = await this.device(id);
    const ref = hostDesktopSecretRefs(record.id).configured;
    const stored = await this.secrets.get(ref).catch(() => "");
    const protocol = protocolFor(account.platform);
    const parsed = port.safeParse(Number(stored));
    // Existing verified desktop registrations used a marker at the standard port.
    if (stored === "configured")
      return { protocol, port: protocol === "rdp" ? 3389 : 5900 };
    if (parsed.success) return { protocol, port: parsed.data };
  }

  async configuredProtocol(id: string): Promise<Protocol | null> {
    return (await this.configuredEndpoint(id))?.protocol ?? null;
  }

  async configuration(id: string, protocol: Protocol): Promise<Configuration> {
    const { record, account } = await this.device(id);
    const configured = await this.configuredEndpoint(id);
    const reason = this.setupAvailability(record);
    if (reason)
      return {
        protocol: configured?.protocol ?? null,
        setupProtocol: protocol,
        reason,
      };
    try {
      const current = await this.call(
        record.id,
        { action: "inspect", account },
        7000,
      );
      if (current.state === "ready")
        return {
          protocol: configured?.port === current.port ? protocol : null,
          setupProtocol: protocol,
        };
      return {
        protocol: null,
        setupProtocol: current.state === "unsupported" ? null : protocol,
        ...(current.reason ? { reason: current.reason } : {}),
      };
    } catch {
      return { protocol: null, setupProtocol: protocol, reason: "offline" };
    }
  }

  async credentials(id: string, protocol: Protocol) {
    const { record, account } = await this.device(id);
    if ((await this.configuredEndpoint(id))?.protocol !== protocol) return;
    const password = await this.secrets
      .get(hostDesktopSecretRefs(record.id).password)
      .catch(() => "");
    if (!password) return;
    return {
      username: account.platform === "linux" ? "" : account.username,
      password,
    };
  }

  enable(id: string): Promise<Result> {
    const pending = this.enabling.get(id);
    if (pending) return pending;
    const enabling = this.configure(id).finally(() => this.enabling.delete(id));
    this.enabling.set(id, enabling);
    return enabling;
  }

  private async configure(id: string): Promise<Result> {
    const { record, account } = await this.device(id);
    const protocol = protocolFor(account.platform);
    const unavailable = { protocol, state: "unavailable" } as const;
    const reason = this.setupAvailability(record);
    if (reason) return { ...unavailable, reason };
    const refs = hostDesktopSecretRefs(record.id);
    try {
      const before = await this.call(
        record.id,
        { action: "inspect", account },
        7000,
      );
      if (before.state === "manual" || before.state === "unsupported")
        return {
          protocol,
          state: before.state,
          ...(before.reason ? { reason: before.reason } : {}),
        };
      if (before.state === "unavailable")
        return {
          ...unavailable,
          ...(before.reason ? { reason: before.reason } : {}),
        };
      const password = await this.secrets.getOrCreate(
        refs.password,
        () =>
          randomBytes(account.platform === "linux" ? 6 : 24).toString(
            "base64url",
          ) + (account.platform === "linux" ? "" : "aA1!"),
      );
      const result = await this.call(
        record.id,
        { action: "enable", account, password },
        235000,
      );
      if (result.state === "available") return unavailable;
      if (result.state !== "ready")
        return {
          protocol,
          state: result.state,
          ...(result.reason ? { reason: result.reason } : {}),
        };
      try {
        await this.verifyConnection(
          id,
          account.platform,
          record.attachment.host,
          result.port,
        );
      } catch {
        return { ...unavailable, reason: "desktop_unreachable" };
      }
      try {
        const current = await this.device(id);
        if (current.record.id !== record.id) throw notFound();
        const stored = await this.configuredEndpoint(id);
        if (stored?.port !== result.port) {
          if (stored) await this.secrets.remove(refs.configured);
          await this.secrets.getOrCreate(refs.configured, () =>
            String(result.port),
          );
        }
        if ((await this.device(id)).record.id !== record.id) throw notFound();
      } catch {
        await this.secrets.remove(refs.configured);
        await this.secrets.remove(refs.password);
        return unavailable;
      }
      return { protocol, state: "ready" };
    } catch {
      return unavailable;
    }
  }

  private setupAvailability(record: {
    id: string;
    deviceService?: boolean;
  }): Reason | undefined {
    if (!record.deviceService) return "device_service_required";
    const state = this.channels?.commandState(record.id, [command]);
    if (state === "offline") return "offline";
    if (state !== "ready") return "device_service_update";
  }

  private call(id: string, request: object, timeoutMs: number) {
    return this.channels!.call(
      id,
      (requestId) => ({ type: command, id: requestId }),
      AbortSignal.timeout(timeoutMs),
      {
        request,
        maxBytes: 1024,
        decode: (value) => receipt.parse(value),
      },
    );
  }

  private async verifyConnection(
    id: string,
    platform: string,
    host: string,
    port: number,
  ) {
    const signal = AbortSignal.timeout(8000);
    const checkVnc = async (socket: Duplex) => {
      const version = await readBytes(socket, 12, signal);
      if (!/^RFB 003\.(?:007|008|889)\n$/.test(version.toString("ascii")))
        throw new Error("Unexpected VNC server");
    };
    if (platform === "linux") {
      await this.tunnelVnc(id, checkVnc, signal);
    } else if (platform === "windows") {
      await probeRdp(signal, (deadline) =>
        connectTcp({ host, port, binding: id }, deadline),
      );
    } else {
      const socket = await connectTcp({ host, port, binding: id }, signal);
      try {
        await checkVnc(socket);
      } finally {
        socket.destroy();
      }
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
      record: { ...record, attachment: record.attachment },
      account: account.data,
    };
  }

  private async managementKey(record: {
    id: string;
    managementSecretRef?: string;
  }) {
    return enrollmentManagementKey(
      await this.secrets.get(
        record.managementSecretRef ?? hostEnrollmentSecretRef(record.id),
      ),
    );
  }

  async tunnelVnc(
    id: string,
    bridge: (channel: Duplex) => Promise<void>,
    signal: AbortSignal,
  ) {
    const { record, account } = await this.device(id);
    if (account.platform !== "linux") return false;
    const key = await this.managementKey(record);
    await this.ssh.managedLinuxStream(
      record.attachment,
      key,
      "exec nc 127.0.0.1 5900",
      bridge,
      signal,
    );
    return true;
  }
}
