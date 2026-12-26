import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { expect, it, vi } from "vitest";
import type { HyperVGuestCommand } from "../src/drivers/hyperv-powershell-direct.js";
import { HyperVStandbyGuest } from "../src/drivers/hyperv-standby-guest.js";
import type { HyperVNativeCommand } from "../src/drivers/hyperv.js";

const vmId = randomUUID();
const request = {
  identity: {
    purpose: "tenant" as const,
    installationId: "installation",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "revision",
    allocationId: "allocation",
    generation: 1,
    operationId: "provision",
    controlVersion: 1,
  },
  vmId,
  guestOs: "windows" as const,
  architecture: "amd64" as const,
  account: "workspace",
  nonce: "test-nonce",
  clientPublicKey: "public",
  clientPublicKeyFingerprint: "fingerprint",
};
const native: HyperVNativeCommand = {
  action: "standby",
  directory: "E:\\isolated\\work",
  owner: "hitchlet/v1/owner",
  specHash: "spec",
  vmId,
  toolCache: "E:\\isolated\\tools",
  windowsFirstBoot: true,
};
const pin = "SHA256:" + "a".repeat(43);
const guest: HyperVGuestCommand = {
  request,
  mode: "apply",
  credentialFile: win32.join(native.directory, ".hitchlet-guest.xml"),
  firstBoot: true,
  budgetMs: 3_000,
  standbyHostKeyFingerprint: pin,
};

function fixture() {
  const read = vi.fn(
    async (frame: { phase: string }): Promise<unknown> =>
      frame.phase === "prepare"
        ? {
            prepared: { status: "prepared", hostKeyFingerprint: pin },
            session: "during_prepare",
          }
        : { status: "applied" },
  );
  const worker = { read, close: vi.fn(), available: vi.fn(() => true) };
  const oneShot = vi.fn(async (_command: HyperVGuestCommand) => ({
    status: "ordinary",
  }));
  const shutdown = new AbortController();
  const host = new HyperVStandbyGuest(shutdown.signal, () => worker, oneShot);
  return { host, worker, oneShot, shutdown };
}

it("requires the exact claimed VM, lease identity, managed credential and pin and consumes the session once", async () => {
  const f = fixture();
  await f.host.prepare(native, 0);
  expect(await f.host.run(guest)).toMatchObject({ status: "ordinary" });
  f.host.claim(vmId, request.identity);
  for (const other of [
    { ...guest, request: { ...request, vmId: randomUUID() } },
    {
      ...guest,
      request: {
        ...request,
        identity: { ...request.identity, controlVersion: 2 },
      },
    },
    { ...guest, standbyHostKeyFingerprint: "SHA256:" + "b".repeat(43) },
    { ...guest, credentialFile: "E:\\isolated\\another\\.hitchlet-guest.xml" },
  ])
    expect(await f.host.run(other)).toMatchObject({ status: "ordinary" });
  expect(f.worker.read).toHaveBeenCalledTimes(1);
  expect(await f.host.run(guest)).toMatchObject({ status: "applied" });
  expect(await f.host.run(guest)).toMatchObject({ status: "ordinary" });
  expect(f.worker.read).toHaveBeenCalledTimes(2);
  expect(f.worker.close).toHaveBeenCalledOnce();
});

it.each(["already exited", "not dispatched"] as const)(
  "uses one-shot when the worker is %s",
  async (loss) => {
    const f = fixture();
    await f.host.prepare(native, 0);
    f.host.claim(vmId, request.identity);
    if (loss === "already exited") f.worker.available.mockReturnValue(false);
    else f.worker.read.mockResolvedValueOnce({ standbySessionLost: true });
    expect(await f.host.run(guest)).toMatchObject({ status: "ordinary" });
    expect(f.oneShot).toHaveBeenCalledOnce();
    expect(f.oneShot.mock.calls[0]?.[0].budgetMs).toBeLessThanOrEqual(
      guest.budgetMs,
    );
    expect(f.worker.close).toHaveBeenCalledOnce();
  },
);

it("does not replay a possibly executed bind and falls back to inspecting before a retry", async () => {
  const f = fixture();
  await f.host.prepare(native, 0);
  f.host.claim(vmId, request.identity);
  f.worker.read.mockRejectedValueOnce(
    Error("connection closed after dispatch"),
  );
  await expect(f.host.run(guest)).rejects.toThrow(
    "Guest bootstrap channel failed",
  );
  expect(f.oneShot).not.toHaveBeenCalled();
  await f.host.run({ ...guest, mode: "inspect" });
  expect(f.oneShot).toHaveBeenCalledOnce();
  expect(f.oneShot.mock.calls[0]?.[0].mode).toBe("inspect");
  expect(f.worker.close).toHaveBeenCalledOnce();
});

it("closes the unclaimed slot when a separate local operator withdraws its durable record", async () => {
  const f = fixture();
  const root = await mkdtemp(join(tmpdir(), "hitchlet-standby-watch-"));
  try {
    const ready = join(root, "standby.json");
    await writeFile(
      ready,
      JSON.stringify({
        vmId,
        phase: "owned",
        standby: { hostKeyFingerprint: pin },
      }),
    );
    await f.host.prepare(native, 0);
    const releaseNative = vi.fn();
    f.host.published(vmId, ready, releaseNative);
    await rename(ready, join(root, "withdrawn.json"));
    await vi.waitFor(() => expect(f.worker.close).toHaveBeenCalledOnce());
    expect(releaseNative).toHaveBeenCalledOnce();
    f.host.claim(vmId, request.identity);
    expect(await f.host.run(guest)).toMatchObject({ status: "ordinary" });
  } finally {
    f.host.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("cancels an in-flight binding on Runtime shutdown", async () => {
  const f = fixture();
  await f.host.prepare(native, 0);
  f.host.claim(vmId, request.identity);
  f.worker.read.mockImplementationOnce(
    (_frame, signal?: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(Error("closing")), {
          once: true,
        });
      }),
  );
  const updating = f.host.run(guest);
  f.shutdown.abort();
  await expect(updating).rejects.toThrow("Guest bootstrap channel failed");
  expect(f.oneShot).not.toHaveBeenCalled();
  expect(f.worker.close).toHaveBeenCalledOnce();
});

it("keeps a prepared slot usable when retaining the session was unavailable", async () => {
  const f = fixture();
  f.worker.read.mockResolvedValueOnce({
    prepared: { status: "prepared", hostKeyFingerprint: pin },
    session: "unavailable",
  });
  expect(await f.host.prepare(native, 0)).toEqual({
    status: "prepared",
    hostKeyFingerprint: pin,
  });
  f.host.claim(vmId, request.identity);
  expect(await f.host.run(guest)).toMatchObject({ status: "ordinary" });
  expect(f.worker.read).toHaveBeenCalledTimes(1);
});

it("retains the exact still-published slot across a filesystem notification", async () => {
  const f = fixture();
  const root = await mkdtemp(join(tmpdir(), "hitchlet-standby-watch-"));
  try {
    const ready = join(root, "standby.json");
    const record = {
      vmId,
      phase: "owned",
      standby: { hostKeyFingerprint: pin },
    };
    await writeFile(ready, JSON.stringify(record));
    f.worker.read.mockResolvedValueOnce({
      prepared: { status: "prepared", hostKeyFingerprint: pin },
      session: "after_guest_ready",
    });
    await f.host.prepare(native, 0);
    f.host.published(vmId, ready);
    const { utimes } = await import("node:fs/promises");
    const now = new Date(Date.now() - 3_000);
    await utimes(ready, now, now);
    // Drain real fs.watch notifications before exercising the normal claim.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.worker.close).not.toHaveBeenCalled();
    f.host.claim(vmId, request.identity);
    expect(await f.host.run(guest)).toMatchObject({ status: "applied" });
  } finally {
    f.host.close();
    await rm(root, { recursive: true, force: true });
  }
});
