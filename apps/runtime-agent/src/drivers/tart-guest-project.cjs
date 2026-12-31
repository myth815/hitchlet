// Runs inside a prepared Linux guest via the same private GuestAgent channel
// as the SSH bootstrap. Only public endpoint evidence goes back to the agent.
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const root = "/var/lib/hitchlet";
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
function command(binary, ...args) {
  const result = spawnSync("/usr/bin/" + binary, args, {
    timeout: 12000,
    encoding: "utf8",
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root", LANG: "C" },
  });
  check(result.status === 0);
  return result.stdout;
}
function project({ owner, origin, hostname, setupKey }) {
  check(
    process.platform === "linux" &&
      process.arch === "arm64" &&
      process.getuid() === 0 &&
      process.versions.node.startsWith("24."),
  );
  owned(root, true);
  const marker = read(root + "/guest-bootstrap-prepared.json");
  check(
    marker.version === 1 &&
      marker.guestOS === "linux" &&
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
  if (setupKey !== undefined) {
    check(/^[A-Za-z0-9_-]{1,512}$/.test(setupKey));
    fs.writeFileSync(binding, JSON.stringify({ owner, origin, hostname }), {
      mode: 0o600,
      flag: "wx",
    });
  }
  const saved = read(binding);
  check(
    saved.owner === owner &&
      saved.origin === origin &&
      saved.hostname === hostname,
  );
  command("systemctl", "start", "netbird.service");
  if (setupKey !== undefined) {
    const temporary = fs.mkdtempSync("/run/hitchlet-");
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
        status.management.connected &&
          status.signal.connected &&
          new URL(status.management.url).origin === origin &&
          // Ephemeral clients can receive an address-suffixed DNS label.
          // The Controller verifies the complete FQDN against the peer with
          // the original name, group, allocation and single-use credential.
          typeof fqdn === "string" &&
          fqdn.length > 0 &&
          publicKey &&
          os.networkInterfaces().wt0?.some((info) => info.address === address),
      );
      const domain = fqdn.split(".").slice(1).join(".");
      check(
        domain &&
          command("resolvectl", "dns", "wt0").split(/\s+/).includes(address) &&
          command("resolvectl", "domain", "wt0")
            .split(/\s+/)
            .some((value) => value.replace(/^~/, "") === domain),
      );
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
