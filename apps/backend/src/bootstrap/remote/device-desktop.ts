import { randomBytes, randomUUID } from "node:crypto";
import ssh2 from "ssh2";
import { enrollmentTerminalProgram } from "@hitchlet/provider-ssh";
import {
  ConfiguredDesktopSchema,
  DesktopSetupReasonSchema,
  DesktopPackSchema,
  type DesktopPack,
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
  type HostEnrollmentRecord,
} from "@hitchlet/inventory";
import type { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import type { SQLiteHostEnrollmentStore } from "@hitchlet/sqlite/inventory";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import { HostManagedAccountSchema } from "@hitchlet/contracts/admin";
import { connectTcp, readBytes } from "./network.js";
import { probeRdp } from "./rdcleanpath.js";
import type { DeviceChannels } from "../device-channels.js";

const command = "device.desktop";
const managedCommand = "device.desktop.managed";
const relayCommand = "device.desktop.relay";
type Protocol = "rdp" | "vnc";
type Reason = z.infer<typeof DesktopSetupReasonSchema>;
type Configuration = z.infer<typeof ConfiguredDesktopSchema>;
type Result = z.infer<typeof RemoteDesktopStatusSchema>;
const port = z.number().int().min(1).max(65535);
const configuredDesktop = z.object({
  port,
  desktop: DesktopPackSchema.optional(),
  account: HostManagedAccountSchema.optional(),
  binding: z.uuid(),
});
const desktopFacts = {
  desktop: DesktopPackSchema.optional(),
  desktops: z.array(DesktopPackSchema).optional(),
};
const receipt = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    port,
    account: HostManagedAccountSchema.optional(),
    ...desktopFacts,
  }),
  z.object({
    ...desktopFacts,
    state: z.enum(["available", "manual", "unsupported", "unavailable"]),
    reason: DesktopSetupReasonSchema.optional(),
  }),
]);

export function protocolFor(platform: string): Protocol {
  return platform === "windows" ? "rdp" : "vnc";
}

export class DeviceDesktop {
  private readonly enabling = new Map<string, Promise<unknown>>();
  constructor(
    private readonly store: Pick<SQLiteHostEnrollmentStore, "find">,
    private readonly ssh: HostEnrollmentSshConnection,
    private readonly secrets: Pick<
      LocalSecretStore,
      "get" | "getOrCreate" | "remove"
    >,
    private readonly channels?: Pick<DeviceChannels, "call" | "commandState"> &
      Partial<Pick<DeviceChannels, "openStream">>,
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

  async configuredEndpoint(id: string): Promise<
    | {
        protocol: Protocol;
        port: number;
        desktop?: DesktopPack;
        binding?: string;
        account?: z.infer<typeof HostManagedAccountSchema>;
      }
    | undefined
  > {
    const found = await this.registeredDevice(id);
    if (!found) return;
    const { record, platform } = found;
    const ref = hostDesktopSecretRefs(record.id).configured;
    const stored = await this.secrets.get(ref).catch(() => "");
    const protocol = protocolFor(platform);
    const managed = !record.attachment?.account;
    const parsed = port.safeParse(Number(stored));
    // Existing verified desktop registrations used a marker at the standard port.
    if (!managed && stored === "configured")
      return { protocol, port: protocol === "rdp" ? 3389 : 5900 };
    if (!managed && parsed.success) return { protocol, port: parsed.data };
    if (stored.startsWith("{")) {
      try {
        const endpoint = configuredDesktop.safeParse(JSON.parse(stored));
        if (
          endpoint.success &&
          (!managed || endpoint.data.account?.platform === platform)
        ) {
          const { port, binding, desktop, account } = endpoint.data;
          return {
            protocol,
            port,
            binding,
            ...(desktop ? { desktop } : {}),
            ...(account ? { account } : {}),
          };
        }
      } catch {
        return;
      }
    }
  }

  async configuredProtocol(id: string): Promise<Protocol | null> {
    return (await this.configuredEndpoint(id))?.protocol ?? null;
  }

  async configuration(id: string, protocol: Protocol): Promise<Configuration> {
    const found = await this.registeredDevice(id);
    if (!found) throw notFound();
    const { record } = found;
    const configured = await this.configuredEndpoint(id);
    const reason = this.setupAvailability(record);
    if (reason)
      return {
        protocol: configured?.protocol ?? null,
        setupProtocol: protocol,
        reason,
      };
    try {
      const current = await this.call(record, { action: "inspect" }, 7000);
      if (current.state === "ready")
        return {
          protocol:
            configured?.port === current.port &&
            configured.desktop === current.desktop &&
            configured.account?.principal === current.account?.principal &&
            configured.account?.marker === current.account?.marker
              ? protocol
              : null,
          setupProtocol: protocol,
          ...(current.desktop ? { desktop: current.desktop } : {}),
          ...(current.desktops ? { desktops: current.desktops } : {}),
        };
      return {
        protocol: null,
        setupProtocol: current.state === "unsupported" ? null : protocol,
        ...(current.reason ? { reason: current.reason } : {}),
        ...(current.desktops ? { desktops: current.desktops } : {}),
      };
    } catch {
      return { protocol: null, setupProtocol: protocol, reason: "offline" };
    }
  }

  async credentials(id: string, protocol: Protocol) {
    const found = await this.registeredDevice(id);
    if (!found) return;
    const { record, platform } = found;
    const configured = await this.configuredEndpoint(id);
    if (configured?.protocol !== protocol) return;
    const account = configured.account ?? record.attachment?.account;
    if (!account) return;
    const password = await this.secrets
      .get(hostDesktopSecretRefs(record.id).password)
      .catch(() => "");
    if (!password) return;
    return {
      username: platform === "linux" ? "" : account.username,
      password,
    };
  }

  enable(id: string, desktop?: DesktopPack): Promise<Result> {
    return this.serialize(id, () => this.configure(id, desktop));
  }

  disable(id: string, desktop: DesktopPack): Promise<Configuration> {
    return this.serialize(id, async () => {
      const found = await this.registeredDevice(id);
      if (!found || found.platform !== "linux") throw notFound();
      const { record } = found;
      if (this.setupAvailability(record))
        throw conflict("access_material_unavailable");
      const configured = await this.configuredEndpoint(id);
      if (configured?.desktop && configured.desktop !== desktop)
        return this.configuration(id, "vnc");
      const result = await this.call(
        record,
        { action: "disable", desktop },
        20000,
      ).catch(() => {
        throw conflict("access_material_unavailable");
      });
      if (result.state === "ready" && result.desktop !== desktop)
        return this.configuration(id, "vnc");
      if (result.state !== "available")
        throw conflict("access_material_unavailable");
      const refs = hostDesktopSecretRefs(record.id);
      await this.secrets.remove(refs.configured);
      await this.secrets.remove(refs.password);
      return {
        protocol: null,
        setupProtocol: "vnc",
        ...(result.desktops ? { desktops: result.desktops } : {}),
      };
    });
  }

  async openDesktop(id: string, desktop: DesktopPack) {
    return this.serialize(id, async () => {
      const result = await this.configure(id, desktop);
      if (result.state !== "ready" || result.desktop !== desktop) return;
      const endpoint = await this.configuredEndpoint(id);
      if (endpoint?.desktop === desktop) return endpoint.binding;
    });
  }

  private async serialize<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.enabling.get(id);
    const pending = (
      previous?.catch(() => undefined) ?? Promise.resolve()
    ).then(action);
    this.enabling.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.enabling.get(id) === pending) this.enabling.delete(id);
    }
  }

  private async configure(id: string, desktop?: DesktopPack): Promise<Result> {
    const found = await this.registeredDevice(id);
    if (!found) throw notFound();
    const { record, platform } = found;
    const protocol = protocolFor(platform);
    const managed = !record.attachment?.account;
    const unavailable = { protocol, state: "unavailable" } as const;
    if (desktop && platform !== "linux") return unavailable;
    const reason = this.setupAvailability(record);
    if (reason) return { ...unavailable, reason };
    const refs = hostDesktopSecretRefs(record.id);
    try {
      const before = await this.call(record, { action: "inspect" }, 7000);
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
      if (desktop && before.desktops && !before.desktops.includes(desktop))
        return { ...unavailable, reason: "desktop_tool_unavailable" };
      const configured = await this.configuredEndpoint(id);
      if (
        desktop &&
        before.state === "ready" &&
        before.desktop === desktop &&
        configured?.port === before.port &&
        configured.desktop === desktop
      )
        return { protocol, state: "ready", desktop };
      const password = await this.secrets.getOrCreate(
        refs.password,
        () =>
          randomBytes(platform === "linux" ? 6 : 24).toString("base64url") +
          (platform === "linux" ? "" : "aA1!"),
      );
      const previous =
        desktop && before.state === "ready" && before.desktop !== desktop
          ? before.desktop
          : undefined;
      if (previous) await this.secrets.remove(refs.configured);
      const apply = async (selected?: DesktopPack): Promise<Result> => {
        if ((await this.registeredDevice(id))?.record.id !== record.id)
          throw notFound();
        const result = await this.call(
          record,
          {
            action: "enable",
            password,
            ...(selected ? { desktop: selected } : {}),
          },
          235000,
        );
        if (result.state === "available") return unavailable;
        if (result.state !== "ready")
          return {
            protocol,
            state: result.state,
            ...(result.reason ? { reason: result.reason } : {}),
          };
        if (
          (selected && result.desktop !== selected) ||
          (managed && result.account?.platform !== platform)
        )
          return unavailable;
        try {
          await this.verifyConnection(id, record, platform, result.port);
        } catch {
          if (result.desktop && before.state !== "ready") {
            const cleanup = await this.call(
              record,
              { action: "disable", desktop: result.desktop },
              20000,
            ).catch(() => undefined);
            if (cleanup?.state === "available") {
              await this.secrets.remove(refs.configured);
              await this.secrets.remove(refs.password);
            }
          }
          return { ...unavailable, reason: "desktop_unreachable" };
        }
        try {
          if ((await this.registeredDevice(id))?.record.id !== record.id)
            throw notFound();
          const stored = await this.configuredEndpoint(id);
          if (
            stored?.port !== result.port ||
            stored.desktop !== result.desktop ||
            stored.account?.principal !== result.account?.principal ||
            stored.account?.marker !== result.account?.marker
          ) {
            if (stored) await this.secrets.remove(refs.configured);
            await this.secrets.getOrCreate(refs.configured, () =>
              result.desktop || result.account
                ? JSON.stringify({
                    port: result.port,
                    desktop: result.desktop,
                    account: result.account,
                    binding: randomUUID(),
                  })
                : String(result.port),
            );
          }
          if ((await this.registeredDevice(id))?.record.id !== record.id)
            throw notFound();
        } catch {
          await this.secrets.remove(refs.configured);
          await this.secrets.remove(refs.password);
          return unavailable;
        }
        return {
          protocol,
          state: "ready",
          ...(result.desktop ? { desktop: result.desktop } : {}),
        };
      };
      const result = await apply(desktop).catch(() => unavailable);
      if (previous && result.state !== "ready")
        await apply(previous).catch(() => undefined);
      return result;
    } catch {
      return unavailable;
    }
  }

  private setupAvailability(record: HostEnrollmentRecord): Reason | undefined {
    if (!record.deviceService) return "device_service_required";
    const state = this.channels?.commandState(
      record.id,
      record.attachment?.account ? [command] : [managedCommand, relayCommand],
    );
    if (state === "offline") return "offline";
    if (state !== "ready") return "device_service_update";
  }

  private call(
    record: HostEnrollmentRecord,
    request: object,
    timeoutMs: number,
  ) {
    const account = record.attachment?.account;
    return this.channels!.call(
      record.id,
      (requestId) => ({
        type: account ? command : managedCommand,
        id: requestId,
      }),
      AbortSignal.timeout(timeoutMs),
      {
        request: { ...request, ...(account ? { account } : {}) },
        maxBytes: 1024,
        decode: (value) => receipt.parse(value),
      },
    );
  }

  private async verifyConnection(
    id: string,
    record: HostEnrollmentRecord,
    platform: string,
    port: number,
  ) {
    const signal = AbortSignal.timeout(8000);
    const checkVnc = async (socket: Duplex) => {
      const version = await readBytes(socket, 12, signal);
      if (!/^RFB 003\.(?:007|008|889)\n$/.test(version.toString("ascii")))
        throw new Error("Unexpected VNC server");
    };
    if (!record.attachment?.account) {
      await this.relay(record.id, port, signal, (socket) =>
        platform === "windows"
          ? probeRdp(signal, async () => socket)
          : checkVnc(socket),
      );
      return;
    }
    const host = record.attachment.host;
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

  relay(
    enrollmentId: string,
    port: number,
    signal: AbortSignal,
    use: (socket: Duplex) => Promise<void>,
  ) {
    if (!this.channels?.openStream) throw notFound();
    return this.channels.openStream(
      enrollmentId,
      (id) => ({ type: relayCommand, id, port }),
      signal,
      use,
      false,
      AbortSignal.timeout(10000),
    );
  }

  private async registeredDevice(machineId: string) {
    const record = await this.store.find(machineId, "machine");
    const platform = record?.attachment?.account?.platform ?? record?.platform;
    if (record?.machineId === machineId && !record.retirement && platform)
      return { record, platform };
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
