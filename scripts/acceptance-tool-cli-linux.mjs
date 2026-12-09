import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  chown,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const [stageArg, artifactsArg, cliArg] = process.argv.slice(2);
if (
  process.platform !== "linux" ||
  process.getuid() !== 0 ||
  !stageArg ||
  !artifactsArg ||
  process.env.HITCHLET_ISOLATED_DOCKER !== "1"
)
  throw new Error(
    "Run on the explicitly selected isolated Linux Docker host as root",
  );

const stage = resolve(stageArg);
const artifacts = resolve(artifactsArg);
const cli = cliArg ? resolve(cliArg) : join(stage, "bin/hitchlet");
const runtimePath = join(stage, "runtime/dist");
const workerPath = join(stage, "worker");
const communication = join(
  workerPath,
  "node_modules/@turbocli/communication/dist/index.js",
);
const {
  acceptCenterSessionOpen,
  createCenterSessionPeer,
  createWebSocketAcceptor,
} = await import(communication);
const { WebSocketServer } = createRequire(communication)("ws");
const { LocalEngine } = await import(join(runtimePath, "engine.js"));
const { RuntimeToolPacks } = await import(join(runtimePath, "tool-packs.js"));
const {
  RuntimeToolPackKind,
  runtimeToolBin,
  runtimeToolCli,
  runtimeToolSocket,
} = await import(
  join(stage, "node_modules/@hitchlet/contracts/dist/internal.js")
);

const run = promisify(execFile);
async function docker(...args) {
  return (
    await run("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
      timeout: 25000,
    })
  ).stdout.trim();
}
async function listen(server, ...args) {
  const event = once(server, "listening");
  server.listen(...args);
  await event;
}
async function until(fn, label) {
  for (let count = 0; count < 100; ++count) {
    const result = await fn();
    if (result) return result;
    await sleep(150);
  }
  throw new Error("Timed out waiting for " + label);
}
const root = await mkdtemp("/var/lib/hitchlet-tools-test-");
const images = join(root, "images");
const home = join(root, "home");
const workspace = join(root, "work");
await Promise.all([images, home, workspace].map((path) => mkdir(path)));
const selected = [
  ["node", "node", "24.22.3", { node: "node" }],
  ["pnpm", "pnpm", "11.25.0", { pnpm: "pnpm" }],
  ["python", "python", "3.14.11", { python: "python3" }],
  ["vscode", "code-server", "4.104.2", { "code-server": "code-server" }],
];
const packages = {};
const disks = new Map();
for (const [id, packageName, version, exports] of selected) {
  const directory = join(artifacts, packageName, version, "arm64");
  const receipt = JSON.parse(
    await readFile(join(directory, "build-receipt.json"), "utf8"),
  );
  const disk = receipt.files.find((file) => file.path === "toolpack.ext4");
  const target = join(images, disk.digest.slice(7) + ".ext4");
  packages[id] = {
    version,
    digest: disk.digest,
    commands: exports,
    probe: ["--version"],
  };
  disks.set(id, { source: join(directory, disk.path), target });
  if (id !== "vscode") await stageDisk(id);
}
async function stageDisk(id) {
  const { source, target } = disks.get(id);
  await copyFile(source, target);
  await chown(target, 0, 0);
  await chmod(target, 0o444);
}
const nativeEngineId = await docker("info", "--format", "{{.ID}}");
const scope = {
  installationId: randomUUID(),
  runtimeIdentityId: randomUUID(),
  allocationId: randomUUID(),
  nativeEngineId,
  generation: 1,
};
const engine = new LocalEngine({
  dockerHost: "unix:///var/run/docker.sock",
  nativeEngineId,
  ipv6SysctlRoot: "/proc/sys/net/ipv6/conf",
});
const stagedCli = join(root, "hitchlet");
await copyFile(cli, stagedCli);
await chown(stagedCli, 0, 0);
await chmod(stagedCli, 0o555);
const cliDigest =
  "sha256:" +
  createHash("sha256")
    .update(await readFile(stagedCli))
    .digest("hex");
const runtime = new RuntimeToolPacks(scope, engine, {
  directory: root,
  packs: Object.fromEntries(
    Object.entries(packages).map(([id, pack]) => [id, [pack.digest]]),
  ),
  session: { cli: { path: stagedCli, digest: cliDigest }, packages },
});
const action = (kind) => ({ ...scope, kind, requestId: randomUUID() });
const labels = {
  "io.hitchlet.installation": scope.installationId,
  "io.hitchlet.runtime": scope.runtimeIdentityId,
  "io.hitchlet.allocation": scope.allocationId,
  "io.hitchlet.generation": "1",
  "io.hitchlet.purpose": "tenant",
};
let id, peer;
let workerReport;
const slice = { sliceId: "tool-cli-acceptance" };
const lineId = randomUUID(),
  workspaceId = randomUUID(),
  subjectId = "isolated-workspace";
const lease = {
  ticketId: randomUUID(),
  leaseId: randomUUID(),
  version: 1,
  generation: 1,
  expiresAt: new Date(Date.now() + 180000).toISOString(),
};
await run("openssl", [
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-days",
  "1",
  "-subj",
  "/CN=localhost",
  "-addext",
  "subjectAltName=IP:127.0.0.1",
  "-keyout",
  join(root, "center-key.pem"),
  "-out",
  join(home, "center-ca.pem"),
]);
const center = createServer({
  key: await readFile(join(root, "center-key.pem")),
  cert: await readFile(join(home, "center-ca.pem")),
});
const acceptor = createWebSocketAcceptor(center, {
  async authenticate() {
    return "isolated-worker";
  },
  async onConnection(_principal, transport) {
    const connection = await acceptCenterSessionOpen(
      transport,
      async (incoming) => {
        assert.deepEqual(incoming, slice);
        return { version: "1.0", sessionId: "acceptance", subjectId, slice };
      },
    );
    peer = createCenterSessionPeer(
      connection,
      {
        async request(_context, frame) {
          if (frame.method !== "cloudLine.report")
            return { status: "error", code: "unexpected_fixture_method" };
          workerReport = frame.payload;
          return { status: "ok", value: true };
        },
      },
      { timeoutMs: 20000, frameLimits: { local: 131072, remote: 131072 } },
    );
  },
});
const ide = new WebSocketServer({ host: "127.0.0.1", port: 0 });
let bridgeConnected = false;
ide.on("connection", (socket) =>
  socket.on("message", (message) => {
    if (JSON.parse(message.toString()).type === "hello") bridgeConnected = true;
  }),
);
const call = async (method, payload) => {
  const response = await peer.request({
    version: "1.0",
    kind: "request",
    messageId: randomUUID(),
    method,
    payload,
  });
  assert.equal(response.result?.status, "ok", JSON.stringify(response.result));
};
try {
  if (!ide.address()) await once(ide, "listening");
  await listen(center, 0, "127.0.0.1");

  const required = ["node@24.22.3", "pnpm@11.25.0"];
  const prep = await runtime.execute({
    ...action(RuntimeToolPackKind.Prepare),
    session: { required },
  });
  assert.equal(prep.kind, RuntimeToolPackKind.Prepare);
  await mkdir(join(home, ".ssh"));
  await writeFile(
    join(home, ".ssh/center-remote"),
    "file:///isolated/unused.git\n",
  );
  await writeFile(
    join(home, "credential.json"),
    JSON.stringify({ credentialId: "isolated", secret: randomUUID() }),
  );
  const git = async (...args) =>
    (await run("git", ["-C", workspace, ...args])).stdout.trim();
  await git("init", "-b", "main");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const baseSha = await git("rev-parse", "HEAD");
  await git("remote", "add", "origin", "file:///isolated/unused.git");
  await writeFile(
    join(home, "worker.json"),
    JSON.stringify({
      url: `wss://127.0.0.1:${center.address().port}`,
      caFile: "/persist/home/center-ca.pem",
      credentialFile: "/persist/home/credential.json",
      options: {
        binding: {
          lineId,
          workspaceId,
          projectId: "fixture",
          baseSha,
          branch: "main",
          slice,
        },
        ownerSubjectId: subjectId,
        workspace: "/work",
        home: "/persist/home",
        directory: "/persist/home/state",
        task: { executable: "node", argv: ["--version"] },
      },
      ide: {
        url: `ws://127.0.0.1:${ide.address().port}`,
        token: randomUUID(),
        onDemand: true,
      },
    }),
  );
  await run("chown", ["-R", "1000:1000", workspace, home]);

  const image = "hitchlet-cli-acceptance-base";
  await docker(
    "run",
    "--rm",
    "--network",
    "none",
    image,
    "sh",
    "-ec",
    "! command -v node && ! command -v pnpm",
  );
  id = await docker(
    "create",
    "--network",
    "host",
    "--user",
    "1000:1000",
    "--init",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--env",
    "HOME=/persist/home",
    "--env",
    `PATH=${runtimeToolBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    "--env",
    `HITCHLET_NODE_EXECUTABLE=${runtimeToolBin}/node@24.22.3`,
    "--env",
    `HITCHLET_TOOL_BIN=${runtimeToolBin}`,
    "--env",
    `HITCHLET_TOOL_SOCKET=${runtimeToolSocket}`,
    "--env",
    "HITCHLET_STARTUP_RECEIPT=1",
    "--env",
    "TURBOCLI_WORKER_READY_FILE=/persist/home/worker-ready",
    ...Object.entries(labels).flatMap(([key, value]) => [
      "--label",
      key + "=" + value,
    ]),
    "--mount",
    `type=bind,src=${prep.rootSource},dst=/opt/hitchlet-tools,readonly,bind-propagation=rslave`,
    "--mount",
    `type=bind,src=${workerPath},dst=/opt/worker,readonly`,
    "--mount",
    `type=bind,src=${join(stage, "ide-worker.mjs")},dst=/opt/turbocli/ide-worker.mjs,readonly`,
    "--mount",
    `type=bind,src=${home},dst=/persist/home`,
    "--mount",
    `type=bind,src=${workspace},dst=/work`,
    "--entrypoint",
    runtimeToolCli,
    image,
    "init",
    ...required.flatMap((tool) => ["--tool", tool]),
    "--",
    "node",
    "/opt/worker/tools/center/cloud-line/worker-main.ts",
    "/persist/home/worker.json",
  );
  await docker("start", id);
  const guest = (...args) => docker("exec", id, ...args);
  await until(
    () => readFile(join(home, "worker-ready"), "utf8").catch(() => undefined),
    "TurboCLI worker readiness",
  );
  assert.equal(workerReport.platform, "linux");
  assert.equal(await guest("node", "--version"), "v24.22.3");
  assert.equal(await guest("pnpm", "--version"), "11.25.0");
  const original = await docker(
    "inspect",
    "--format",
    "{{.Id}}/{{.State.StartedAt}}/{{.RestartCount}}",
    id,
  );
  const mounts = () => guest("cat", "/proc/1/mountinfo");
  const toolsReady = async () =>
    (
      await runtime.execute({
        ...action(RuntimeToolPackKind.Ready),
        containerId: id,
      })
    ).ready;
  assert.equal(await toolsReady(), true);
  assert.match(await mounts(), /\/opt\/hitchlet-tools\/node@24\.22\.3 ro[, ]/u);
  assert.match(await mounts(), /\/opt\/hitchlet-tools\/pnpm@11\.25\.0 ro[, ]/u);
  console.log(
    "TurboCLI actual worker registered after pre-start Node/pnpm mounts",
  );

  const busyFixture = join(workspace, ".tool-busy-test");
  await mkdir(busyFixture);
  await writeFile(
    join(busyFixture, "package.json"),
    JSON.stringify({
      name: "tool-busy-test",
      scripts: { hold: "node hold.cjs" },
    }),
  );
  await writeFile(
    join(busyFixture, "hold.cjs"),
    `
    const fs = require("node:fs");
    fs.writeFileSync("started", "");
    const timer = setInterval(() => {
      if (fs.existsSync("release")) clearInterval(timer);
    }, 50);
  `,
  );
  await chown(busyFixture, 1000, 1000);
  const pnpmRoot = await guest("hitchlet", "tool", "mount", "pnpm@11.25.0");
  await docker(
    "exec",
    "--detach",
    "--workdir",
    "/work/.tool-busy-test",
    id,
    `${pnpmRoot}/bin/pnpm`,
    "run",
    "hold",
  );
  await until(
    () => readFile(join(busyFixture, "started")).catch(() => undefined),
    "pnpm script running",
  );
  try {
    await assert.rejects(
      guest("hitchlet", "tool", "unmount", "pnpm@11.25.0"),
      /tool_busy/u,
    );
    assert.match(
      await mounts(),
      /\/opt\/hitchlet-tools\/pnpm@11\.25\.0 ro[, ]/u,
    );
  } finally {
    await writeFile(join(busyFixture, "release"), "");
  }
  await until(async () => {
    try {
      await guest("hitchlet", "tool", "unmount", "pnpm@11.25.0");
      return true;
    } catch (error) {
      if (!String(error).includes("tool_busy")) throw error;
      return false;
    }
  }, "pnpm detach after the script exits");
  assert.equal(await toolsReady(), false);
  await guest("hitchlet", "tool", "mount", "pnpm@11.25.0");
  assert.equal(await toolsReady(), true);
  console.log("Running pnpm rejected detach and detached after exit");

  await assert.rejects(
    guest("hitchlet", "tool", "mount", "python@3.13"),
    /tool_not_granted/u,
  );
  assert.equal(
    await guest("hitchlet", "tool", "mount", "python@3.14.11"),
    "/opt/hitchlet-tools/python",
  );
  assert.equal(await guest("python", "--version"), "Python 3.14.11");
  assert.equal(
    await guest(
      "hitchlet",
      "tool",
      "run",
      "python@3.14.11",
      "--",
      "-c",
      "print(42)",
    ),
    "42",
  );
  await guest("hitchlet", "tool", "unmount", "python@3.14.11");
  assert.doesNotMatch(await mounts(), /\/opt\/hitchlet-tools\/python@/u);
  await guest("sh", "-ec", "! command -v python");
  console.log("Python version selection, execution and verified detach passed");

  // Same unversioned attach and pinned digest used by the Controller's public mount API.
  const installIde = {
    ...action(RuntimeToolPackKind.Attach),
    containerId: id,
    toolId: "vscode",
    digest: packages.vscode.digest,
  };
  await assert.rejects(runtime.execute(installIde), /tool_mount_unconfirmed/u);
  assert.doesNotMatch(await mounts(), /\/opt\/hitchlet-tools\/vscode@/u);
  await stageDisk("vscode");
  await guest("hitchlet", "tool", "prepare", "vscode");
  const ideMount = await runtime.execute(installIde);
  assert.equal(ideMount.mount.target, "/opt/hitchlet-tools/vscode@4.104.2");
  await call("cloudLine.lease", { lineId, lease });
  const ideRequest = {
    lineId,
    workspaceId,
    ticketId: lease.ticketId,
    leaseId: lease.leaseId,
    generation: 1,
    runId: "acceptance-ide",
    operationId: "open-ide",
  };
  await call("cloudLine.ide.activate", ideRequest);
  assert.equal(
    (
      await fetch("http://127.0.0.1:8080/healthz", {
        signal: AbortSignal.timeout(5000),
      })
    ).status,
    200,
  );
  await until(() => bridgeConnected, "TurboCLI IDE bridge");
  await guest("hitchlet", "tool", "deactivate", "vscode");
  await assert.rejects(
    guest("hitchlet", "tool", "run", "vscode", "--", "--version"),
    /tool_not_active/u,
  );
  await assert.rejects(
    guest("hitchlet", "tool", "unmount", "vscode"),
    /tool_busy/u,
  );
  assert.match(
    await mounts(),
    /\/opt\/hitchlet-tools\/vscode@4\.104\.2 ro[, ]/u,
  );
  await call("cloudLine.ide.deactivate", ideRequest);
  await guest("hitchlet", "tool", "unmount", "vscode");
  await guest("hitchlet", "tool", "unmount", "vscode");
  assert.doesNotMatch(await mounts(), /\/opt\/hitchlet-tools\/vscode@/u);
  assert.equal(
    await docker(
      "inspect",
      "--format",
      "{{.Id}}/{{.State.StartedAt}}/{{.RestartCount}}",
      id,
    ),
    original,
  );
  assert(await readFile(join(home, "worker-ready"), "utf8"));
  console.log(
    "Real TurboCLI VS Code activation, busy unmount, graceful stop and verified detach passed",
  );
} finally {
  if (id) {
    await docker("stop", "--time", "3", id).catch(() => {});
    await run("docker", [
      "--host",
      "unix:///var/run/docker.sock",
      "logs",
      "--tail",
      "18",
      id,
    ]).then(
      ({ stdout, stderr }) => console.log(stdout + stderr),
      () => {},
    );
    await docker("rm", id);
  }
  for (const client of ide.clients) client.terminate();
  ide.close();
  await peer?.close();
  await acceptor.close();
  center.close();
  await runtime.execute(action(RuntimeToolPackKind.Release));
  await rm(root, { recursive: true, force: true });
}
