import ssh2 from "ssh2";
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  randomBytes,
} from "node:crypto";
import { it, vi } from "vitest";
import { fixtureSeedLogto } from "./fixtures/logto.js";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  stat,
  mkdtemp,
  writeFile,
  readFile,
  rm,
  mkdir,
} from "node:fs/promises";
import { createServer } from "node:net";
import { Readable } from "node:stream";
import { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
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
    const controls = vi.spyOn(DeviceChannels.prototype, "connect");
    const start = (state) => {
      child = spawn(agent, ["agent", "--state", state], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr.resume();
      closed = once(child, "exit");
    };
    const until = async (fn, what, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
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
      assert.equal(entry.cleanup?.sh, active + "/join/CleanMachine.sh");
      const dev = join(directory, "device");
      await mkdir(dev);
      // Run the same installation routine as the user command. Only the OS
      // service manager is replaced, so the agent performs its own bootstrap.
      const install = () =>
        spawn(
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
      installationProcess = install();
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
      start(dev);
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
      const trustFile = join(dev, "device-trust.json");
      const still = JSON.parse(await readFile(trustFile));
      // A rejected update must leave both the saved identity and new streams usable.
      const channels = runtime.devices.deviceChannels;
      const control = controls.mock.calls.at(-1)[2];
      await assert.rejects(
        channels.call(
          enrolled.id,
          (id) => ({ type: "device.trust", id }),
          AbortSignal.timeout(5000),
          {
            request: { ...still, installationId: randomUUID() },
            maxBytes: 1024,
            decode: (value) => value,
          },
        ),
      );
      assert.deepEqual(JSON.parse(await readFile(trustFile)), still);
      assert.equal(control.readyState, 1);
      assert.equal(
        channels.commandState(enrolled.id, ["device.desktop.managed"]),
        "ready",
      );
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

      // Interrupt the actual WSS connection, leaving the service and its
      // installation intact. Reconnect must not re-enroll or replace the key.
      const first = controls.mock.calls.at(-1)[2];
      assert.equal(controls.mock.calls.length, 1);
      first.terminate();
      await until(() => controls.mock.calls.length === 2, "passive reconnect");
      assert.equal(controls.mock.calls[1][0], enrolled.id);
      assert.equal((await record()).machine_id, enrolled.machine_id);
      assert.equal(
        runtime.devices.deviceChannels.commandState(enrolled.id, []),
        "ready",
      );
      const before = await readFile(join(dev, "device-key.pem"));
      await stop();
      installationProcess = install();
      const repeated = once(installationProcess, "exit");
      start(dev);
      assert.equal((await repeated)[0], 0);
      installationProcess = undefined;
      assert.deepEqual(await readFile(join(dev, "device-key.pem")), before);
      assert.equal((await record()).id, enrolled.id);
      assert.equal((await record()).machine_id, enrolled.machine_id);
      assert.equal(controls.mock.calls.length, 3);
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
      const changedHost = await gui.enrollOverSsh({
        ...input,
        fingerprint: "SHA256:" + "A".repeat(43),
      });
      assert.deepEqual(changedHost, {
        status: "failed",
        stage: "host_changed",
      });
      assert.equal(auth, 1);
      const repeatedSsh = await gui.enrollOverSsh(input);
      assert.deepEqual(repeatedSsh, result);
      assert.equal(auth, 2);
      assert.equal(deployments, 2);
      assert.equal(
        JSON.parse(await readFile(join(directory, ".device-targets.json")))
          .length,
        1,
      );
      await new Promise((resolve) => ssh.close(resolve));
      ssh = undefined;
      start(root);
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
        const channels = runtime.devices.deviceChannels;
        const data = randomBytes(4096);
        const asset = {
          digest: createHash("sha256").update(data).digest("hex"),
          bytes: data.length,
        };
        let sent = 0;
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        const source = async () => {
          sent++;
          return Readable.from(
            (async function* () {
              yield data.subarray(0, 2048);
              started.resolve();
              await release.promise;
              yield data.subarray(2048);
            })(),
          );
        };
        const transfer = channels.stageAsset(
          again.id,
          asset,
          source,
          AbortSignal.timeout(10000),
        );
        const peer = new X509Certificate(activeTrust.certificate);
        try {
          await Promise.race([started.promise, transfer]);
          const control = controls.mock.calls.at(-1)[2];
          const state = {
            authority: "0".repeat(64),
            expiresAtMs: Date.now() + 1000,
          };
          const renewal = updated.renew(
            channels,
            again.id,
            peer,
            state,
            "127.0.0.1",
          );
          assert.equal(
            updated.renew(channels, again.id, peer, state, "127.0.0.1"),
            renewal,
          );
          await renewal;
          assert.equal(control.readyState, 1);
          const changed = JSON.parse(
            await readFile(join(root, "device-trust.json")),
          );
          assert.notEqual(changed.certificate, activeTrust.certificate);
          assert.equal(deviceKeyBinding(changed.certificate), target.binding);
        } finally {
          release.resolve();
          await transfer;
        }
        assert.deepEqual(
          await readFile(join(root, "device-assets", asset.digest)),
          data,
        );
        const beforeReconnect = controls.mock.calls.length;
        controls.mock.calls.at(-1)[2].terminate();
        await until(
          () => controls.mock.calls.length > beforeReconnect,
          "active reconnect",
        );
        assert.equal(controls.mock.calls.at(-1)[0], again.id);
        assert.equal((await resumed.deviceConnections())[0].status, "online");
        await channels.stageAsset(
          again.id,
          asset,
          source,
          AbortSignal.timeout(5000),
        );
        assert.equal(sent, 1);
        assert.equal(
          (await resumed.deviceConnections())[0].identity,
          result.identity,
        );
        const retirement = await resumed.retireHost(again.machine_id, "normal");
        assert.equal(retirement.state, "retired");
        await until(
          async () => (await resumed.deviceConnections()).length === 0,
          "retired target",
          22000,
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
  60000,
);
