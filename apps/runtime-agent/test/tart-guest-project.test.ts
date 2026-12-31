import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

it("keeps the original NAT and accepts the ephemeral DNS label without retaining a credential", async () => {
  const code = await readFile(
    new URL("../src/drivers/tart-guest-project.cjs", import.meta.url),
    "utf8",
  );
  const root = "/var/lib/hitchlet";
  const target = {
    origin: "https://project.invalid",
    owner: "a".repeat(64),
    hostname: "h-" + "b".repeat(32),
  };
  const address = "100.88.160.238";
  const fqdn = target.hostname + "-160-238.netbird.selfhosted";
  const files = new Map([
    [
      root + "/guest-bootstrap-prepared.json",
      JSON.stringify({
        version: 1,
        guestOS: "linux",
        guestArch: "arm64",
        nodeMajor: 24,
        defaultSshDisabled: true,
        sshPort: 22,
      }),
    ],
  ]);
  const calls: string[][] = [];
  function run(input: unknown) {
    let output = "";
    const process = {
      platform: "linux",
      arch: "arm64",
      getuid: () => 0,
      versions: { node: "24.21.0" },
      exitCode: 0,
      stdout: {
        write: (value: string) => {
          output += value;
        },
      },
      stderr: { write: () => {} },
    };
    const modules: Record<string, unknown> = {
      "node:fs": {
        lstatSync: (path: string) => ({
          uid: 0,
          mode: 0o600,
          isDirectory: () => path === root,
          isFile: () => files.has(path),
        }),
        readFileSync: (path: string | number) =>
          path === 0 ? JSON.stringify(input) : files.get(String(path)),
        writeFileSync: (
          path: string,
          data: string,
          flags: { mode: number; flag: string },
        ) => {
          if (flags.mode !== 0o600 || flags.flag !== "wx" || files.has(path))
            throw Error("unsafe write");
          files.set(path, data);
        },
        mkdtempSync: () => "/run/fixture",
        rmSync: (path: string) => files.delete(path),
        rmdirSync: () => {},
      },
      "node:os": { networkInterfaces: () => ({ wt0: [{ address }] }) },
      "node:child_process": {
        spawnSync: (path: string, args: string[]) => {
          calls.push([path, ...args]);
          if (args[0] === "up" && files.get(args.at(-1)!) !== "one-use")
            return { status: 1 };
          const stdout =
            args[0] === "status"
              ? JSON.stringify({
                  management: { connected: true, url: target.origin },
                  signal: { connected: true },
                  netbirdIp: address + "/16",
                  publicKey: "guest-public",
                  fqdn,
                })
              : args[0] === "dns"
                ? address
                : args[0] === "domain"
                  ? "netbird.selfhosted"
                  : "";
          return { status: 0, stdout };
        },
      },
    };
    runInNewContext(
      code,
      { require: (id: string) => modules[id], process, URL },
      { timeout: 2000 },
    );
    return { output, code: process.exitCode };
  }
  const first = run({ ...target, setupKey: "one-use" });
  expect(first.code).toBe(0);
  expect(JSON.parse(first.output)).toEqual({
    address,
    publicKey: "guest-public",
    fqdn,
  });
  expect(run(target)).toEqual(first);
  expect(run({ ...target, owner: "0".repeat(64) }).code).toBe(1);
  const enroll = calls.filter(([, op]) => op === "up");
  expect(enroll).toHaveLength(1);
  expect(enroll[0]).toEqual(
    expect.arrayContaining([
      "--disable-client-routes",
      "--disable-server-routes",
      "--setup-key-file",
    ]),
  );
  expect(JSON.stringify([calls, Array.from(files), first])).not.toContain(
    "one-use",
  );
});
