import ssh2 from "ssh2";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, stat } from "node:fs/promises";
import { it, vi } from "vitest";
import { fixtureSeedLogto } from "./fixtures/logto.js";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { strict as assert } from "node:assert";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { sqliteController } from "../src/bootstrap/sqlite/serving.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import { TicketLifecycleEvents } from "@hitchlet/tickets";
import { HitchletClient } from "@hitchlet/sdk";
import {
  DeviceAuthority,
  deviceKeyBinding,
} from "../src/entrypoints/device-channel/authority.js";
import { X509Certificate } from "node:crypto";
import { X509Certificate as Certificate } from "@peculiar/x509";

const {
  HITCHLET_DEVICE_TEST_AGENT: agent,
  HITCHLET_DEVICE_TEST_INSTALLER: installer,
} = process.env;
it.runIf(Boolean(agent && installer))(
  "renews a live device and enrolls a second one over one SSH session",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "hitchlet-device-"));
    const storage = await openStorage(directory);
    const { adminToken, logto } = await fixtureSeedLogto(
      storage,
      directory,
      await initializeSimulatorLedger(storage),
    );
    const freePort = async () => {
      const s = createServer();
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
      const p = s.address().port;
      await new Promise((r) => s.close(r));
      return p;
    };
    const origin = "https://127.0.0.1:9443";
    const cfg = loadConfig({
      DATA_DIR: directory,
      HITCHLET_LOGTO_FILE: logto.configFile,
      GUI_DIR: join(directory, "gui"),
      HITCHLET_DEVICE_BIN_DIR: directory,
      HITCHLET_DEVICE_SSH_TRUST_ON_FIRST_USE: "true",
      LOG_LEVEL: "silent",
      HOST: "127.0.0.1",
    });
    const runtime = await sqliteController(
      storage,
      cfg,
      new TicketLifecycleEvents(),
      buildApp,
    );
    const controller = await runtime.http({});
    const active = await controller.listen({ host: "127.0.0.1", port: 0 });
    const gui = new HitchletClient(active, {
      auth: { kind: "bearer", token: adminToken },
    }).admin.inventory;
    let child, closed, ssh, installationProcess;
    const until = async (fn, what) => {
      for (let i = 0; i < 100; i++) {
        const value = await fn();
        if (value) return value;
        await sleep(80);
      }
      throw Error("timeout: " + what);
    };
    try {
      await gui.saveControllerAddress(active);
      const entry = await gui.hostEnrollmentSetup();
      const local = join(directory, "hitchlet-macos-arm64");
      await copyFile(agent, local);
      const download = await fetch(
        entry.deviceOrigin + "/join/device/macos/arm64",
      );
      assert.equal(download.status, 200);
      assert.deepEqual(
        Buffer.from(await download.arrayBuffer()),
        await readFile(local),
      );
      const installation = await runtime.devices.installationId();
      const renew = DeviceAuthority.prototype.renew;
      const spy = vi
        .spyOn(DeviceAuthority.prototype, "renew")
        .mockImplementationOnce(
          function (channels, id, peer, state, host, origin) {
            return renew.call(
              this,
              channels,
              id,
              peer,
              { ...state, expiresAtMs: Date.now() + 1000 },
              host,
              origin,
            );
          },
        );
      assert.equal(entry.deviceOrigin, active);
      assert.equal(entry.insecureWs, undefined);
      const dev = join(directory, "device");
      await mkdir(dev);
      // Run the same installation routine as the user command. Only the OS
      // service manager is replaced, so the agent performs its own bootstrap.
      installationProcess = spawn(
        installer,
        [
          "-test.run=TestIsolatedInstall",
          "--",
          "--controller",
          entry.deviceOrigin,
          "--name",
          "isolated",
        ],
        {
          env: { ...process.env, HITCHLET_TEST_STATE: dev },
          stdio: "ignore",
        },
      );
      const installed = once(installationProcess, "exit");
      const config = await until(async () => {
        try {
          return JSON.parse(await readFile(join(dev, "device.json")));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }, "device configuration");
      assert.equal(config.insecureWs, undefined);
      assert.equal(config.credential, undefined);
      const id = config.identity;
      const issue = async (payload) =>
        controller.inject({
          method: "POST",
          url: "/join/device/enroll",
          payload,
        });
      const record = async () =>
        storage.get(
          "SELECT id,machine_id,device_last_seen_at_ms FROM host_enrollments WHERE host_identity=?",
          [id],
        );
      child = spawn(agent, ["agent", "--state", dev], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr.resume();
      closed = once(child, "exit");
      const enrolled = await until(async () => {
        const r = await record();
        return (
          r &&
          runtime.devices.deviceChannels.commandState(r.id, []) === "ready" &&
          r
        );
      }, "passive");
      await until(() => spy.mock.results.length > 0, "automatic renewal");
      await spy.mock.results[0].value;
      assert.equal((await installed)[0], 0);
      installationProcess = undefined;
      const material = JSON.parse(
        await readFile(join(dev, "device-trust.json")),
      );
      assert.equal(material.managementOrigin, origin);
      const secretPath = join(directory, "device-identity", "master.key");
      assert.equal((await stat(secretPath)).mode & 0o777, 0o600);
      const secretStore = await LocalSecretStore.forDevices(directory);
      assert.equal(spy.mock.calls.length, 1);
      assert.ok((await gui.deviceInventory(enrolled.machine_id)).snapshot.name);
      assert.equal(
        (await controller.inject({ url: "/v1/devices/connect" })).statusCode,
        404,
      );
      const request = execFileSync(
        "openssl",
        [
          "req",
          "-new",
          "-key",
          join(dev, "device-key.pem"),
          "-subj",
          "/CN=" + id,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      assert.equal((await issue({ identity: id, request })).statusCode, 200);
      const alt = execFileSync(
        "openssl",
        [
          "req",
          "-new",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-nodes",
          "-subj",
          "/CN=" + id,
          "-keyout",
          join(dev, "alternate.key"),
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      assert.equal(
        (await issue({ identity: id, request: alt })).statusCode,
        403,
      );
      const old = new Certificate(material.ca);
      const expiry = Object.getOwnPropertyDescriptor(
        Certificate.prototype,
        "notAfter",
      ).get;
      const simulated = vi
        .spyOn(Certificate.prototype, "notAfter", "get")
        .mockImplementation(function () {
          return this.serialNumber === old.serialNumber
            ? new Date(Date.now() + 120 * 86400000)
            : expiry.call(this);
        });
      const updated = await DeviceAuthority.open(installation, secretStore);
      simulated.mockRestore();
      const changed = await updated.controller("127.0.0.1");
      assert.notEqual(changed.ca, material.ca);
      const still = JSON.parse(await readFile(join(dev, "device-trust.json")));
      const previous = new X509Certificate(still.certificate);
      await updated.renew(
        runtime.devices.deviceChannels,
        enrolled.id,
        previous,
        {
          authority: "0".repeat(64),
          expiresAtMs: previous.validToDate.getTime(),
        },
        undefined,
        origin,
      );
      const changedTrust = JSON.parse(
        await readFile(join(dev, "device-trust.json")),
      );
      assert.equal(changedTrust.ca, changed.ca);
      assert.equal(
        deviceKeyBinding(changedTrust.certificate),
        deviceKeyBinding(previous),
      );
      const report = await runtime.devices.deviceChannels.call(
        enrolled.id,
        (id) => ({ type: "device.desktop.managed", id }),
        AbortSignal.timeout(5000),
        { request: { action: "inspect" }, maxBytes: 16384, decode: (v) => v },
      );
      assert.equal(typeof report.state, "string");
      await stop();
      const deviceOrigin = "https://127.0.0.1:" + (await freePort());
      const root = join(directory, "ssh");
      await mkdir(root);
      const installId = await runtime.devices.installationId();
      const password = randomBytes(18).toString("base64url");
      const hostKey = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { format: "pem", type: "pkcs1" },
        publicKeyEncoding: { format: "pem", type: "pkcs1" },
      }).privateKey;
      let auth = 0,
        deployments = 0,
        uploaded = 0,
        removed = false;
      const { STATUS_CODE } = ssh2.utils.sftp;
      ssh = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
        client
          .on("authentication", (ctx) => {
            if (ctx.method === "password" && ctx.password === password) {
              auth++;
              ctx.accept();
            } else ctx.reject(["password"]);
          })
          .on("ready", () => {
            client.on("session", (accept) => {
              const session = accept();
              session.on("sftp", (take) => {
                const sftp = take();
                sftp.on("REALPATH", (id, path) =>
                  sftp.name(id, [
                    { filename: root, longname: root, attrs: {} },
                  ]),
                );
                sftp.on("OPEN", (id, path) =>
                  sftp.handle(id, Buffer.from("upload")),
                );
                sftp.on("WRITE", (id, handle, offset, data) => {
                  uploaded += data.length;
                  sftp.status(id, STATUS_CODE.OK);
                });
                sftp.on("CLOSE", (id) => sftp.status(id, STATUS_CODE.OK));
                sftp.on("REMOVE", (id) => {
                  removed = true;
                  sftp.status(id, STATUS_CODE.OK);
                });
              });
              session.on("exec", (take, reject, { command }) => {
                const stream = take();
                if (command === "uname -s -m" || command === "id -u") {
                  stream.write(command === "id -u" ? "0\n" : "Darwin arm64\n");
                  stream.exit(0);
                  stream.end();
                  return;
                }
                assert.ok(
                  command.includes("install") &&
                    command.includes(installId) &&
                    command.includes(deviceOrigin),
                );
                deployments++;
                const args = [
                  "--installation-id",
                  installId,
                  "--listen",
                  "127.0.0.1:" + new URL(deviceOrigin).port,
                  "--origin",
                  deviceOrigin,
                ];
                const proc = spawn(
                  installer,
                  ["-test.run=TestIsolatedInstall", "--", ...args],
                  { env: { ...process.env, HITCHLET_TEST_STATE: root } },
                );
                stream.pipe(proc.stdin);
                proc.stdout.pipe(stream, { end: false });
                proc.stderr.resume();
                proc.once("close", (code) => {
                  stream.exit(code);
                  stream.end();
                });
              });
            });
          });
      });
      ssh.listen(0, "127.0.0.1");
      await once(ssh, "listening");
      const input = {
        host: "127.0.0.1",
        port: ssh.address().port,
        servicePort: Number(new URL(deviceOrigin).port),
        username: "root",
        auth: { type: "password", password },
      };
      const result = await gui.enrollOverSsh(input);
      assert.equal(result.status, "installed", JSON.stringify(result));
      assert.equal(auth, 1);
      assert.equal(deployments, 1);
      assert.equal(uploaded, (await readFile(local)).length);
      assert.ok(removed);
      const target = JSON.parse(
        await readFile(join(directory, ".device-targets.json")),
      )[0];
      assert.equal(target.identity, result.identity);
      assert.equal(target.origin, deviceOrigin);
      assert.equal(target.certificate, undefined);
      assert.equal(target.credential, undefined);
      const activeTrust = JSON.parse(
        await readFile(join(root, "device-trust.json")),
      );
      assert.equal(target.binding, deviceKeyBinding(activeTrust.certificate));
      await new Promise((resolve) => ssh.close(resolve));
      ssh = undefined;
      child = spawn(agent, ["agent", "--state", root], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr.resume();
      closed = once(child, "exit");
      await controller.close();
      const next = await runtime.http({});
      const nextUrl = await next.listen({ host: "127.0.0.1", port: 0 });
      const resumed = new HitchletClient(nextUrl, {
        auth: { kind: "bearer", token: adminToken },
      }).admin.inventory;
      try {
        const again = await until(async () => {
          const r = await storage.get(
            "SELECT id,machine_id FROM host_enrollments WHERE host_identity=?",
            [result.identity],
          );
          return (
            r &&
            runtime.devices.deviceChannels.commandState(r.id, []) === "ready" &&
            r
          );
        }, "active");
        assert.equal((await resumed.deviceConnections())[0].status, "online");
        const read = await runtime.devices.deviceChannels.call(
          again.id,
          (id) => ({ type: "device.desktop.managed", id }),
          AbortSignal.timeout(5000),
          { request: { action: "inspect" }, maxBytes: 16384, decode: (v) => v },
        );
        assert.equal(typeof read.state, "string");
        assert.equal(
          (await resumed.deviceConnections())[0].identity,
          result.identity,
        );
      } finally {
        await next.close();
      }
    } finally {
      vi.restoreAllMocks();
      ssh?.close();
      installationProcess?.kill("SIGTERM");
      await stop();
      await controller.close().catch(() => {});
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
    async function stop() {
      if (child) {
        child.kill("SIGTERM");
        await closed;
        child = null;
      }
    }
  },
  30000,
);
