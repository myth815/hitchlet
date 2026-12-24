import { LeaseTargets } from "@hitchlet/lease-remote";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import { DeviceDesktop, DeviceTargets } from "@hitchlet/device-remote";
import { NativeDesktopTransport } from "../src/bootstrap/remote/device-desktop.js";
import { RemoteTargets } from "../src/workflows/manage-remote/targets.js";
import type { Principal } from "../src/entrypoints/http/http-authenticator.js";

const id = "109465ec-e723-4cab-b085-f6958c26b32a";
const account = {
  username: "hitchlet-2",
  platform: "macos",
  principal: "be975922-4291-44da-a64c-f645fd8c669a",
  marker: id,
};
const actor = {
  consumerStatus: "active",
  role: "admin",
  scopes: [],
} as unknown as Principal;

it("opens a fresh Go device's desktop and reconnects without an SSH attachment", async () => {
  const device = {
    id,
    machineId: id,
    platform: "macos" as const,
    deviceService: true,
    attachment: null,
  };
  const store = { find: async () => device };
  const secrets = new Map<string, string>();
  let bound = false;
  const ssh = new HostEnrollmentSshConnection();
  const sshStream = vi.spyOn(ssh, "managedLinuxStream");
  const channels: NonNullable<
    ConstructorParameters<typeof DeviceDesktop>[0]["channels"]
  > = {
    commandState: () => "ready",
    call: async (_id, command, _signal, { request, decode }) => {
      expect(command(id)).toMatchObject({ type: "device.desktop.managed" });
      expect(request).not.toHaveProperty("account");
      if ("action" in request && request.action === "enable") {
        expect(request).toHaveProperty("password", expect.any(String));
        bound = true;
      }
      return decode(
        bound
          ? { state: "ready", port: 5900, account }
          : { state: "available" },
      );
    },
    openStream: async (_id, command, _signal, use) => {
      expect(command(id)).toMatchObject({
        type: "device.desktop.relay",
        port: 5900,
      });
      const socket = new PassThrough();
      socket.write("RFB 003.008\n");
      return use(socket);
    },
  };
  const desktop = new DeviceDesktop({
    findMachine: store.find,
    transport: new NativeDesktopTransport(ssh),
    secrets: {
      get: async (ref) => {
        const current = secrets.get(ref);
        if (current === undefined) throw new Error("Missing secret");
        return current;
      },
      getOrCreate: async (ref, create) => {
        const current = secrets.get(ref) ?? create();
        secrets.set(ref, current);
        return current;
      },
      remove: async (ref) => {
        secrets.delete(ref);
      },
    },
    channels,
  });
  const remote = new RemoteTargets(
    new DeviceTargets({
      findMachine: store.find,
      isAdmin: () => true,
      desktop,
      listDevices: async () => [
        {
          machineId: id,
          state: "registered",
          name: "Studio",
          mode: null,
          affectedTickets: [],
          pendingAllocations: 0,
        },
      ],
    }),
    new LeaseTargets({
      tickets: { list: vi.fn() },
      leases: { readLeaseAccessContext: vi.fn() },
      hasLeaseSecrets: false,
    }),
  );

  expect(await remote.desktopSetupProtocol(actor, id)).toBe("vnc");
  expect(await desktop.configuration(id, "vnc")).toEqual({
    setupProtocol: "vnc",
    protocol: null,
  });
  expect(await desktop.enable(id)).toEqual({ protocol: "vnc", state: "ready" });
  expect(await desktop.configuration(id, "vnc")).toEqual({
    setupProtocol: "vnc",
    protocol: "vnc",
  });
  const input = { id, kind: "device" as const, protocol: "vnc" as const };
  const first = await remote.resolve(actor, input);
  expect(first?.relay).toBeTypeOf("function");
  const credentials = await desktop.credentials(id, "vnc");
  expect(credentials?.username).toBe(account.username);
  const second = await remote.resolve(actor, input);
  expect(second?.binding).toBe(first?.binding);
  expect(await desktop.credentials(id, "vnc")).toEqual(credentials);
  expect(sshStream).not.toHaveBeenCalled();
});
