// Run after building @hitchlet/backend and the native device agent. See the agent README.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { buildApp } from "../dist/bootstrap/storage.js";
import { loadConfig } from "../dist/bootstrap/config.js";
import { sqliteController } from "../dist/bootstrap/sqlite/serving.js";
import { TicketLifecycleEvents } from "@hitchlet/tickets";

const executable = resolve(process.argv[2] ?? "hitchlet");
assert.match(
  execFileSync(executable, ["install", "--help"], { encoding: "utf8" }),
  /--listen/,
);
async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function until(action, label) {
  const deadline = Date.now() + 45_000;
  do {
    const result = await action();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label + " " + agentOutput);
}
const directory = await mkdtemp(join(tmpdir(), "hitchlet-direction-"));
const storage = await openStorage(directory);
const { adminToken } = await initializeSimulatorLedger(storage);
const identity = randomUUID();
const credential = randomBytes(32).toString("base64url");
const targets = join(directory, "targets.json");
const cert = join(directory, "device.crt"),
  key = join(directory, "device.key");
let controller, child, closed, agentOutput;
let port = await freePort();
let machine;
let channels, controllerOrigin;
async function startAgent(origin, listen) {
  const listenerFile = join(directory, "listener.json");
  if (listen)
    await writeFile(
      listenerFile,
      JSON.stringify({
        identity,
        address: "127.0.0.1:" + port,
        certificate: cert,
        key,
      }),
      { mode: 0o600 },
    );
  else await rm(listenerFile, { force: true });
  return writeFile(
    join(directory, "device.json"),
    JSON.stringify({
      controller: origin,
      identity,
      credential,
      name: "direction-test",
    }),
    { mode: 0o600 },
  ).then(() => {
    agentOutput = "";
    child = spawn(executable, ["agent", "--state", directory], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      agentOutput += chunk;
    });
    closed = once(child, "exit");
  });
}
async function stopAgent() {
  if (child) {
    child.kill("SIGTERM");
    await closed;
    child = undefined;
  }
}
async function startController(target) {
  await writeFile(targets, JSON.stringify(target ? [target] : []), {
    mode: 0o600,
  });
  const runtime = await sqliteController(
    storage,
    loadConfig({
      DATA_DIR: directory,
      GUI_DIR: join(directory, "unused-gui"),
      HITCHLET_DEVICE_TARGETS_FILE: targets,
      HITCHLET_SECRET_KEY_FILE: join(directory, "master.key"),
      LOG_LEVEL: "silent",
    }),
    new TicketLifecycleEvents(),
    buildApp,
  );
  channels = runtime.devices.deviceChannels;
  controller = await runtime.http({});
  controllerOrigin = await controller.listen({ host: "127.0.0.1", port: 0 });
  return controllerOrigin;
}
const target = () => ({
  identity,
  credential,
  origin: "https://127.0.0.1:" + port,
});
const record = () =>
  storage.get(
    "SELECT id,machine_id,device_last_seen_at_ms FROM host_enrollments WHERE host_identity=?",
    [identity],
  );
async function inspect() {
  const row = await until(async () => {
    const enrollment = await record();
    return (
      enrollment &&
      channels.commandState(enrollment.id, ["device.desktop.managed"]) ===
        "ready" &&
      enrollment
    );
  }, "agent hello and command advertisement");
  machine ??= row.machine_id;
  assert.equal(row.machine_id, machine);
  const headers = { authorization: "Bearer " + adminToken };
  const inventory = await fetch(
    controllerOrigin + "/v1/machines/" + machine + "/device-inventory",
    { headers },
  );
  assert.equal(inventory.status, 200);
  const auth = await fetch(controllerOrigin + "/v1/auth/session", {
    method: "POST",
    headers,
  });
  assert.equal(auth.status, 201);
  const cookie = auth.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const response = await fetch(
    controllerOrigin + "/v1/admin/devices/" + machine + "/remote-desktop",
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.ok(status.setupProtocol, JSON.stringify(status));
  assert.notEqual(status.reason, "offline");
  const receipt = await channels.call(
    row.id,
    (id) => ({ type: "device.desktop.managed", id }),
    AbortSignal.timeout(10000),
    {
      request: { action: "inspect" },
      maxBytes: 16384,
      decode: (value) => value,
    },
  );
  assert.equal(typeof receipt.state, "string");
  assert.equal(status.reason, receipt.reason);
  assert.deepEqual(status.desktops, receipt.desktops);
  return row;
}
try {
  await writeFile(join(directory, "master.key"), randomBytes(32), {
    mode: 0o600,
  });
  const opensslConfig = join(directory, "certificate.conf");
  await writeFile(
    opensslConfig,
    "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-config",
      opensslConfig,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  tls.setDefaultCACertificates([
    ...tls.getCACertificates("default"),
    await readFile(cert, "utf8"),
  ]);
  // No reachable Controller origin on this device. Both sockets must originate at the Controller.
  await startAgent("http://127.0.0.1:1", true);
  await until(
    async () =>
      fetch("https://127.0.0.1:" + port + "/v1/devices/connect")
        .then((r) => r.status === 401)
        .catch(() => false),
    "TLS listener rejecting missing credential",
  );
  await startController({ ...target(), identity: randomUUID() });
  await until(
    () =>
      agentOutput.includes("1008 (policy violation): Invalid device message"),
    "Controller rejecting mismatched hello",
  );
  assert.equal(await record(), undefined);
  await controller.close();
  await startController(target());
  const first = await inspect();
  await until(
    async () =>
      (await record()).device_last_seen_at_ms > first.device_last_seen_at_ms,
    "sync heartbeat",
  );
  await stopAgent();
  await until(
    () => channels.commandState(first.id, []) === "offline",
    "disconnect",
  );
  await startAgent("http://127.0.0.1:1", true);
  await inspect();
  await stopAgent();
  await controller.close();
  port = await freePort();
  await startController(target());
  await startAgent("http://127.0.0.1:1", true);
  await inspect();
  await stopAgent();
  await controller.close();
  const origin = await startController();
  await startAgent(origin, false);
  await inspect();
  assert.equal(
    (
      await storage.all(
        "SELECT id FROM host_enrollments WHERE host_identity=?",
        [identity],
      )
    ).length,
    1,
  );
  console.log(
    "PASS: CLI agent, TLS listener authentication, expected identity, reverse WSS control and data, heartbeat, reconnect, address change, and node-initiated management of the same enrollment.",
  );
} finally {
  await stopAgent();
  await controller?.close();
  await storage.close();
  await rm(directory, { recursive: true, force: true });
}
