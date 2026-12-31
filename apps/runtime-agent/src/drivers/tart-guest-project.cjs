// Runs inside a prepared Tart guest via the same private GuestAgent channel
// as the SSH bootstrap. Only public endpoint evidence goes back to the agent.
const fs = require("node:fs");
const os = require("node:os");
const { isIPv4 } = require("node:net");
const { spawnSync } = require("node:child_process");
const darwin = process.platform === "darwin";
const root = darwin ? "/var/db/hitchlet" : "/var/lib/hitchlet";
const binding = root + "/project-network.json";
function check(ok) {
  if (!ok) throw new Error("invalid guest state");
}
function owned(path, directory = false) {
  const info = fs.lstatSync(path);
  check(
    (directory ? info.isDirectory() : info.isFile()) &&
      info.uid === 0 &&
      !(info.mode & 0o022),
  );
}
function read(path) {
  owned(path);
  return JSON.parse(fs.readFileSync(path, "utf8"));
}
function run(binary, ...args) {
  const path =
    darwin && binary === "netbird"
      ? "/usr/local/bin/netbird"
      : binary === "launchctl"
        ? "/bin/launchctl"
        : binary === "scutil"
          ? "/usr/sbin/scutil"
          : binary === "route"
            ? "/sbin/route"
            : "/usr/bin/" + binary;
  return spawnSync(path, args, {
    timeout: 12000,
    encoding: "utf8",
    env: {
      PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: darwin ? "/var/root" : "/root",
      LANG: "C",
    },
  });
}
function command(binary, ...args) {
  const result = run(binary, ...args);
  check(result.status === 0);
  return result.stdout;
}
const clientRoot = "/var/lib/netbird";
const entry = (path) => fs.lstatSync(path, { throwIfNoEntry: false });
function serviceRunning(first) {
  if (darwin) {
    const plist = "/Library/LaunchDaemons/netbird.plist";
    const service = run("launchctl", "print", "system/netbird");
    if (first) {
      check(!entry(plist) && service.status === 113);
      return false;
    }
    owned(plist);
    if (service.status === 113) return false;
    check(service.status === 0);
    return service.stdout
      .split("\n")
      .some((line) => line.trim() === "state = running");
  }
  const state = command(
    "systemctl",
    "show",
    "netbird.service",
    "--property=ActiveState",
    "--property=Environment",
    "--property=ExecStart",
  );
  const properties = state.split("\n");
  if (!first && properties.includes("ActiveState=active")) return true;
  check(
    (properties.includes("ActiveState=inactive") ||
      (!first && properties.includes("ActiveState=failed"))) &&
      !/\bNB_(STATE_DIR|CONFIG)=|\s(?:--config|-c)(?:=|\s)/.test(state),
  );
  return false;
}
// The native daemon resumes its last profile before "up" sees a credential.
// Inspect only metadata on a fresh clone, including pre-migration locations.
function checkFreshClient() {
  check(!entry("/var/run/netbird.sock") && !os.networkInterfaces().wt0);
  check(
    !entry("/etc/netbird/config.json") &&
      !entry("/etc/wiretrustee/config.json"),
  );
  const existing = entry(clientRoot);
  if (!existing) return;
  check(existing.isDirectory());
  const files = fs.readdirSync(clientRoot, { recursive: true });
  check(
    !files.some(
      (name) =>
        name === "default.json" ||
        name === "active_profile.json" ||
        (name.includes("/") && name.endsWith(".json")),
    ),
  );
}
// A stopped daemon can mint a different identity when its state is missing.
// Check the original profile inside the guest. No profile material goes back
// to the Runtime. The live peer proof is still checked after startup.
function checkRecovery(origin) {
  owned(clientRoot, true);
  const active = clientRoot + "/active_profile.json";
  check(!entry(active) || read(active).name === "default");
  const profile = read(clientRoot + "/default.json");
  const { Scheme, Host } = profile.ManagementURL;
  check(
    new URL(Scheme + "://" + Host).origin === origin &&
      profile.DisableClientRoutes === true &&
      profile.DisableServerRoutes === true &&
      ["PrivateKey", "AuthKey", "SSHKey"].every(
        (field) =>
          typeof profile[field] === "string" && profile[field].length > 0,
      ),
  );
}
function hasResolver(domain, address) {
  const interfaces = os.networkInterfaces();
  if (darwin) {
    // macOS NetBird assigns a virtual DNS address. Confirm the split DNS
    // resolver uses the very same tunnel as this peer.
    const tunnel = Object.keys(interfaces).find(
      (name) =>
        /^utun\d+$/.test(name) &&
        interfaces[name]?.some((info) => info.address === address),
    );
    if (!tunnel) return false;
    return command("scutil", "--dns")
      .split(/^resolver #\d+/m)
      .some((row) => {
        if (row.match(/^\s*domain\s*:\s*(\S+)/m)?.[1] !== domain) return false;
        const resolver = row.match(/^\s*nameserver\[0\]\s*:\s*(\S+)/m)?.[1];
        return (
          isIPv4(resolver) &&
          command("route", "-n", "get", resolver).match(
            /^\s*interface:\s*(\S+)/m,
          )?.[1] === tunnel
        );
      });
  }
  if (!interfaces.wt0?.some((info) => info.address === address)) return false;
  return (
    command("resolvectl", "dns", "wt0").split(/\s+/).includes(address) &&
    command("resolvectl", "domain", "wt0")
      .split(/\s+/)
      .some((value) => value.replace(/^~/, "") === domain)
  );
}
function project({ owner, origin, hostname, setupKey }) {
  check(
    (darwin || process.platform === "linux") &&
      process.arch === "arm64" &&
      process.getuid() === 0 &&
      process.versions.node.startsWith("24."),
  );
  owned(root, true);
  const marker = read(root + "/guest-bootstrap-prepared.json");
  check(
    marker.version === 1 &&
      marker.guestOS === (darwin ? "macos" : "linux") &&
      marker.guestArch === "arm64" &&
      marker.nodeMajor === 24 &&
      marker.defaultSshDisabled === true &&
      marker.sshPort === 22,
  );
  check(
    /^[a-f0-9]{64}$/.test(owner) &&
      /^h-[a-f0-9]{32}$/.test(hostname) &&
      /^https?:\/\//.test(origin) &&
      new URL(origin).origin === origin,
  );
  const first = setupKey !== undefined;
  if (first) {
    check(/^[A-Za-z0-9_-]{1,512}$/.test(setupKey));
  } else {
    const saved = read(binding);
    check(
      saved.owner === owner &&
        saved.origin === origin &&
        saved.hostname === hostname,
    );
  }
  if (!serviceRunning(first)) {
    if (first) {
      checkFreshClient();
      fs.writeFileSync(binding, JSON.stringify({ owner, origin, hostname }), {
        mode: 0o600,
        flag: "wx",
      });
    } else {
      checkRecovery(origin);
    }
    if (darwin) {
      if (first)
        command("netbird", "service", "install", "--management-url", origin);
      command("netbird", "service", "start");
    } else command("systemctl", "start", "netbird.service");
  }
  if (first) {
    const temporary = fs.mkdtempSync(
      darwin ? root + "/join-" : "/run/hitchlet-",
    );
    const key = temporary + "/key";
    try {
      fs.writeFileSync(key, setupKey, { mode: 0o600, flag: "wx" });
      command(
        "netbird",
        "up",
        "--management-url",
        origin,
        "--hostname",
        hostname,
        "--disable-client-routes",
        "--disable-server-routes",
        "--setup-key-file",
        key,
      );
    } finally {
      fs.rmSync(key, { force: true });
      fs.rmdirSync(temporary);
    }
  }
  const until = Date.now() + 12000;
  do {
    try {
      const status = JSON.parse(command("netbird", "status", "--json"));
      const { publicKey, fqdn } = status;
      const address = status.netbirdIp.split("/")[0];
      check(
        status.daemonStatus === "Connected" &&
          status.management.connected === true &&
          status.signal.connected === true &&
          new URL(status.management.url).origin === origin &&
          // Ephemeral clients can receive an address-suffixed DNS label.
          // The Controller verifies the complete FQDN against the peer with
          // the original name, group, allocation and single-use credential.
          typeof fqdn === "string" &&
          fqdn.length > 0 &&
          publicKey &&
          isIPv4(address),
      );
      const domain = fqdn.split(".").slice(1).join(".");
      check(domain && hasResolver(domain, address));
      return { address, publicKey, fqdn };
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  } while (Date.now() < until);
  throw new Error("guest network unavailable");
}
try {
  process.stdout.write(
    JSON.stringify(project(JSON.parse(fs.readFileSync(0, "utf8")))) + "\n",
  );
} catch {
  process.stderr.write("guest_project_unavailable\n");
  process.exitCode = 1;
}
