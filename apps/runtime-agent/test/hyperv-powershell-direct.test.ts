import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { HyperVGuestBootstrapRequest } from "@hitchlet/contracts/internal";
import {
  createPowerShellDirectInteractiveAccess,
  createPowerShellDirectBootstrap,
} from "../src/drivers/hyperv-powershell-direct.js";
import { hyperVPublicKeyFingerprint } from "../src/drivers/hyperv-guest.js";
const id = "00000000-0000-4000-8000-000000000001";
function publicKey() {
  const k = generateKeyPairSync("ed25519")
    .publicKey.export({ type: "spki", format: "der" })
    .subarray(-32);
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    k,
  ]);
  return "ssh-ed25519 " + blob.toString("base64");
}
function fixture() {
  const client = publicKey(),
    host = publicKey();
  const request: HyperVGuestBootstrapRequest = {
    identity: {
      installationId: id,
      runtimeIdentityId: id,
      connectionRevisionId: id,
      allocationId: id,
      generation: 1,
      operationId: id,
      controlVersion: 1,
      purpose: "tenant",
    },
    vmId: id,
    nonce: "fixed-bootstrap-nonce-123",
    account: "workspace",
    guestOs: "windows",
    architecture: "amd64",
    clientPublicKey: client,
    clientPublicKeyFingerprint: hyperVPublicKeyFingerprint(client),
  };
  const { clientPublicKey: _, ...rest } = request;
  return {
    request,
    receipt: {
      ...rest,
      status: "applied" as const,
      hostPublicKey: host,
      hostKeyFingerprint: hyperVPublicKeyFingerprint(host),
      observedAt: new Date(1000).toISOString(),
    },
  };
}
describe("fixed Windows PowerShell Direct channel (controlled runner, no Windows execution)", () => {
  it("resolves the protected credential against the request owner, never a previous guest", async () => {
    const { request } = fixture();
    const run = vi.fn(async () => ({ status: "not_applied" }));
    const channel = createPowerShellDirectBootstrap({
      credentialFile: (owner) => "/work/" + owner.allocationId + "/guest.xml",
      run,
      now: () => 1000,
    });
    const other = "00000000-0000-4000-8000-000000000002";
    await channel.inspect(request, 5000);
    await channel.inspect(
      { ...request, identity: { ...request.identity, allocationId: other } },
      5000,
    );
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      credentialFile: "/work/" + id + "/guest.xml",
      firstBoot: true,
    });
    expect(run.mock.calls[1]?.[0]).toMatchObject({
      credentialFile: "/work/" + other + "/guest.xml",
      firstBoot: true,
    });
  });
  it("reads before applying and sends only a protected credential reference plus public material", async () => {
    const { request } = fixture(),
      run = vi.fn(async () => ({ status: "not_applied" }));
    const channel = createPowerShellDirectBootstrap({
      credentialFile: "/private/guest.xml",
      run,
      now: () => 1000,
    });
    expect(await channel.inspect(request, 100000)).toEqual({
      status: "not_applied",
    });
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0]).toEqual({
      mode: "inspect",
      request,
      credentialFile: "/private/guest.xml",
      budgetMs: 30_000,
    });
    expect(JSON.stringify(run.mock.calls)).not.toContain("privateKey");
  });
  it("accepts only an exact VM/owner/nonce/account/key receipt", async () => {
    const { request, receipt } = fixture();
    const run = vi.fn(async () => receipt);
    const channel = createPowerShellDirectBootstrap({
      credentialFile: "/guest.xml",
      run,
      now: () => 1000,
    });
    expect(await channel.apply(request, 5000)).toEqual(receipt);
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      mode: "apply",
      budgetMs: 4000,
    });
    for (const changed of [
      { ...receipt, vmId: "00000000-0000-4000-8000-000000000002" },
      { ...receipt, nonce: "a-different-nonce-123" },
      { ...receipt, identity: { ...receipt.identity, generation: 2 } },
      { ...receipt, account: "admin" },
    ]) {
      await expect(
        createPowerShellDirectBootstrap({
          credentialFile: "/guest.xml",
          run: async () => changed,
          now: () => 1000,
        }).apply(request, 5000),
      ).rejects.toThrow("identity mismatch");
    }
  });
  it("keeps an unknown result unknown without retrying apply", async () => {
    const { request } = fixture(),
      run = vi.fn(async () => ({
        status: "unknown",
        reason: "guest_initialization_incomplete_or_changed",
      }));
    const channel = createPowerShellDirectBootstrap({
      credentialFile: "/guest.xml",
      run,
      now: () => 1000,
    });
    expect(await channel.inspect(request, 5000)).toMatchObject({
      status: "unknown",
    });
    expect(run).toHaveBeenCalledOnce();
  });
  it("pins the saved host key on tool-volume recovery", async () => {
    const { request, receipt } = fixture();
    const run = vi.fn(async () => receipt);
    const channel = createPowerShellDirectBootstrap({
      credentialFile: "/guest.xml",
      run,
      now: () => 1000,
    });
    expect(
      await channel.apply(request, 5000, receipt.hostKeyFingerprint),
    ).toEqual(receipt);
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      expectedHostKeyFingerprint: receipt.hostKeyFingerprint,
    });
    await expect(
      channel.apply(request, 5000, hyperVPublicKeyFingerprint(publicKey())),
    ).rejects.toThrow("host key mismatch");
  });
  it("pins a prepared slot's host key only for its claimed managed workspace", async () => {
    const { request, receipt } = fixture();
    const run = vi.fn(async () => receipt);
    const channel = createPowerShellDirectBootstrap({
      credentialFile: () => "/guest.xml",
      run,
      now: () => 1000,
    });
    const pin = receipt.hostKeyFingerprint;
    expect(await channel.inspect(request, 5000, pin)).toEqual(receipt);
    expect(await channel.apply(request, 5000, undefined, pin)).toEqual(receipt);
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      mode: "inspect",
      standbyHostKeyFingerprint: pin,
      firstBoot: true,
    });
    await expect(
      channel.apply(
        request,
        5000,
        undefined,
        hyperVPublicKeyFingerprint(publicKey()),
      ),
    ).rejects.toThrow("host key mismatch");
    await expect(
      channel.apply({ ...request, account: "admin" }, 5000, undefined, pin),
    ).rejects.toThrow("standby bootstrap identity mismatch");
    expect(run).toHaveBeenCalledTimes(3);
  });
  it("rejects mismatched host key proof and late results", async () => {
    const { request, receipt } = fixture();
    await expect(
      createPowerShellDirectBootstrap({
        credentialFile: "/guest.xml",
        run: async () => ({ ...receipt, hostPublicKey: publicKey() }),
        now: () => 1000,
      }).apply(request, 5000),
    ).rejects.toThrow("host key mismatch");
    let now = 1000;
    await expect(
      createPowerShellDirectBootstrap({
        credentialFile: "/guest.xml",
        run: async () => {
          now = 5000;
          return receipt;
        },
        now: () => now,
      }).apply(request, 5000),
    ).rejects.toThrow("deadline expired");
  });
  it("does not spawn on expired budgets, wrong public key or unimplemented Linux channel", async () => {
    const { request } = fixture(),
      run = vi.fn(async () => ({ status: "not_applied" }));
    const channel = createPowerShellDirectBootstrap({
      credentialFile: "/guest.xml",
      run,
      now: () => 1000,
    });
    await expect(channel.apply(request, 999)).rejects.toThrow(
      "deadline expired",
    );
    await expect(
      channel.inspect({ ...request, guestOs: "linux" }, 5000),
    ).rejects.toThrow("Windows amd64 only");
    await expect(
      channel.apply({ ...request, clientPublicKey: publicKey() }, 5000),
    ).rejects.toThrow("client key mismatch");
    expect(run).not.toHaveBeenCalled();
    expect(() =>
      createPowerShellDirectBootstrap({ credentialFile: "relative" }),
    ).toThrow("Absolute");
  });
});
import { windowsPowerShell } from "../src/windows-powershell.js";

it("prepares an empty SSH endpoint and binds one tenant through the Windows guest script", (context) => {
  const program = windowsPowerShell();
  if (
    spawnSync(program, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"])
      .error
  )
    return context.skip();
  const { request, receipt } = fixture();
  const result = spawnSync(
    program,
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      fileURLToPath(
        new URL("./fixtures/hyperv-guest-standby.ps1", import.meta.url),
      ),
      "-Asset",
      fileURLToPath(
        new URL("../src/drivers/hyperv-windows-guest.ps1", import.meta.url),
      ),
    ],
    {
      input: JSON.stringify({ request, hostPublicKey: receipt.hostPublicKey }),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(result.status, String(result.stderr)).toBe(0);
  expect(result.stdout.trim()).toBe("guest standby verified");
});

it("interactive channel uses only the existing credential reference and strips material on inspection", async () => {
  const source = fixture().request;
  const request = {
    identity: source.identity,
    nonce: id,
    passwordHash: "a".repeat(64),
    account: "workspace" as const,
    vmId: id,
    guestOs: "windows" as const,
    architecture: "amd64" as const,
  };
  const run = vi.fn(async () => ({ ...request, status: "applied" }));
  const port = createPowerShellDirectInteractiveAccess({
    credentialFile: "/existing/guest.xml",
    run,
    now: () => 1000,
  });
  await port.apply(request, "Aa1!" + "fixture".repeat(6), 5000);
  await port.inspect(request, 5000);
  expect(run.mock.calls[0]?.[0]).toMatchObject({
    mode: "interactive.apply",
    credentialFile: "/existing/guest.xml",
    budgetMs: 4000,
  });
  expect(run.mock.calls[1]?.[0]).not.toHaveProperty("password");
  expect(run.mock.calls[1]?.[0]).toMatchObject({
    mode: "interactive.inspect",
    request,
  });
  await expect(
    createPowerShellDirectInteractiveAccess({
      credentialFile: "/existing/guest.xml",
      run: async () => ({
        ...request,
        nonce: "00000000-0000-4000-8000-000000000002",
        status: "applied",
      }),
      now: () => 1000,
    }).inspect(request, 5000),
  ).rejects.toThrow("receipt mismatch");
  await expect(
    port.apply(request, "Aa1!" + "fixture".repeat(6), 999),
  ).rejects.toThrow("expired");
  expect(run).toHaveBeenCalledTimes(2);
});
