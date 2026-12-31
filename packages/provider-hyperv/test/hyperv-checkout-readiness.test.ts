import { expect, it, vi } from "vitest";
import { verifyHyperVCheckoutAccess } from "../src/hyperv-checkout-readiness.js";

const ssh = {
  host: "192.0.2.10",
  port: 22,
  username: "workspace",
  privateKey: "key",
  hostPublicKey: "server key",
  hostKeyFingerprint: "server fingerprint",
  clientPublicKeyFingerprint: "client fingerprint",
  deadlineMs: Date.now() + 10_000,
};
const a = {
  slotId: "10000000-0000-4000-8000-000000000001",
  diskId: "10000000-0000-4000-8000-000000000002",
  partitionId: "10000000-0000-4000-8000-000000000003",
};
const b = {
  slotId: "10000000-0000-4000-8000-000000000004",
  diskId: "10000000-0000-4000-8000-000000000005",
  partitionId: "10000000-0000-4000-8000-000000000006",
};

it("requires authenticated read-back evidence for the system and every named slot", async () => {
  const run = vi.fn(async (_input, command: string) => {
    expect(command).toContain(`/mnt/hitchlet-workspaces/$slot`);
    expect(command).toContain(a.partitionId);
    expect(command).toContain(b.partitionId);
    expect(command).toContain(`test "$(cat -- "$file")" = "$token"`);
    return {
      stdout: `${a.slotId}\n${b.slotId}\nsystem\n`,
      stderr: "",
      exitCode: 0,
    };
  });
  await verifyHyperVCheckoutAccess(ssh, "linux", [a, b], run);
  expect(run).toHaveBeenCalledWith(ssh, expect.any(String), "Hyper-V");
  run.mockResolvedValueOnce({
    stdout: `${a.slotId}\nsystem\n`,
    stderr: "",
    exitCode: 0,
  });
  await expect(
    verifyHyperVCheckoutAccess(ssh, "linux", [a, b], run),
  ).rejects.toThrow("incomplete");
});

it("checks the Windows home and refuses a slot that aliases any preceding volume", async () => {
  const run = vi.fn(async (_input, command: string) => {
    const program = Buffer.from(command.split(" ").at(-1)!, "base64").toString(
      "utf16le",
    );
    expect(program).toContain("checkout_home_off_system_disk");
    expect(program).toContain("checkout_workspace_volume_reused");
    expect(program).toContain("[IO.File]::ReadAllText($file)");
    return { stdout: `${a.slotId}\nsystem\n`, stderr: "", exitCode: 0 };
  });
  await verifyHyperVCheckoutAccess(ssh, "windows", [a], run);
});
