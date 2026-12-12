import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import type { LeaseRemoteRow } from "@hitchlet/sqlite/execution";
import type { DesktopPack, LeaseDesktopProtocol } from "@hitchlet/contracts";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import { LeaseRemoteServices } from "../src/bootstrap/remote/lease-remote.js";
import { DeviceDesktop } from "../src/bootstrap/remote/device-desktop.js";

function leaseDesktop(options?: {
  protocol: LeaseDesktopProtocol;
  banner: string;
}) {
  const protocol = options?.protocol ?? "vnc";
  let current: LeaseRemoteRow | undefined = options
    ? undefined
    : {
        lease_id: "lease",
        generation: 1n,
        protocol: "vnc",
        allocation_id: "ubuntu",
        state: "ready",
        secret_ref: "xfce-secret",
        username: "ubuntu",
        fingerprint: null,
        issue: null,
        desktop: "xfce",
      };
  let mounted: DesktopPack | undefined = options ? undefined : "xfce";
  let revision = 0;
  const result = { changes: 1n, lastInsertRowid: 1n };
  const store: ConstructorParameters<typeof LeaseRemoteServices>[0] = {
    allocation: async () => "ubuntu",
    list: async () => (current ? [{ ...current }] : []),
    add: async (lease, generation, protocol, allocation, secret, desktop) => {
      current = {
        lease_id: lease,
        generation: BigInt(generation),
        protocol,
        allocation_id: allocation,
        secret_ref: secret,
        desktop,
        state: "opening",
        username: null,
        fingerprint: null,
        issue: null,
      };
      return true;
    },
    update: async (
      row,
      state,
      issue,
      username = row.username,
      fingerprint = row.fingerprint,
    ) => {
      if (current?.secret_ref === row.secret_ref)
        current = { ...current, state, issue, username, fingerprint };
      return result;
    },
    remove: async (row) => {
      if (current?.secret_ref === row.secret_ref) current = undefined;
      return result;
    },
    released: vi.fn(async () => []),
  };
  const now = Date.now();
  const attach = vi.fn(async (_target, desktop: DesktopPack) => {
    if (desktop === "lxqt") throw new Error("Missing image");
    expect(mounted).toBeUndefined();
    mounted = desktop;
    return "/opt/hitchlet-tools/remote-vnc";
  });
  const close = vi.fn(async (_protocol: LeaseDesktopProtocol) => {});
  const service = new LeaseRemoteServices(
    store,
    {
      readLeaseAccessContext: async () => ({
        leaseId: "lease",
        leaseVersion: 1,
        executionMode: "docker",
        accessSecretRef: null,
        facts: {
          phase: "ready",
          leaseState: "active",
          desiredState: "present",
          observedState: "running",
          generation: 1,
          claimedAtMs: now,
          expiresAtMs: now + 60_000,
          networkRevoked: false,
          storageRevoked: false,
        },
        readAcceptedRequest: () => null,
        readDeliveryAccess: () => null,
      }),
    },
    { target: vi.fn() },
    { forDeviceRevision: vi.fn() },
    {
      put: async () => "secret-" + ++revision,
      get: async () =>
        JSON.stringify(
          protocol === "ssh"
            ? { protocol, publicKey: "fixture", privateKey: "fixture" }
            : { protocol, password: "fixture" },
        ),
      remove: async () => {},
    },
    {
      available: async () => ["xfce", "lxqt", "basic"],
      attach,
      detach: async () => {
        mounted = undefined;
      },
    },
  );
  Object.assign(service, {
    target: async () => ({
      toolTarget: {},
      desktop: { close, open: async () => ({ username: "ubuntu" }) },
    }),
    dial: async () => {
      const stream = new PassThrough();
      const banner = options?.banner ?? "RFB 003.008\n";
      setImmediate(() => {
        stream.write(Buffer.from(banner.slice(0, 2)));
        setImmediate(() => stream.write(Buffer.from(banner.slice(2))));
      });
      return stream;
    },
  });
  return { service, store, attach, close, mounted: () => mounted };
}

it("reuses the ready desktop and restores it with a fresh binding after a failed switch", async () => {
  const { service, attach, close, mounted } = leaseDesktop();
  const first = await service.openManaged("owner", "ticket", "vnc", "xfce");
  expect(first.binding).toBe("xfce-secret");
  expect(attach).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();

  await expect(
    service.openManaged("owner", "ticket", "vnc", "lxqt"),
  ).rejects.toMatchObject({
    code: "access_material_unavailable",
  });
  expect(mounted()).toBe("xfce");
  expect(
    (await service.endpoint("owner", "ticket", "vnc", "xfce"))?.binding,
  ).not.toBe(first.binding);
  expect(
    await service.endpoint("owner", "ticket", "vnc", "lxqt"),
  ).toBeUndefined();
});

it("ignores a closing snapshot from an earlier desktop instance", async () => {
  const { service, store, close, mounted } = leaseDesktop();
  const [old] = await store.list("lease", 1);
  const snapshot =
    Promise.withResolvers<Array<LeaseRemoteRow & { cleanup_status: string }>>();
  vi.mocked(store.released).mockReturnValue(snapshot.promise);
  const pending = service.reconcile();
  const replacement = await service.openManaged(
    "owner",
    "ticket",
    "vnc",
    "basic",
  );
  close.mockClear();
  snapshot.resolve([{ ...old!, state: "closing", cleanup_status: "pending" }]);
  await pending;
  expect(close).not.toHaveBeenCalled();
  expect(mounted()).toBe("basic");
  expect(
    (await service.endpoint("owner", "ticket", "vnc", "basic"))?.binding,
  ).toBe(replacement.binding);
});

it("queues two different device desktop choices without sharing their result", async () => {
  const desktop = new DeviceDesktop(
    { find: vi.fn() },
    new HostEnrollmentSshConnection(),
    { get: vi.fn(), getOrCreate: vi.fn(), remove: vi.fn() },
  );
  const release = Promise.withResolvers<void>();
  const configure = vi.fn(async (_id, requested: DesktopPack) => {
    if (requested === "xfce") await release.promise;
    return { protocol: "vnc", state: "ready", desktop: requested };
  });
  Object.assign(desktop, { configure });
  const xfce = desktop.enable("machine", "xfce");
  const lxqt = desktop.enable("machine", "lxqt");
  await Promise.resolve();
  expect(configure).toHaveBeenCalledExactlyOnceWith("machine", "xfce");
  release.resolve();
  expect((await xfce).desktop).toBe("xfce");
  expect((await lxqt).desktop).toBe("lxqt");
});

it("unloads only the selected active desktop and starts it again on a later click", async () => {
  const { service, close, mounted } = leaseDesktop();
  const original = await service.openManaged("owner", "ticket", "vnc", "xfce");
  await service.change("owner", "ticket", "vnc", false, "basic");
  expect(mounted()).toBe("xfce");
  expect(close).not.toHaveBeenCalled();

  const status = await service.change("owner", "ticket", "vnc", false, "xfce");
  expect(status.find(({ protocol }) => protocol === "vnc")?.state).toBe(
    "closed",
  );
  expect(mounted()).toBeUndefined();
  expect(
    await service.endpoint("owner", "ticket", "vnc", "xfce"),
  ).toBeUndefined();
  const reopened = await service.openManaged("owner", "ticket", "vnc", "xfce");
  expect(reopened.binding).not.toBe(original.binding);
});

it("cleans up a started SSH service when the consumer tunnel cannot verify it", async () => {
  const { service, close } = leaseDesktop({
    protocol: "ssh",
    banner: "invalid",
  });
  await expect(
    service.openManaged("owner", "ticket", "ssh"),
  ).rejects.toMatchObject({ code: "access_material_unavailable" });
  expect(close).toHaveBeenCalledExactlyOnceWith("ssh");
  expect(await service.endpoint("owner", "ticket", "ssh")).toBeUndefined();
});
