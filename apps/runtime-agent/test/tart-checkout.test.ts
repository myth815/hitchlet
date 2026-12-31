import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  canonicalTartNetworkPlan,
  type TartAllocationIdentity,
  type TartGuestBootstrapRequest,
  type TartReconcileRequest,
} from "@hitchlet/contracts/internal";
import {
  TartLocalDriver,
  type TartDriverOptions,
} from "../src/drivers/tart.js";
import { TartCheckoutFiles } from "../src/drivers/tart-checkout-disks.js";

const host = vi.hoisted(() => ({
  build: "25A000",
  uuid: "e74a56e0-6aad-422b-9042-30fc594528d9",
}));

vi.mock("../src/drivers/tart-project-disk.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../src/drivers/tart-project-disk.js")
  >()),
  cloneTartFile: (source: string, target: string) => copyFile(source, target),
}));
vi.mock("../src/command-exec.js", async (importOriginal) => {
  const commands =
    await importOriginal<typeof import("../src/command-exec.js")>();
  return {
    ...commands,
    async runFixedCommand(bin: string, args: readonly string[]) {
      if (bin === "/usr/sbin/ioreg")
        return { stdout: '"IOPlatformUUID" = "' + host.uuid + '"', stderr: "" };
      if (bin === "/usr/sbin/sysctl") return { stdout: host.build, stderr: "" };
      return commands.runFixedCommand(bin, args);
    },
  };
});

const roots: string[] = [];

afterEach(async () => {
  host.build = "25A000";
  for (const root of roots.splice(0)) {
    const vms = join(root, "home", "vms");
    for (const name of await readdir(vms).catch(() => [] as string[])) {
      const pid = Number(
        await readFile(join(vms, name, "run.pid"), "utf8").catch(() => "0"),
      );
      if (pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The in-process fake CLI already exited.
        }
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});

it("forks the selected system and named drives from one stop and keeps each cold writer independent", async () => {
  const { driver, request, parents, home, events } = await fixture();
  const original = await driver.reconcile(request, { workspaces: parents });
  expect(original).toMatchObject({ presence: "present", state: "running" });
  if (original.presence !== "present") throw new Error("missing original VM");
  const run = (await events()).find(({ args }) => args[0] === "run");
  expect(run?.args.filter((arg) => arg === "--disk")).toHaveLength(2);
  expect(
    run?.args
      .filter((arg) => arg.endsWith(".img"))
      .map((arg) => arg.split("/").at(-1)),
  ).toEqual(["workspace-alpha.img", "workspace-bravo.img"]);
  const originalDisks = join(
    home,
    "vms",
    original.vmName,
    "hitchlet-workspaces",
  );
  await writeFile(
    join(originalDisks, "workspace-alpha.img"),
    "lease one writes alpha",
  );
  await writeFile(
    join(home, "vms", original.vmName, "disk.img"),
    "old guest home!",
  );
  const returnId = returned(request.identity);
  const retain = {
    system: true,
    workspaceSlotIds: ["bravo", "alpha"],
    retainExecution: false,
  };
  const saved = await driver.captureCheckout(returnId, retain);
  expect(saved.workspaces.map(({ slotId }) => slotId)).toEqual([
    "alpha",
    "bravo",
  ]);
  expect(await readFile(saved.system!["disk.img"].path, "utf8")).toBe(
    "old guest home!",
  );
  expect(saved.state).toBeUndefined();
  expect((await events()).some(({ args }) => args[0] === "stop")).toBe(false);
  await expect(
    driver.captureCheckout(returnId, {
      ...retain,
      workspaceSlotIds: ["alpha"],
    }),
  ).rejects.toThrow("tart_checkout_capture_intent_changed");
  expect(
    await driver.reconcile(request, { workspaces: parents }),
  ).toMatchObject({ presence: "unknown" });
  expect(await driver.destroy(returnId)).toMatchObject({ presence: "absent" });
  expect(await driver.captureCheckout(returnId, retain)).toEqual(saved);
  const recovery = {
    ...returnId,
    operationId: "cleanup-recovery",
    controlVersion: returnId.controlVersion + 1,
  };
  await expect(
    driver.captureCheckout(recovery, retain, {
      ...returnId,
      operationId: "forged-original-save",
    }),
  ).rejects.toThrow("tart_checkout_original_save_unverified");
  expect(await driver.captureCheckout(recovery, retain, returnId)).toEqual(
    saved,
  );
  await expect(driver.captureCheckout(returnId, retain)).rejects.toThrow(
    "tart_checkout_capture_owner_unknown",
  );
  expect(await readdir(join(home, ".hitchlet-tart-captures"))).toHaveLength(1);

  const next = { ...request, identity: allocation("composed") };
  const composed = await driver.reconcile(next, {
    system: saved.system,
    workspaces: [saved.workspaces[0], parents[0]],
    execution: { mode: "off" },
  });
  expect(composed).toMatchObject({ presence: "present", state: "running" });
  if (composed.presence !== "present") throw new Error("missing composed VM");
  const forkDirectory = join(home, "vms", composed.vmName);
  const forkAlpha = join(
    forkDirectory,
    "hitchlet-workspaces",
    "workspace-alpha.img",
  );
  expect(await readFile(join(forkDirectory, "disk.img"), "utf8")).toBe(
    "old guest home!",
  );
  expect(await readFile(forkAlpha, "utf8")).toBe("lease one writes alpha");
  await writeFile(forkAlpha, "second lease wrote it!");
  expect(await readFile(saved.workspaces[0]!.image.path, "utf8")).toBe(
    "lease one writes alpha",
  );
  expect(await readFile(parents[1]!.image.path, "utf8")).toBe(
    "original alpha content",
  );
  expect(
    (await events()).some(({ args }) => args.includes("--random-serial")),
  ).toBe(true);
  await driver.close();
}, 18_000);

it("checks the complete byte-addressed closure before creating any VM, including same-size parents", async () => {
  const { driver, request, parents, events } = await fixture();
  const bad = parents[0]!.image;
  await chmod(bad.path, 0o600);
  await writeFile(bad.path, "X".repeat(bad.bytes));
  await chmod(bad.path, 0o400);
  await expect(
    driver.reconcile(request, { workspaces: parents }),
  ).rejects.toThrow("tart_checkout_parent_digest_mismatch");
  expect(
    (await events()).some(
      ({ args }) => args[0] === "clone" || args[0] === "run",
    ),
  ).toBe(false);
});

it("keeps a partial capture unpublished and never recreates a missing writer from its parent", async () => {
  const files = new TartCheckoutFiles(copyFile);
  const root = await tempDirectory();
  const base = join(root, "base.img");
  const disk = await sealedFile(base, "parent");
  const vm = join(root, "vm");
  await mkdir(vm, { mode: 0o700 });
  const workspaces = [{ slotId: "a", volumeId: randomUUID(), image: disk }];
  const layers = await files.materializeWorkspaces(vm, workspaces, [root]);
  const target = join(root, "saves", "result");
  const selection = {
    system: false,
    workspaceSlotIds: ["a"],
    retainExecution: false,
  };
  const binding = digest("test");
  const check = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Error("writes restarted"));
  await expect(
    files.capture(target, binding, vm, layers, selection, false, check),
  ).rejects.toThrow("writes restarted");
  expect(await readdir(join(root, "saves"))).toEqual([]);
  await rm(layers[0]!.path);
  await expect(
    files.materializeWorkspaces(vm, workspaces, [root], false),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(base, "utf8")).toBe("parent");
});

it("never cold starts require, and prefer keeps the exact disks and placement when no fence is wired", async () => {
  const { driver, request, parents, events } = await fixture();
  const resolved = { workspaces: parents };
  expect(
    await driver.reconcile(request, {
      ...resolved,
      execution: { mode: "require" },
    }),
  ).toMatchObject({
    presence: "unknown",
    reason: "tart_execution_network_or_management_fence_unavailable",
  });
  expect(
    (await events()).some(
      ({ args }) => args[0] === "clone" || args[0] === "run",
    ),
  ).toBe(false);
  expect(
    await driver.reconcile(request, {
      ...resolved,
      execution: { mode: "prefer" },
    }),
  ).toMatchObject({
    presence: "present",
    state: "running",
    resources: request.resources,
  });
  expect((await events()).filter(({ args }) => args[0] === "run")).toEqual([
    expect.objectContaining({
      args: expect.arrayContaining(["--no-graphics", "--disk"]),
    }),
  ]);
  await driver.close();
});

it("claims one same-host execution state and publishes only after fresh guest management readback", async () => {
  const order: string[] = [];
  const fenceExecutionRestore: NonNullable<
    TartDriverOptions["fenceExecutionRestore"]
  > = async ({ previous, next }) => {
    expect(previous.operationId).toBe("save-initial");
    order.push("fence:" + next.allocationId);
    return {
      async launch({ executable, args, env, home }) {
        order.push("launch:" + next.allocationId);
        const child = spawn(executable, [...args, "--synthetic-fence"], {
          cwd: home,
          env,
          stdio: "ignore",
        });
        await new Promise<void>((resolve, reject) => {
          child.once("spawn", resolve).once("error", reject);
        });
        return child;
      },
      async publish(receipt) {
        expect(receipt.identity).toEqual(next);
        expect(receipt.nonce).toBe(bootstrap(next).nonce);
        order.push("publish:" + next.allocationId);
      },
      async contain() {
        order.push("contain:" + next.allocationId);
      },
    };
  };

  const { driver, request, parents } = await fixture(fenceExecutionRestore);
  expect(
    await driver.reconcile(request, { workspaces: parents }),
  ).toMatchObject({ presence: "present" });
  const returnedBy = returned(request.identity);
  const saved = await driver.captureCheckout(returnedBy, {
    system: true,
    workspaceSlotIds: ["alpha", "bravo"],
    retainExecution: true,
  });
  expect(await readFile(saved.state!.path, "utf8")).toBe("test memory");
  expect(await driver.destroy(returnedBy)).toMatchObject({
    presence: "absent",
  });
  const plan = {
    system: saved.system,
    workspaces: saved.workspaces,
    execution: { mode: "require", capturedBy: returnedBy },
  };
  const resume = (id: string) => {
    const identity = allocation(id);
    return driver.reconcile(
      { ...request, identity, bootstrap: bootstrap(identity) },
      plan,
    );
  };
  host.build = "25A001";
  expect(await resume("foreign-build")).toMatchObject({
    presence: "unknown",
    reason: "tart_execution_host_or_device_shape_mismatch",
  });
  expect(order).toEqual([]);
  host.build = "25A000";
  const options = await Promise.all([resume("resume1"), resume("resume2")]);
  const active = options.find(
    (observation) => observation.presence === "present",
  );
  expect(active).toMatchObject({
    state: "running",
    bootstrapStatus: "applied",
  });
  expect(options).toContainEqual(
    expect.objectContaining({
      presence: "unknown",
      reason: "tart_execution_already_claimed",
    }),
  );
  const winner = active?.identity.allocationId;
  expect(order.filter((item) => item.endsWith(":" + winner))).toEqual([
    "fence:" + winner,
    "launch:" + winner,
    "publish:" + winner,
  ]);
  expect(order.filter((item) => item.startsWith("launch:"))).toHaveLength(1);
  expect(await readFile(saved.state!.path, "utf8")).toBe("test memory");
  await driver.close();
}, 10_000);

async function fixture(
  fenceExecutionRestore?: TartDriverOptions["fenceExecutionRestore"],
) {
  const root = await tempDirectory();
  const home = join(root, "home");
  const template = join(home, "vms", "template");
  await mkdir(template, { recursive: true, mode: 0o700 });
  const config = JSON.stringify({
    os: "darwin",
    arch: "arm64",
    macAddress: "02:00:00:00:00:11",
    cpuCount: 2,
    memorySize: 2048 * 1024 * 1024,
  });
  await writeFile(join(template, "config.json"), config);
  await writeFile(join(template, "disk.img"), "template bytes!");
  await writeFile(join(template, "nvram.bin"), "boot");
  const executable = join(root, "fake-tart");
  await writeFile(executable, fakeTart, { mode: 0o700 });
  const driver = mockMacDriver({
    executable,
    tartHome: home,
    manifestDirectory: join(root, "manifests"),
    ...(fenceExecutionRestore && { fenceExecutionRestore }),
  });
  const seal = await driver.sealTemplate("template");
  const policy = {
    grantId: "grant",
    revisionId: "network-revision",
    frozenPlatformDenyRevisionId: "frozen",
    platformDenyRevisionId: "deny",
    mode: "trusted_nat",
    enforcement: "tart_nat",
    ipv6: "not_enforced",
    allowedEgress: [],
    allowedIngressSourceCidrs: [],
    accessSourceCidrs: ["0.0.0.0/0"],
    accessPorts: [22],
    managementDenyRules: [],
  } as const;
  const request: TartReconcileRequest = {
    identity: allocation("initial"),
    resources: { cpus: 2, memoryMiB: 2048 },
    template: seal.templateRef,
    network: {
      ...policy,
      accessPorts: [22],
      accessSourceCidrs: ["0.0.0.0/0"],
      allowedEgress: [],
      allowedIngressSourceCidrs: [],
      managementDenyRules: [],
      contractHash: digest(canonicalTartNetworkPlan(policy)),
    },
  };
  const parents = await Promise.all(
    ["bravo", "alpha"].map(async (slotId) => ({
      slotId,
      volumeId: randomUUID(),
      image: await sealedFile(
        join(home, slotId + ".img"),
        "original " + slotId + " content",
      ),
    })),
  );
  return {
    driver,
    request,
    parents,
    home,
    async events(): Promise<{ args: string[] }[]> {
      return (await readFile(join(home, "events"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    },
  };
}

function mockMacDriver(options: TartDriverOptions): TartLocalDriver {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  Object.defineProperty(process, "arch", { ...arch, value: "arm64" });
  try {
    return new TartLocalDriver(options);
  } finally {
    Object.defineProperty(process, "platform", platform);
    Object.defineProperty(process, "arch", arch);
  }
}

function allocation(id: string): TartAllocationIdentity {
  return {
    installationId: "install",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "revision",
    allocationId: id,
    generation: 1,
    operationId: "create-" + id,
    controlVersion: 1,
    purpose: "tenant",
  };
}

function returned(identity: TartAllocationIdentity): TartAllocationIdentity {
  return {
    ...identity,
    operationId: "save-" + identity.allocationId,
    controlVersion: 2,
  };
}

function bootstrap(
  identity: TartAllocationIdentity,
): TartGuestBootstrapRequest {
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    createHash("sha256").update(identity.allocationId).digest(),
  ]);
  return {
    identity,
    account: "admin",
    nonce: "test-new-lease-" + identity.allocationId,
    clientPublicKey: "ssh-ed25519 " + blob.toString("base64"),
    clientPublicKeyFingerprint:
      "SHA256:" +
      createHash("sha256")
        .update(blob)
        .digest("base64url")
        .replaceAll("-", "+")
        .replaceAll("_", "/"),
    networkEvidence: {
      reference: "new-binding",
      revisionId: "network-revision",
      expiresAt: "2030-01-01T00:00:00Z",
    },
  };
}

async function tempDirectory() {
  const path = await realpath(
    await mkdtemp(join(tmpdir(), "tart-checkout-test-")),
  );
  roots.push(path);
  return path;
}

function digest(content: string) {
  return "sha256:" + createHash("sha256").update(content).digest("hex");
}

async function sealedFile(path: string, content: string) {
  await writeFile(path, content, { mode: 0o400 });
  return { path, digest: digest(content), bytes: Buffer.byteLength(content) };
}

const fakeTart = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const args = process.argv.slice(2);
const home = process.env.TART_HOME;
const vms = path.join(home, "vms");
const vm = (name, file) => path.join(vms, name, file || "");
const pid = (name) => vm(name, "run.pid");
const state = (name) => vm(name, "state.vzvmsave");
fs.appendFileSync(path.join(home, "events"), JSON.stringify({ args: args[0] === "exec" ? args.slice(0, 6) : args }) + "\n");
switch (args[0]) {
  case "--version": console.log("tart test"); break;
  case "list":
    console.log(JSON.stringify(fs.readdirSync(vms).map((name) => {
      const running = fs.existsSync(pid(name));
      return { Name: name, Source: "local", Running: running, State: running ? "running" : fs.existsSync(state(name)) ? "suspended" : "stopped" };
    })));
    break;
  case "clone":
    fs.cpSync(vm(args[1]), vm(args[2]), { recursive: true, errorOnExist: true });
    updateConfig(args[2], true);
    break;
  case "set": updateConfig(args[1], args.includes("--random-mac")); break;
  case "run": {
    const name = args.filter((arg) => arg !== "--synthetic-fence").at(-1);
    if (fs.existsSync(state(name))) {
      if (!args.includes("--synthetic-fence")) process.exit(4);
      fs.unlinkSync(state(name));
    }
    const exit = () => {
      fs.unlinkSync(pid(name));
      process.exit(0);
    };
    process.on("SIGINT", exit);
    process.on("SIGUSR1", () => {
      fs.writeFileSync(state(name), "test memory");
      exit();
    });
    fs.writeFileSync(pid(name), String(process.pid));
    setInterval(() => {}, 1000);
    break;
  }
  case "ip": console.log("192.0.2.10"); break;
  case "suspend":
    process.kill(Number(fs.readFileSync(pid(args[1]), "utf8")), "SIGUSR1");
    break;
  case "exec":
    if (args.includes("/sbin/shutdown")) {
      process.kill(Number(fs.readFileSync(pid(args[1]), "utf8")), "SIGINT");
      break;
    }
    if (!fs.existsSync(pid(args[2]))) process.exit(4);
    let text = "";
    process.stdin.on("data", (chunk) => text += chunk);
    process.stdin.on("end", () => {
      const request = JSON.parse(text);
      if (request.challenge) {
        console.log(JSON.stringify({ challenge: request.challenge, slots: request.slots }));
        return;
      }
      const { identity, nonce, account, networkEvidence, clientPublicKeyFingerprint, clientPublicKey } = request;
      console.log(JSON.stringify({
        identity, nonce, account, clientPublicKeyFingerprint, status: "applied",
        hostPublicKey: clientPublicKey, hostKeyFingerprint: clientPublicKeyFingerprint,
        networkEvidenceReference: networkEvidence.reference, networkEvidenceExpiresAt: networkEvidence.expiresAt,
        observedAt: new Date().toISOString(),
      }));
    });
    break;
  case "delete": fs.rmSync(vm(args[1]), { recursive: true }); break;
  default: process.exit(8);
}
function updateConfig(name, mac) {
  const file = vm(name, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  if (mac) config.macAddress = "02:" + randomBytes(5).toString("hex").match(/../g).join(":");
  if (args.includes("--cpu")) config.cpuCount = Number(args[args.indexOf("--cpu") + 1]);
  if (args.includes("--memory")) config.memorySize = Number(args[args.indexOf("--memory") + 1]) * 1024 * 1024;
  fs.writeFileSync(file, JSON.stringify(config));
}
`;
