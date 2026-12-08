import { expect, it, vi } from "vitest";
import {
  probeHyperVInfrastructure,
  probeHyperVSsh,
} from "@hitchlet/provider-hyperv/ssh-readiness";
import { probeTartSsh } from "@hitchlet/provider-tart/ssh-readiness";
import { runSshReadinessCommand } from "@hitchlet/provider-ssh";

vi.mock("@hitchlet/provider-ssh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hitchlet/provider-ssh")>()),
  runSshReadinessCommand: vi.fn(),
}));

it("reads release metadata during delivery and omits it from all recurring guest checks", async () => {
  const input = {
    host: "192.0.2.10",
    port: 22,
    username: "tenant",
    privateKey: "unused",
    hostPublicKey: "unused",
    hostKeyFingerprint: "unneeded",
    clientPublicKeyFingerprint: "unneeded",
    deadlineMs: Date.now() + 1_000,
  };
  const run = vi.mocked(runSshReadinessCommand);
  const uuid = "3f6d79f2-51fd-42b1-8273-30c55b97e251";
  run.mockImplementation(async (_target, command, provider) => {
    const infrastructure = command.includes("systemd-detect-virt");
    const withRelease = command.includes("PRETTY_NAME");
    const stdout = infrastructure
      ? [
          "x86_64",
          "microsoft",
          "ubuntu",
          uuid,
          "engine-id",
          "01:23:45:67:89:ab",
        ]
      : [
          "tenant",
          "Linux",
          provider === "Tart" ? "arm64" : "x86_64",
          "hitchlet-scratch-writable",
        ];
    if (withRelease)
      stdout.push(
        infrastructure
          ? 'os-release="Ubuntu 24.04 LTS"'
          : '"Debian GNU/Linux 13 (trixie)"',
      );
    return { stdout: stdout.join("\n") + "\n", exitCode: 0 };
  });

  const hyperv = { ...input, guestOs: "linux", architecture: "amd64" } as const;
  const tart = { ...input, guestOS: "linux", architecture: "arm64" } as const;
  expect(
    (await probeHyperVSsh({ ...hyperv, includeOsRelease: true }))
      .guestOsRelease,
  ).toBe("Debian GNU/Linux 13 (trixie)");
  expect(
    (await probeTartSsh({ ...tart, includeOsRelease: true })).guestOsRelease,
  ).toBe("Debian GNU/Linux 13 (trixie)");
  const platform = await probeHyperVInfrastructure({
    ...input,
    includeOsRelease: true,
  });
  expect(platform).toMatchObject({
    guestOsRelease: "Ubuntu 24.04 LTS",
    ethernetMacs: ["0123456789ab"],
  });

  expect((await probeHyperVSsh(hyperv)).guestOsRelease).toBeUndefined();
  expect((await probeTartSsh(tart)).guestOsRelease).toBeUndefined();
  expect(
    (await probeHyperVInfrastructure(input)).guestOsRelease,
  ).toBeUndefined();
  expect(
    run.mock.calls
      .slice(-3)
      .every(([, command]) => !command.includes("PRETTY_NAME")),
  ).toBe(true);
});
