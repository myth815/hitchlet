import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { runInNewContext } from "node:vm";

async function guest(
  service = "ActiveState=inactive\nEnvironment=",
  macRoute?: string,
) {
  const code = await readFile(
    new URL("../src/drivers/tart-guest-project.cjs", import.meta.url),
    "utf8",
  );
  const root = macRoute ? "/var/db/hitchlet" : "/var/lib/hitchlet";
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
        guestOS: macRoute ? "macos" : "linux",
        guestArch: "arm64",
        nodeMajor: 24,
        defaultSshDisabled: true,
        sshPort: 22,
      }),
    ],
  ]);
  const calls: string[][] = [];
  let started = false;
  function run(input: unknown) {
    let output = "";
    const process = {
      platform: macRoute ? "darwin" : "linux",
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
        lstatSync: (path: string) => {
          const dir =
            path === root ||
            [...files.keys()].some((entry) => entry.startsWith(path + "/"));
          if (!dir && !files.has(path)) return undefined;
          return {
            uid: 0,
            mode: 0o600,
            isDirectory: () => dir,
            isFile: () => files.has(path),
          };
        },
        readdirSync: (path: string) =>
          [...files.keys()]
            .filter((key) => key.startsWith(path + "/"))
            .map((key) => key.slice(path.length + 1)),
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
      "node:net": { isIPv4 },
      "node:os": {
        networkInterfaces: () =>
          started ? { [macRoute ? "utun100" : "wt0"]: [{ address }] } : {},
      },
      "node:child_process": {
        spawnSync: (path: string, args: string[]) => {
          calls.push([path, ...args]);
          if (macRoute) {
            if (path === "/bin/launchctl")
              return started
                ? { status: 0, stdout: "state = running\n" }
                : { status: 113 };
            if (args[0] === "service" && args[1] === "install")
              files.set("/Library/LaunchDaemons/netbird.plist", "owned");
            if (args[0] === "service" && args[1] === "start") started = true;
            if (path === "/usr/sbin/scutil")
              return {
                status: 0,
                stdout:
                  "resolver #1\n  nameserver[0] : 192.0.2.1\nresolver #3\n  domain : netbird.selfhosted\n  nameserver[0] : 100.88.255.254\n",
              };
            if (path === "/sbin/route")
              return { status: 0, stdout: " interface: " + macRoute + "\n" };
          }
          if (args[0] === "show") return { status: 0, stdout: service };
          if (args[0] === "start") started = true;
          if (args[0] === "up" && files.get(args.at(-1)!) !== "one-use")
            return { status: 1 };
          const stdout =
            args[0] === "status"
              ? JSON.stringify({
                  daemonStatus: "Connected",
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
    let time = 0;
    runInNewContext(
      code,
      {
        require: (id: string) => modules[id],
        process,
        URL,
        ...(macRoute && { Date: { now: () => (time += 13000) } }),
      },
      { timeout: 2000 },
    );
    return { output, code: process.exitCode };
  }
  return {
    run,
    target,
    address,
    fqdn,
    calls,
    files,
    setActive(active: boolean) {
      service = active ? "ActiveState=active" : "ActiveState=inactive";
      started = active;
    },
  };
}

it.each([
  "/var/run/netbird.sock",
  "/etc/netbird/config.json",
  "/etc/wiretrustee/config.json",
  "/var/lib/netbird/default.json",
  "/var/lib/netbird/active_profile.json",
  "/var/lib/netbird/profiles.v1/another.json",
])(
  "leaves a template with an existing %s untouched before guest registration",
  async (path) => {
    const { run, target, calls, files } = await guest();
    files.set(path, "prior");
    const original = new Map(files);
    expect(run({ ...target, setupKey: "one-use" })).toEqual({
      code: 1,
      output: "",
    });
    expect(files).toEqual(original);
    expect(calls.some(([, op]) => op === "start" || op === "up")).toBe(false);
  },
);

it.each([
  "ActiveState=active",
  "ActiveState=inactive\nEnvironment=NB_STATE_DIR=/other",
  "ActiveState=inactive\nExecStart={ argv[]=/usr/bin/netbird service run --config=/other ; }",
])(
  "rejects an unmanaged NetBird service before registration (%s)",
  async (status) => {
    const { run, target, calls, files } = await guest(status);
    const original = new Map(files);
    expect(run({ ...target, setupKey: "one-use" })).toEqual({
      code: 1,
      output: "",
    });
    expect(files).toEqual(original);
    expect(calls.some(([, op]) => op === "start" || op === "up")).toBe(false);
  },
);

const profile = {
  PrivateKey: "synthetic-private",
  AuthKey: "synthetic-auth",
  SSHKey: "synthetic-ssh",
  ManagementURL: { Scheme: "https", Host: "project.invalid:443" },
  DisableClientRoutes: true,
  DisableServerRoutes: true,
};

it.each([
  ["missing", undefined],
  [
    "changed origin",
    { ...profile, ManagementURL: { Scheme: "https", Host: "other.invalid" } },
  ],
  ["lost identity", { ...profile, PrivateKey: "" }],
  ["client routes", { ...profile, DisableClientRoutes: false }],
  ["server routes", { ...profile, DisableServerRoutes: false }],
  ["changed selection", profile],
] as const)(
  "does not restart a guest with %s in its local profile",
  async (name, current) => {
    const { run, target, calls, files, setActive } = await guest();
    expect(run({ ...target, setupKey: "one-use" }).code).toBe(0);
    if (current)
      files.set("/var/lib/netbird/default.json", JSON.stringify(current));
    if (name === "changed selection")
      files.set(
        "/var/lib/netbird/active_profile.json",
        JSON.stringify({ name: "another" }),
      );
    setActive(false);
    const original = new Map(files);
    calls.length = 0;
    expect(run(target)).toEqual({ code: 1, output: "" });
    expect(files).toEqual(original);
    expect(calls.some(([, op]) => op === "start" || op === "up")).toBe(false);
  },
);

it("keeps the original NAT and accepts the ephemeral DNS label without retaining a credential", async () => {
  const { run, target, address, fqdn, calls, files, setActive } = await guest();
  const first = run({ ...target, setupKey: "one-use" });
  expect(first.code).toBe(0);
  expect(JSON.parse(first.output)).toEqual({
    address,
    publicKey: "guest-public",
    fqdn,
  });
  setActive(true);
  expect(run(target)).toEqual(first);
  expect(calls.filter(([, op]) => op === "start")).toHaveLength(1);
  setActive(false);
  files.set("/var/lib/netbird/default.json", JSON.stringify(profile));
  files.set(
    "/var/lib/netbird/active_profile.json",
    JSON.stringify({ name: "default" }),
  );
  const resumed = run(target);
  expect(resumed).toEqual(first);
  expect(calls.filter(([, op]) => op === "start")).toHaveLength(2);
  expect(JSON.stringify([calls, first, resumed])).not.toContain("synthetic-");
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

it("verifies the macOS split resolver on the enrolled tunnel, with the original identity on restart", async () => {
  const { run, target, calls, files, setActive } = await guest(
    undefined,
    "utun100",
  );
  const first = run({ ...target, setupKey: "one-use" });
  expect(first.code).toBe(0);
  expect(calls).toContainEqual(["/sbin/route", "-n", "get", "100.88.255.254"]);
  files.set("/var/lib/netbird/default.json", JSON.stringify(profile));
  setActive(false);
  expect(run(target)).toEqual(first);
  expect(calls.filter(([, cmd]) => cmd === "up")).toHaveLength(1);
  expect(
    calls.filter(
      ([, cmd, action]) => cmd === "service" && action === "install",
    ),
  ).toHaveLength(1);
  expect(
    calls.filter(([, cmd, action]) => cmd === "service" && action === "start"),
  ).toHaveLength(2);
  expect(JSON.stringify([calls, Array.from(files)])).not.toContain("one-use");
});

it("does not accept the macOS split resolver via a different interface", async () => {
  const { run, target } = await guest(undefined, "en0");
  expect(run({ ...target, setupKey: "one-use" })).toEqual({
    code: 1,
    output: "",
  });
});
