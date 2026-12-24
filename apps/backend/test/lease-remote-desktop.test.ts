import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import type { LeaseRemoteRow } from "@hitchlet/sqlite/execution";
import type { DesktopPack, LeaseDesktopProtocol } from "@hitchlet/contracts";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import { LeaseRemoteServices } from "../src/bootstrap/remote/lease-remote.js";
import { DockerDesktop } from "../src/bootstrap/remote/docker-desktop.js";
import { DeviceDesktop } from "@hitchlet/device-remote";
import { NativeDesktopTransport } from "../src/bootstrap/remote/device-desktop.js";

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
  let workloadState: "running" | "stopped" = "running";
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
          observedState: workloadState,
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
  let starts = 0;
  const open = vi.fn(async () => ({
    username: "ubuntu",
    fingerprint: options?.protocol === "ssh" ? "SHA256:host" + ++starts : null,
  }));
  const dial = vi.fn(async () => {
    const stream = new PassThrough();
    const banner = options?.banner ?? "RFB 003.008\n";
    setImmediate(() => {
      stream.write(Buffer.from(banner.slice(0, 2)));
      setImmediate(() => stream.write(Buffer.from(banner.slice(2))));
    });
    return stream;
  });
  Object.assign(service, {
    target: async () => ({
      toolTarget: {},
      desktop: { close, open },
    }),
    dial,
  });
  return {
    service,
    store,
    attach,
    close,
    open,
    dial,
    mounted: () => mounted,
    stopWorkload: () => {
      workloadState = "stopped";
    },
  };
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
    Promise.withResolvers<Awaited<ReturnType<typeof store.released>>>();
  vi.mocked(store.released).mockReturnValue(snapshot.promise);
  const pending = service.reconcile();
  const replacement = await service.openManaged(
    "owner",
    "ticket",
    "vnc",
    "basic",
  );
  close.mockClear();
  snapshot.resolve([
    {
      ...old!,
      state: "closing",
      cleanup_status: "pending",
      cleanup_cursor: 1n,
      cleanup_end: 1n,
    },
  ]);
  await pending;
  expect(close).not.toHaveBeenCalled();
  expect(mounted()).toBe("basic");
  expect(
    (await service.endpoint("owner", "ticket", "vnc", "basic"))?.binding,
  ).toBe(replacement.binding);
});

it("queues two different device desktop choices without sharing their result", async () => {
  const desktop = new DeviceDesktop({
    findMachine: vi.fn(),
    transport: new NativeDesktopTransport(new HostEnrollmentSshConnection()),
    secrets: { get: vi.fn(), getOrCreate: vi.fn(), remove: vi.fn() },
  });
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

it("returns the new SSH host key on the first open after a restart", async () => {
  const { service, open, dial } = leaseDesktop({
    protocol: "ssh",
    banner: "SSH-2.0-OpenSSH\r\n",
  });
  const original = await service.openManaged("owner", "ticket", "ssh");
  const reused = await service.openManaged("owner", "ticket", "ssh");
  expect(reused.hostKeyFingerprint).toBe(original.hostKeyFingerprint);
  expect(open).toHaveBeenCalledTimes(1);

  dial.mockRejectedValueOnce(new Error("listener stopped with the container"));
  const reopened = await service.openManaged("owner", "ticket", "ssh");
  expect(open).toHaveBeenCalledTimes(2);
  expect(reopened.hostKeyFingerprint).not.toBe(original.hostKeyFingerprint);
});

it("closes a stopped SSH service only after older on-disk authorization is absent", async () => {
  const command = vi.fn();
  const hasArchiveEntry = vi.fn(async () => false);
  const desktop = new DockerDesktop(
    {
      command,
      isRunning: async () => false,
      hasArchiveEntry,
    },
    "container",
  );
  await desktop.close("ssh");
  expect(command).not.toHaveBeenCalled();
  expect(hasArchiveEntry).toHaveBeenCalledWith(
    "container",
    "/run/hitchlet-consumer-remote/authorized_keys",
  );

  hasArchiveEntry.mockResolvedValueOnce(true);
  await expect(desktop.close("ssh")).rejects.toThrow("still has SSH files");
  expect(command).not.toHaveBeenCalled();
});

it("keeps scanning beyond an unreachable batch and starts the next sweep from the beginning", async () => {
  const { service, store, close } = leaseDesktop();
  const [entry] = await store.list("lease", 1);
  const closing = { ...entry!, state: "closing" as const };
  const blocked = Array.from({ length: 24 }, (_, index) => ({
    ...closing,
    lease_id: "blocked-lease-" + index,
    allocation_id: "blocked-allocation-" + index,
    cleanup_status: "running",
    cleanup_cursor: BigInt(index + 1),
    cleanup_end: 25n,
  }));
  const completed = {
    ...closing,
    cleanup_status: "complete",
    cleanup_cursor: 25n,
    cleanup_end: 25n,
  };
  vi.spyOn(store, "list").mockImplementation(async () => [{ ...closing }]);
  const remove = vi.spyOn(store, "remove");
  close.mockRejectedValue(new Error("device offline"));
  vi.mocked(store.released)
    .mockResolvedValueOnce(blocked)
    .mockResolvedValueOnce([completed]);

  await service.reconcile();
  expect(remove).not.toHaveBeenCalled();
  await service.reconcile();
  expect(remove).toHaveBeenCalledExactlyOnceWith(closing);
  await service.reconcile();
  expect(store.released).toHaveBeenNthCalledWith(1, 0n, null);
  expect(store.released).toHaveBeenNthCalledWith(2, 24n, 25n);
  expect(store.released).toHaveBeenNthCalledWith(3, 0n, null);
});

it("keeps the SSH close control available after the leased container stops", async () => {
  const { service, close, stopWorkload } = leaseDesktop({
    protocol: "ssh",
    banner: "SSH-2.0-OpenSSH\r\n",
  });
  await service.openManaged("owner", "ticket", "ssh");
  stopWorkload();

  expect(await service.endpoint("owner", "ticket", "ssh")).toBeUndefined();
  expect(await service.status("owner", "ticket")).toContainEqual({
    protocol: "ssh",
    state: "ready",
    issue: null,
  });
  expect(await service.change("owner", "ticket", "ssh", false)).toContainEqual({
    protocol: "ssh",
    state: "closed",
    issue: null,
  });
  expect(close).toHaveBeenCalledExactlyOnceWith("ssh");
});
