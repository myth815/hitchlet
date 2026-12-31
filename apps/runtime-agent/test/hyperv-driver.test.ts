import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  HyperVLocalDriver,
  windowsAllocationCredential,
  type HyperVNativeCommand,
  type HyperVNativeVm,
  type HyperVRequest,
} from "../src/drivers/hyperv.js";
import { hyperVPublicKeyFingerprint } from "../src/drivers/hyperv-guest.js";
import type {
  HyperVGuestBootstrapRequest,
  HyperVGuestBootstrapReceipt,
} from "@hitchlet/contracts/internal";
import { withCommandDeadline } from "../src/command-exec.js";
import { windowsPowerShell } from "../src/windows-powershell.js";

const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0))
    await rm(path, { recursive: true, force: true });
});
const identity = {
  installationId: "install-1",
  runtimeIdentityId: "runtime-1",
  connectionRevisionId: "revision-1",
  allocationId: "allocation-1",
  generation: 1,
  operationId: "create-1",
  controlVersion: 1,
  purpose: "tenant" as const,
};
const request = (guestOs: "windows" | "linux" = "windows"): HyperVRequest => ({
  identity,
  template: {
    configPath: "E:\\Templates\\image.vmcx",
    configSha256: "a".repeat(64),
    guestOs,
    architecture: "amd64",
    generation: 2,
  },
  resources: { cpus: 4, memoryMiB: 4096 },
  switchName: "Default Switch",
});
const cleanup = { ...identity, operationId: "cleanup-1", controlVersion: 2 };
class Native {
  calls: Array<{ command: HyperVNativeCommand; timeout: number }> = [];
  data = new Map<string, { vm: HyperVNativeVm | null; files: boolean }>();
  loseImportReply = false;
  importNeverObserved = false;
  leaveFiles = false;
  consoleLost = false;
  consoleBadFrame = false;
  unavailable = false;
  incomplete = false;
  onImport: (() => Promise<void>) | undefined;
  async run(command: HyperVNativeCommand, timeout: number): Promise<unknown> {
    this.calls.push({ command: structuredClone(command), timeout });
    if (command.action === "facts")
      return {
        available: !this.unavailable,
        hostArchitecture: "AMD64",
        implementedOperations: [
          "inspect",
          "import",
          "configure",
          "start",
          "stop",
          "remove",
        ],
      };
    if (this.unavailable) throw Error("module unavailable");
    if (command.action === "console") {
      if (this.consoleLost) throw Error("native reply lost");
      if (command.console?.kind === "access") return { status: "available" };
      if (command.console?.kind === "frame")
        return {
          status: "captured",
          frame: {
            width: command.console.width,
            height: command.console.height,
            pixelFormat: "rgb565le",
            dataBase64: Buffer.alloc(
              this.consoleBadFrame
                ? 1
                : command.console.width * command.console.height * 2,
            ).toString("base64"),
          },
        };
      return { status: "completed" };
    }
    let entry = this.data.get(command.directory);
    if (command.action === "prepare") return { prepared: true };
    if (command.action === "standby")
      return {
        status: "prepared",
        hostKeyFingerprint: hyperVPublicKeyFingerprint(publicKey(2)),
      };
    if (command.action === "import") {
      await this.onImport?.();
      if (this.importNeverObserved) throw Error("import outcome unknown");
      const vm: HyperVNativeVm = {
        id:
          "00000000-0000-4000-8000-" +
          String(
            this.calls.filter((c) => c.command.action === "import").length,
          ).padStart(12, "0"),
        owner: command.owner,
        directory: command.directory,
        configurationPath: win32.join(command.directory, "vm", "config"),
        diskPaths: [win32.join(command.directory, "disks", "os.vhdx")],
        cpus: 1,
        memoryMiB: 512,
        dynamicMemory: true,
        generation: command.spec!.template.generation,
        state: "stopped",
        switchNames: ["old switch"],
        dynamicMac: false,
        ipv4: [],
      };
      entry = { vm, files: true };
      this.data.set(command.directory, entry);
      if (this.loseImportReply) {
        this.loseImportReply = false;
        throw Error("reply lost after import completed");
      }
    }
    if (command.action === "configure" && entry?.vm) {
      const vm = entry.vm;
      vm.cpus = command.spec!.resources.cpus;
      vm.memoryMiB = command.spec!.resources.memoryMiB;
      vm.dynamicMemory = false;
      vm.switchNames = [command.spec!.switchName];
      vm.dynamicMac = true;
      if (command.spec!.linuxBootstrap) vm.linuxHostPublicKey = publicKey(2);
      if (command.spec?.project)
        vm.projectVolumeId = command.spec.project.disk.base.volumeId;
    }
    if (command.action === "start" && entry?.vm) {
      entry.vm.state = "running";
      entry.vm.ipv4 = ["192.0.2.10"];
    }
    if (
      (command.action === "stop" || command.action === "shutdown") &&
      entry?.vm
    )
      entry.vm.state = "stopped";
    if (command.action === "remove" && entry) {
      entry.vm = null;
      entry.files = this.leaveFiles;
    }
    if (this.incomplete)
      return {
        presence: "unknown",
        inventoryComplete: false,
        directoryPresent: !!entry?.files,
        reason: "fixture incomplete",
      };
    if (entry?.vm)
      return {
        presence: "present",
        inventoryComplete: true,
        directoryPresent: true,
        vm: structuredClone(entry.vm),
      };
    if (entry?.files)
      return {
        presence: "unknown",
        inventoryComplete: true,
        directoryPresent: true,
        reason: "owned_files_remain",
      };
    return {
      presence: "absent",
      inventoryComplete: true,
      directoryPresent: false,
    };
  }
}

it.each([
  ["running", false],
  ["saved", false],
  ["running", true],
] as const)(
  "transfers one fresh %s standby using configured storage (%s) to a single tenant",
  async (mode, configuredStorage) => {
    const { native, options } = await fixture();
    const storage = {
      kind: "local" as const,
      path: "F:\\ConfiguredHitchlet",
      backingId: "a".repeat(64),
    };
    const settings = {
      ...options,
      windowsFirstBoot: true,
      windowsStandby: true,
      storageAt: async (path: string) =>
        path === storage.path ? storage : undefined,
      requireStorageCapacity: async (path: string, amount: number) => {
        expect(path).toBe(storage.path);
        expect(amount).toBe(64);
      },
    };
    const driver = new HyperVLocalDriver(settings);
    const spec = request();
    if (configuredStorage)
      spec.engineStorage = {
        ...storage,
        revisionId: randomUUID(),
        requiredMiB: 64,
      };
    spec.template.parentDisks = ["E:\\Templates\\os.vhdx"];
    const warm: HyperVRequest = {
      ...spec,
      identity: {
        ...identity,
        allocationId: "standby",
        purpose: "infrastructure",
      },
    };
    const second: HyperVRequest = {
      ...spec,
      identity: { ...identity, allocationId: "second" },
    };
    const run = native.run.bind(native);
    const nativeCall = async (
      command: HyperVNativeCommand,
      timeout: number,
    ) => {
      const result = await run(command, timeout);
      const vm = native.data.get(command.directory)?.vm;
      if (vm && command.action === "configure") {
        vm.templateParentsVerified = true;
        return { ...(result as object), vm: structuredClone(vm) };
      }
      if (vm && command.action === "standby" && command.saveStandby)
        vm.state = "other";
      return result;
    };
    const opts = { ...settings, run: nativeCall };
    const id = await new HyperVLocalDriver(opts).prepareStandby(warm, mode);
    await expect(
      driver.prepareStandby(
        { ...warm, identity: { ...warm.identity, allocationId: "duplicate" } },
        mode,
      ),
    ).rejects.toThrow("already exists");
    const reader = {
      read: vi.fn(async (input: HyperVNativeCommand) =>
        nativeCall(input, 15_000),
      ),
      close: vi.fn(),
    };
    let launchFailure = false;
    const startInspectionProcess = vi.fn(() => {
      if (launchFailure) throw Error("Inspection process failed to start");
      return reader;
    });
    const next = new HyperVLocalDriver({ ...opts, startInspectionProcess });
    const attempt = { id: randomUUID(), controllerEpoch: 1 };
    const pair = await Promise.all([
      next.reconcile(spec, attempt),
      next.reconcile(second, attempt),
    ]);
    expect(pair.filter((o) => o.vm?.id === id)).toHaveLength(1);
    expect(pair.every((o) => o.vm?.state === "running")).toBe(true);
    expect(
      native.calls.filter((c) => c.command.action === "import"),
    ).toHaveLength(2);
    const active = pair.find((o) => o.vm?.id === id)!;
    expect(startInspectionProcess).toHaveBeenCalledOnce();
    expect(await next.inspect(active.identity, id, attempt)).toMatchObject({
      vm: { id, state: "running" },
    });
    expect(reader.read.mock.calls.every(([cmd]) => cmd.vmId === id)).toBe(true);
    expect(reader.read).toHaveBeenCalledTimes(2);
    expect(reader.close).toHaveBeenCalledOnce();
    const activeSpec = active === pair[0] ? spec : second;
    launchFailure = true;
    const beforeFallback = count(native, "inspect");
    expect(
      await next.reconcile(activeSpec, { ...attempt, id: randomUUID() }),
    ).toMatchObject({ vm: { id } });
    expect(count(native, "inspect") - beforeFallback).toBe(1);
    const expectedCredential = windowsAllocationCredential(
      configuredStorage ? storage.path : options.workRoot,
      warm.identity,
    );
    expect(next.windowsStandbyCredential(warm)).toBe(expectedCredential);
    expect(next.windowsCredential(active.identity)).toBe(expectedCredential);
    const clientPublicKey = publicKey(1);
    const hostPublicKey = publicKey(2);
    const input: HyperVGuestBootstrapRequest = {
      identity: active.identity,
      vmId: id,
      nonce: "bootstrap-nonce-0123456789",
      account: "workspace",
      guestOs: "windows",
      architecture: "amd64",
      clientPublicKey,
      clientPublicKeyFingerprint: hyperVPublicKeyFingerprint(clientPublicKey),
    };
    const { clientPublicKey: _, ...publicInput } = input;
    const receipt = {
      ...publicInput,
      status: "applied" as const,
      hostPublicKey,
      hostKeyFingerprint: hyperVPublicKeyFingerprint(hostPublicKey),
      observedAt: new Date().toISOString(),
    };
    const guest = {
      inspect: vi.fn(async () => receipt),
      apply: vi.fn(async () => {
        if (mode === "saved") throw Error("Guest bootstrap channel failed");
        return receipt;
      }),
    };
    const initializing = new HyperVLocalDriver({
      ...opts,
      guestBootstrap: guest,
    });
    const nativeInspects = count(native, "inspect");
    if (mode === "saved") {
      expect(await initializing.bootstrapApply(input)).toMatchObject({
        bootstrapStatus: "unknown",
        reason: "guest_bootstrap_apply_channel_failed",
      });
      expect(guest.inspect).not.toHaveBeenCalled();
      expect(await initializing.bootstrapApply(input)).toMatchObject({
        bootstrapStatus: "applied",
        bootstrapReceipt: receipt,
      });
      expect(guest.inspect).toHaveBeenCalledExactlyOnceWith(
        input,
        expect.any(Number),
        receipt.hostKeyFingerprint,
      );
    } else {
      expect(await initializing.bootstrapApply(input)).toMatchObject({
        vm: { id, ipv4: ["192.0.2.10"] },
        bootstrapStatus: "applied",
        bootstrapReceipt: receipt,
      });
      expect(count(native, "inspect") - nativeInspects).toBe(1);
      expect(guest.inspect).not.toHaveBeenCalled();
      const claimedNativeVm = [...native.data.values()].find(
        (entry) => entry.vm?.id === id,
      )?.vm;
      if (!claimedNativeVm) throw Error("Missing claimed VM fixture");
      claimedNativeVm.dynamicMac = false;
      expect(await initializing.inspect(active.identity)).toMatchObject({
        presence: "unknown",
        reason: "standby_configuration_changed",
      });
      claimedNativeVm.dynamicMac = true;
    }
    expect(guest.apply).toHaveBeenCalledOnce();
    expect(guest.apply).toHaveBeenCalledWith(
      input,
      expect.any(Number),
      undefined,
      receipt.hostKeyFingerprint,
    );
    const restart = new HyperVLocalDriver({ ...opts, windowsStandby: false });
    expect(restart.windowsCredential(active.identity)).toBe(
      next.windowsCredential(active.identity),
    );
    expect((await restart.inspect(active.identity)).vm?.id).toBe(id);
    expect(
      (
        await restart.reconcile(
          active.identity === pair[0]!.identity ? spec : second,
        )
      ).vm?.id,
    ).toBe(id);
    const replacement = {
      ...warm,
      identity: { ...warm.identity, allocationId: "replacement" },
    };
    const replacementId = await new HyperVLocalDriver(opts).prepareStandby(
      replacement,
      mode,
    );
    await expect(next.discardStandby(warm)).rejects.toThrow(
      "absent or already claimed",
    );
    const final = await new HyperVLocalDriver(opts).reconcile({
      ...spec,
      identity: { ...identity, allocationId: "final" },
    });
    expect(final.vm?.id).toBe(replacementId);
    for (const lease of [...pair, final]) {
      const released = await restart.destroy({
        ...lease.identity,
        operationId: "return",
        controlVersion: 2,
      });
      expect(released.presence).toBe("absent");
    }
    expect(
      native.calls.filter((c) => c.command.action === "remove"),
    ).toHaveLength(3);
  },
);

it("reclaims an interrupted preparation before reserving the same spec again", async () => {
  const { options, native } = await fixture();
  const spec = request();
  spec.template.parentDisks = ["E:\\Templates\\os.vhdx"];
  const first = {
    ...spec,
    identity: {
      ...identity,
      allocationId: "first-prepare",
      purpose: "infrastructure" as const,
    },
  };
  const next = {
    ...first,
    identity: { ...first.identity, allocationId: "next-prepare" },
  };
  let interrupted = true;
  const configured = {
    ...options,
    windowsFirstBoot: true,
    windowsStandby: true,
    run: async (command: HyperVNativeCommand, timeout: number) => {
      const result = await options.run(command, timeout);
      const vm = native.data.get(command.directory)?.vm;
      if (vm && command.action === "configure") {
        vm.templateParentsVerified = true;
        return { ...(result as object), vm: structuredClone(vm) };
      }
      if (interrupted && command.action === "standby")
        throw Error("Preparation process exited");
      return result;
    },
  };
  await expect(
    new HyperVLocalDriver(configured).prepareStandby(first, "running"),
  ).rejects.toThrow("Preparation process exited");
  const restarted = new HyperVLocalDriver(configured);
  await expect(restarted.prepareStandby(next, "running")).rejects.toThrow(
    "Reclaim the previous",
  );
  expect((await restarted.discardStandby(first)).presence).toBe("absent");
  interrupted = false;
  const replacement = await restarted.prepareStandby(next, "running");
  expect(replacement).toBeTruthy();
  const published = (await readdir(configured.manifestDirectory)).find(
    (name) => name.startsWith("standby-") && name.endsWith(".json"),
  );
  expect(published).toBeDefined();
  const publishedPath = join(configured.manifestDirectory, published!);
  const previousSlot = JSON.parse(await readFile(publishedPath, "utf8"));
  delete previousSlot.standby.hostKeyFingerprint;
  await writeFile(publishedPath, JSON.stringify(previousSlot));
  const tenant = await restarted.reconcile(spec);
  expect(tenant.vm?.state).toBe("running");
  expect(tenant.vm?.id).not.toBe(replacement);
  expect((await restarted.discardStandby(next)).presence).toBe("absent");
  expect((await restarted.destroy(cleanup)).presence).toBe("absent");
});

function standbyLocks() {
  const active = new Map<string, Promise<unknown>>();
  return async <T>(path: string, work: () => Promise<T>, wait = true) => {
    const prior = active.get(path);
    if (prior && !wait) throw Error("Standby preparation active");
    const next = (prior ?? Promise.resolve()).catch(() => {}).then(work);
    active.set(path, next);
    try {
      return await next;
    } finally {
      if (active.get(path) === next) active.delete(path);
    }
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-hyperv-"));
  roots.push(root);
  const native = new Native();
  const options = {
    manifestDirectory: join(root, "manifests"),
    workRoot: "E:\\ComputeNode\\Hitchlet",
    run: native.run.bind(native),
    standbyLock: standbyLocks(),
  };
  return { native, options, driver: new HyperVLocalDriver(options) };
}
function vm(native: Native) {
  return [...native.data.values()][0]!.vm!;
}
function count(native: Native, action: string) {
  return native.calls.filter((c) => c.command.action === action).length;
}

it.each(["windows", "linux"] as const)(
  "preserves independent %s/amd64 metadata and confirms native resources without claiming guest readiness",
  async (guestOs) => {
    const f = await fixture();
    const got = await f.driver.reconcile(request(guestOs));
    expect(got).toMatchObject({
      presence: "present",
      inventoryComplete: true,
      bootstrapStatus: "not_implemented",
      requestedEnvironment: { guestOs, architecture: "amd64" },
      vm: { state: "running", cpus: 4, memoryMiB: 4096, dynamicMemory: false },
    });
    expect(got).not.toHaveProperty("access");
    expect(f.native.calls.map(({ command }) => command.action)).toEqual([
      "inspect",
      "prepare",
      "import",
      "configure",
      "start",
    ]);
    const manifests = await readdir(f.options.manifestDirectory);
    expect(manifests).toHaveLength(1);
    const m = JSON.parse(
      await readFile(join(f.options.manifestDirectory, manifests[0]!), "utf8"),
    );
    expect(m.phase).toBe("owned");
    expect(m.vmId).toBe(got.vm!.id);
  },
);
it.each([
  ["configure", "configuration_not_confirmed"],
  ["start", "start_not_confirmed"],
] as const)(
  "keeps an incomplete post-%s observation unknown and reconciles the same VM on retry",
  async (action, reason) => {
    const { options, native } = await fixture();
    let loseReadback = true;
    const driver = new HyperVLocalDriver({
      ...options,
      run: async (command, timeout) => {
        const result = await native.run(command, timeout);
        if (!loseReadback || command.action !== action) return result;
        loseReadback = false;
        return {
          presence: "unknown",
          inventoryComplete: false,
          directoryPresent: true,
        };
      },
    });
    expect(await driver.reconcile(request())).toMatchObject({
      presence: "unknown",
      reason,
    });
    if (action === "configure") expect(count(native, "start")).toBe(0);
    const id = vm(native).id;
    expect(await driver.reconcile(request())).toMatchObject({
      presence: "present",
      vm: { id, state: "running" },
    });
    expect(count(native, "import")).toBe(1);
    expect(count(native, "start")).toBe(1);
  },
);
it("pins each physical backing through another selection, restart and verified return", async () => {
  const f = await fixture();
  const first = {
    kind: "local" as const,
    path: "F:\\Hitchlet-A",
    backingId: "a".repeat(64),
  };
  const second = {
    kind: "nas" as const,
    path: "G:\\Hitchlet-B",
    backingId: "b".repeat(64),
  };
  const firstRequest: HyperVRequest = {
    ...request(),
    engineStorage: { ...first, revisionId: randomUUID(), requiredMiB: 64 },
  };
  const secondRequest: HyperVRequest = {
    ...request(),
    identity: {
      ...identity,
      allocationId: "allocation-2",
      operationId: "create-2",
    },
    engineStorage: { ...second, revisionId: randomUUID(), requiredMiB: 64 },
  };
  const backing = new Map([first, second].map((root) => [root.path, root]));
  const root = await mkdtemp(join(tmpdir(), "hitchlet-hyperv-storage-"));
  roots.push(root);
  const files = (path: string) =>
    join(root, path.startsWith(first.path) ? "A" : "B", win32.basename(path));
  const checked: string[] = [];
  const options = {
    ...f.options,
    storageAt: async (path: string) => backing.get(path),
    requireStorageCapacity: async (path: string, amount: number) => {
      expect(amount).toBe(64);
      checked.push(path);
    },
    // The fake hypervisor follows the driver's exact native directory and
    // writes separate real files to exercise the re-open and cleanup boundary.
    run: async (command: HyperVNativeCommand, timeout: number) => {
      const folder = files(command.directory);
      if (command.action === "import") {
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "os.vhdx"), command.directory);
      }
      const outcome = await f.native.run(command, timeout);
      if (command.action === "remove") await rm(folder, { recursive: true });
      return outcome;
    },
  };
  const initial = new HyperVLocalDriver(options);
  f.native.loseImportReply = true;
  expect(await initial.reconcile(firstRequest)).toMatchObject({
    presence: "unknown",
    reason: "import_outcome_unknown",
  });
  const restarted = new HyperVLocalDriver(options);
  const later = await restarted.reconcile(secondRequest);
  expect(later.vm?.diskPaths[0]).toMatch(/^G:\\Hitchlet-B\\/u);
  const resumed = await restarted.reconcile(firstRequest);
  expect(resumed.vm?.diskPaths[0]).toMatch(/^F:\\Hitchlet-A\\/u);
  const firstDisk = join(files(resumed.vm!.directory), "os.vhdx");
  const secondDisk = join(files(later.vm!.directory), "os.vhdx");
  expect(await readFile(firstDisk, "utf8")).toBe(resumed.vm!.directory);
  expect(await readFile(secondDisk, "utf8")).toBe(later.vm!.directory);
  expect(checked).toEqual([first.path, second.path]);
  expect(count(f.native, "import")).toBe(2);

  backing.set(first.path, { ...first, backingId: "c".repeat(64) });
  expect(await restarted.destroy(cleanup)).toMatchObject({
    presence: "unknown",
  });
  expect(count(f.native, "remove")).toBe(0);
  backing.set(first.path, first);
  expect(await restarted.destroy(cleanup)).toMatchObject({
    presence: "absent",
    inventoryComplete: true,
  });
  await expect(readFile(firstDisk)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(secondDisk, "utf8")).toBe(later.vm!.directory);
  expect(await restarted.inspect(secondRequest.identity)).toMatchObject({
    presence: "present",
    vm: { id: later.vm!.id },
  });
});

it("keeps native host facts and ordinary VM cleanup available when the tool cache cannot be read", async () => {
  const { options } = await fixture();
  const cachedToolDisks = async () => {
    throw Error("cache volume unavailable");
  };
  const driver = new HyperVLocalDriver({ ...options, cachedToolDisks });
  expect(await driver.facts()).toMatchObject({
    available: true,
    hostArchitecture: "AMD64",
    toolDiskCache: { digests: [], readOnlyShare: false },
  });
  expect(await driver.reconcile(request("linux"))).toMatchObject({
    presence: "present",
  });
  expect(await driver.destroy(cleanup)).toMatchObject({
    presence: "absent",
    inventoryComplete: true,
  });
  const brokenNative = new HyperVLocalDriver({
    ...options,
    cachedToolDisks,
    run: async () => {
      throw Error("native probe unavailable");
    },
  });
  await expect(brokenNative.facts()).rejects.toThrow();
});

it("checks the tool cache before import and releases an owned VM after a failed attachment", async () => {
  const { options, native } = await fixture();
  const toolDisk = {
    digest: "sha256:" + "b".repeat(64),
    mode: "differencing" as const,
  };
  const spec = { ...request(), toolDisk };
  const missing = new HyperVLocalDriver({
    ...options,
    verifyToolDisk: async () => {
      throw Error("missing cache");
    },
  });
  await expect(missing.reconcile(spec)).rejects.toThrow("missing cache");
  expect(count(native, "import")).toBe(0);
  const driver = new HyperVLocalDriver({
    ...options,
    verifyToolDisk: async (digest) => {
      expect(digest).toBe(toolDisk.digest);
    },
  });
  // The native double creates the VM but supplies no readback for the requested child.
  expect(await driver.reconcile(spec)).toMatchObject({
    presence: "unknown",
    reason: "configuration_not_confirmed",
  });
  expect(count(native, "start")).toBe(0);
  expect((await driver.inspect(identity)).vm?.id).toBe(vm(native).id);
  expect(await driver.destroy(cleanup)).toMatchObject({
    presence: "absent",
    inventoryComplete: true,
  });
});
it("keeps the retained project binding separate from VM storage and carries disposition through normal cleanup", async () => {
  const { options, native } = await fixture();
  const volumeId = randomUUID();
  const retained = {
    kind: "local" as const,
    path: "E:\\Private\\Old-work",
    revisionId: randomUUID(),
    backingId: "b".repeat(64),
  };
  const current = {
    ...retained,
    path: options.workRoot,
    revisionId: randomUUID(),
    backingId: "a".repeat(64),
  };
  const desired: HyperVRequest = {
    ...request(),
    engineStorage: { ...current, requiredMiB: 1 },
    project: {
      disk: {
        id: randomUUID(),
        consumerId: randomUUID(),
        base: {
          kind: "hyperv-vhdx",
          version: "sha256:" + "d".repeat(64),
          volumeId,
        },
        source: "saved",
        disposition: "save",
      },
      storage: retained,
    },
  };
  const driver = new HyperVLocalDriver({
    ...options,
    storageAt: async (path) => (path === retained.path ? retained : current),
    requireStorageCapacity: async () => {},
    verifyToolDisk: async (digest) => {
      expect(digest).toBe(desired.project?.disk.base.version);
    },
  });
  expect(await driver.reconcile(desired)).toMatchObject({
    presence: "present",
    vm: { projectVolumeId: volumeId, state: "running" },
  });
  expect(
    native.calls.find(({ command }) => command.action === "configure")?.command
      .spec?.project?.storage,
  ).toEqual(retained);
  expect(await driver.stop(cleanup, "save")).toMatchObject({
    presence: "present",
    vm: { state: "stopped" },
  });
  expect(await driver.destroy(cleanup, undefined, "save")).toMatchObject({
    presence: "absent",
  });
  expect(
    native.calls
      .filter(({ command }) => ["stop", "remove"].includes(command.action))
      .map(({ command }) => command.projectDisposition),
  ).toEqual(["save", "save"]);
});

it("confirms absence after a synchronous pre-import rollback", async () => {
  const { options, native } = await fixture();
  const driver = new HyperVLocalDriver({
    ...options,
    run: async (cmd, timeout) =>
      cmd.action === "import"
        ? { failedBeforeRegistration: true }
        : native.run(cmd, timeout),
  });
  expect(await driver.reconcile(request())).toMatchObject({
    presence: "absent",
    inventoryComplete: true,
  });
  expect(await driver.inspect(identity)).toMatchObject({ presence: "absent" });
});

it("reclaims a proven abandoned preparation and recovers a lost cleanup reply", async () => {
  const { options, native } = await fixture();
  let phase: "new" | "abandoned" | "removed" = "new";
  let removals = 0;
  const runtime = {
    ...options,
    run: async (cmd: HyperVNativeCommand, timeout: number) => {
      if (cmd.action === "import") {
        phase = "abandoned";
        throw Error("process interrupted before registration");
      }
      if (cmd.action === "inspect" && phase === "abandoned") {
        return {
          presence: "unknown",
          inventoryComplete: true,
          directoryPresent: true,
          reason: "import_preparation_abandoned",
        };
      }
      if (cmd.action === "remove") {
        expect(cmd.orphanedFilesOnly).toBe(true);
        expect(cmd.vmId).toBeNull();
        removals++;
        phase = "removed";
        throw Error("reply lost after deleting staging");
      }
      if (phase === "removed" && cmd.action === "inspect")
        expect(cmd.verifyOwnedAbsence).toBe(true);
      return native.run(cmd, timeout);
    },
  };
  const driver = new HyperVLocalDriver(runtime);
  expect((await driver.reconcile(request())).presence).toBe("unknown");
  expect((await driver.stop(cleanup)).reason).toBe("cleanup_outcome_unknown");
  expect(await new HyperVLocalDriver(runtime).stop(cleanup)).toMatchObject({
    presence: "absent",
  });
  expect(removals).toBe(1);
});

it("prepares only an owned Windows clone before start and keeps its credential path stable across control changes", async () => {
  const f = await fixture();
  const spec = request();
  spec.template.parentDisks = ["E:\\Templates\\OS.vhdx"];
  const driver = new HyperVLocalDriver({
    ...f.options,
    windowsFirstBoot: true,
  });
  await driver.reconcile(spec);
  const configure = f.native.calls.find(
    ({ command }) => command.action === "configure",
  )!.command;
  expect(configure.windowsFirstBoot).toBe(true);
  expect(count(f.native, "start")).toBe(0);
  const path = windowsAllocationCredential(f.options.workRoot, identity);
  expect(path).toBe(win32.join(configure.directory, ".hitchlet-guest.xml"));
  expect(windowsAllocationCredential(f.options.workRoot, cleanup)).toBe(path);
  expect(
    windowsAllocationCredential(f.options.workRoot, {
      ...identity,
      generation: 2,
    }),
  ).not.toBe(path);
  expect(
    windowsAllocationCredential(f.options.workRoot, {
      ...identity,
      allocationId: "other",
    }),
  ).not.toBe(path);
  vm(f.native).templateParentsVerified = true;
  await driver.reconcile(spec);
  expect(count(f.native, "start")).toBe(1);
  expect(count(f.native, "import")).toBe(1);
  expect((await driver.destroy(cleanup)).presence).toBe("absent");
  await driver.reconcile({
    ...request("linux"),
    identity: { ...identity, allocationId: "linux-allocation" },
  });
  expect(f.native.calls.at(-1)?.command.windowsFirstBoot).toBeUndefined();
});

it("keeps imported placeholders stopped until every template parent is visible and still reclaims the VM", async () => {
  const f = await fixture();
  const spec = request();
  spec.template.parentDisks = [
    "E:\\Templates\\OS.vhdx",
    "E:\\Templates\\Workspace.vhdx",
  ];
  const got = await withCommandDeadline(Date.now() + 60_000, () =>
    f.driver.reconcile(spec),
  );
  expect(
    f.native.calls.find(({ command }) => command.action === "configure")
      ?.timeout,
  ).toBeGreaterThan(15_000);
  expect(got.reason).toBe("configuration_not_confirmed");
  expect(count(f.native, "start")).toBe(0);
  const clone = vm(f.native);
  clone.templateParentsVerified = true;
  expect((await f.driver.reconcile(spec)).vm?.id).toBe(clone.id);
  clone.templateParentsVerified = false;
  expect((await f.driver.inspect(identity)).reason).toBe(
    "template_parent_chain_unconfirmed",
  );
  expect((await f.driver.destroy(cleanup)).presence).toBe("absent");
  expect(count(f.native, "import")).toBe(1);
});

it("serializes one allocation and recovers the same native ID across driver restart", async () => {
  const f = await fixture();
  const [a, b] = await Promise.all([
    f.driver.reconcile(request()),
    f.driver.reconcile(request()),
  ]);
  expect(a.vm!.id).toBe(b.vm!.id);
  const again = await new HyperVLocalDriver(f.options).reconcile(request());
  expect(again.vm!.id).toBe(a.vm!.id);
  expect(count(f.native, "import")).toBe(1);
  expect(count(f.native, "configure")).toBe(1);
});
it("recovers a completed import whose reply was lost without issuing another import", async () => {
  const f = await fixture();
  f.native.loseImportReply = true;
  expect(await f.driver.reconcile(request())).toMatchObject({
    presence: "unknown",
    reason: "import_outcome_unknown",
  });
  const got = await new HyperVLocalDriver(f.options).reconcile(request());
  expect(got.presence).toBe("present");
  expect(count(f.native, "import")).toBe(1);
});
it("keeps an unobserved timed-out import unknown through retry and cleanup", async () => {
  const f = await fixture();
  f.native.importNeverObserved = true;
  await f.driver.reconcile(request());
  const restarted = new HyperVLocalDriver(f.options);
  expect(await restarted.reconcile(request())).toMatchObject({
    presence: "unknown",
    reason: "import_outcome_unknown",
  });
  expect(await restarted.destroy(cleanup)).toMatchObject({
    presence: "unknown",
    reason: "import_outcome_unknown",
  });
  expect(count(f.native, "import")).toBe(1);
  expect(count(f.native, "remove")).toBe(0);
});
it("requires removal of both the exact VM and owned disk tree before returning absent", async () => {
  const f = await fixture();
  await f.driver.reconcile(request());
  const originalId = vm(f.native).id;
  expect(await f.driver.destroy(cleanup, originalId)).toMatchObject({
    presence: "unknown",
    reason: "native_vm_still_present",
  });
  expect(count(f.native, "stop")).toBe(0);
  expect(count(f.native, "remove")).toBe(0);
  f.native.leaveFiles = true;
  expect(await f.driver.destroy(cleanup)).toMatchObject({
    presence: "unknown",
    reason: "owned_resource_or_files_remain",
  });
  expect(await f.driver.inspect(cleanup, originalId)).toMatchObject({
    presence: "unknown",
  });
  f.native.leaveFiles = false;
  const restarted = new HyperVLocalDriver(f.options);
  expect(await restarted.destroy(cleanup, originalId)).toMatchObject({
    presence: "absent",
    inventoryComplete: true,
  });
  expect(await restarted.inspect(cleanup, originalId)).toMatchObject({
    presence: "absent",
    absentVmId: originalId,
    inventoryComplete: true,
  });
  expect(
    await restarted.inspect(cleanup, "33333333-3333-4333-8333-333333333333"),
  ).toMatchObject({
    presence: "unknown",
    reason: "native_vm_id_changed",
  });
  const before = count(f.native, "remove");
  expect(await restarted.destroy(cleanup)).toMatchObject({
    presence: "absent",
  });
  expect(count(f.native, "remove")).toBe(before);
  await expect(restarted.reconcile(request())).rejects.toThrow(/stale control/);
  expect(count(f.native, "import")).toBe(1);
});
it.each(["owner", "id", "disk"])(
  "does not stop or delete a resource whose %s binding changed",
  async (field) => {
    const f = await fixture();
    await f.driver.reconcile(request());
    const value = vm(f.native);
    if (field === "owner") value.owner = "foreign-owner";
    else if (field === "id") value.id = "33333333-3333-4333-8333-333333333333";
    else value.diskPaths = ["E:\\OtherOwner\\file.vhdx"];
    expect(await f.driver.destroy(cleanup)).toMatchObject({
      presence: "unknown",
      reason: "native_owner_mismatch",
    });
    expect(count(f.native, "stop")).toBe(0);
    expect(count(f.native, "remove")).toBe(0);
  },
);
it("refuses a changed frozen spec and stale commands but keeps higher-version cleanup available", async () => {
  const f = await fixture();
  await f.driver.reconcile(request());
  await expect(
    f.driver.reconcile({
      ...request(),
      resources: { cpus: 8, memoryMiB: 4096 },
    }),
  ).rejects.toThrow(/specification changed/);
  expect(await f.driver.stop({ ...cleanup, controlVersion: 3 })).toMatchObject({
    presence: "present",
    vm: { state: "stopped" },
  });
  await expect(f.driver.reconcile(request())).rejects.toThrow(/stale control/);
  expect(
    await f.driver.destroy({ ...cleanup, controlVersion: 3 }),
  ).toMatchObject({ presence: "absent" });
});
it("keeps incomplete inventory and an unavailable backend from becoming creation permission", async () => {
  const f = await fixture();
  f.native.incomplete = true;
  expect((await f.driver.reconcile(request())).presence).toBe("unknown");
  expect(count(f.native, "import")).toBe(0);
  f.native.incomplete = false;
  f.native.unavailable = true;
  expect((await f.driver.reconcile(request())).presence).toBe("unknown");
  expect(count(f.native, "import")).toBe(0);
});
it("does not reconfigure a running VM whose readback differs from the frozen request", async () => {
  const f = await fixture();
  await f.driver.reconcile(request());
  vm(f.native).cpus = 2;
  expect(await f.driver.reconcile(request())).toMatchObject({
    presence: "unknown",
    reason: "running_configuration_mismatch",
  });
  expect(count(f.native, "configure")).toBe(1);
});
it("does not let a slow import delay cleanup for a different allocation", async () => {
  const f = await fixture();
  await f.driver.reconcile(request());
  let started!: () => void, finish!: () => void;
  const begun = new Promise<void>((r) => (started = r));
  const hold = new Promise<void>((r) => (finish = r));
  f.native.onImport = async () => {
    started();
    await hold;
  };
  const other = {
    ...request(),
    identity: { ...identity, allocationId: "allocation-2" },
  };
  const pending = f.driver.reconcile(other);
  await begun;
  expect(await f.driver.destroy(cleanup)).toMatchObject({ presence: "absent" });
  finish();
  await pending;
});
it("caps native calls by the existing command deadline", async () => {
  const f = await fixture();
  await withCommandDeadline(Date.now() + 500, () =>
    f.driver.reconcile(request()),
  );
  expect(f.native.calls.every((c) => c.timeout > 0 && c.timeout <= 500)).toBe(
    true,
  );
});
it("gives a large template import the remaining provisioning budget", async () => {
  const f = await fixture();
  const provisionBudget = 300_000;
  await withCommandDeadline(Date.now() + provisionBudget, () =>
    f.driver.reconcile(request()),
  );
  const imported = f.native.calls.find(
    ({ command }) => command.action === "import",
  );
  expect(imported?.timeout).toBeGreaterThan(240_000);
  expect(imported?.timeout).toBeLessThanOrEqual(provisionBudget);
  const probes = f.native.calls.filter(
    ({ command }) => command.action === "inspect",
  );
  expect(probes.length).toBeGreaterThan(0);
  expect(probes.every(({ timeout }) => timeout <= 15_000)).toBe(true);
});
it("rejects unsupported guest architecture or non-dedicated host roots before any native command", async () => {
  const f = await fixture();
  expect(() =>
    f.driver.reconcile({
      ...request(),
      template: { ...request().template, architecture: "arm64" },
    }),
  ).toThrow();
  expect(
    () => new HyperVLocalDriver({ ...f.options, workRoot: "E:\\" }),
  ).toThrow(/dedicated/);
  expect(
    () =>
      new HyperVLocalDriver({ ...f.options, workRoot: "\\\\server\\share" }),
  ).toThrow();
  expect(f.native.calls).toHaveLength(0);
});

it("keeps unreadable existing inventory unknown and never turns it into deletion permission", async () => {
  const f = await fixture();
  await f.driver.reconcile(request());
  f.native.incomplete = true;
  expect(await f.driver.destroy(cleanup)).toMatchObject({
    presence: "unknown",
    inventoryComplete: false,
  });
  expect(count(f.native, "remove")).toBe(0);
  expect(count(f.native, "stop")).toBe(0);
});

function publicKey(seed: number) {
  const name = Buffer.from("ssh-ed25519");
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    name,
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, seed),
  ]);
  return "ssh-ed25519 " + blob.toString("base64");
}
it("persists only a tenant project owner through the Linux NoCloud driver and rejects substitution", async () => {
  const f = await fixture();
  const clientPublicKey = publicKey(1);
  const linuxProjectOwner = "a".repeat(64);
  const spec = {
    ...request("linux"),
    linuxProjectOwner,
    linuxBootstrap: {
      account: "workspace",
      nonce: "bootstrap-nonce-0123456789",
      clientPublicKey,
      clientPublicKeyFingerprint: hyperVPublicKeyFingerprint(clientPublicKey),
    },
  };
  await expect(
    f.driver.reconcile({ ...request("linux"), linuxProjectOwner }),
  ).rejects.toThrow("project owner");
  await expect(
    f.driver.reconcile({
      ...spec,
      identity: { ...identity, purpose: "validation" },
    }),
  ).rejects.toThrow("project owner");
  expect(count(f.native, "import")).toBe(0);
  const first = await f.driver.reconcile(spec);
  expect(first.vm?.linuxHostPublicKey).toBe(publicKey(2));
  expect(
    f.native.calls.find((c) => c.command.action === "import")?.command.spec
      ?.linuxProjectOwner,
  ).toBe(linuxProjectOwner);
  const restored = new HyperVLocalDriver(f.options);
  await expect(
    restored.reconcile({ ...spec, linuxProjectOwner: "b".repeat(64) }),
  ).rejects.toThrow("specification changed");
  expect((await restored.reconcile(spec)).vm?.id).toBe(first.vm?.id);
  expect(count(f.native, "start")).toBe(1);
  expect((await restored.destroy(cleanup)).presence).toBe("absent");
});

it("binds the Linux seed before start and recovers the same host key without PowerShell Direct", async () => {
  const f = await fixture();
  const clientPublicKey = publicKey(1);
  const linuxBootstrap = {
    account: "workspace",
    nonce: "bootstrap-nonce-0123456789",
    clientPublicKey,
    clientPublicKeyFingerprint: hyperVPublicKeyFingerprint(clientPublicKey),
  };
  const spec = { ...request("linux"), linuxBootstrap };
  const created = await f.driver.reconcile(spec);
  expect(created.vm?.linuxHostPublicKey).toBe(publicKey(2));
  const input = {
    ...linuxBootstrap,
    identity,
    vmId: created.vm!.id,
    guestOs: "linux",
    architecture: "amd64",
  };
  expect(
    (await f.driver.bootstrapApply({ ...input, account: "other" }))
      .bootstrapStatus,
  ).not.toBe("applied");
  const applied = await f.driver.bootstrapApply(input);
  expect(applied.bootstrapReceipt?.hostKeyFingerprint).toBe(
    hyperVPublicKeyFingerprint(publicKey(2)),
  );
  const restarted = new HyperVLocalDriver(f.options);
  expect((await restarted.bootstrapApply(input)).bootstrapReceipt).toEqual(
    applied.bootstrapReceipt,
  );
  expect(count(f.native, "configure")).toBe(1);
  expect(count(f.native, "start")).toBe(1);
  expect((await restarted.destroy(cleanup)).presence).toBe("absent");
});

async function bootstrapFixture(toolDisk?: HyperVRequest["toolDisk"]) {
  const f = await fixture();
  const options = {
    ...f.options,
    verifyToolDisk: async (digest: string) => {
      expect(digest).toBe(toolDisk?.digest);
    },
  };
  await new HyperVLocalDriver(options).reconcile({
    ...request(),
    ...(toolDisk ? { toolDisk } : {}),
  });
  const key = publicKey(1),
    host = publicKey(2);
  const input: HyperVGuestBootstrapRequest = {
    identity,
    vmId: vm(f.native).id,
    nonce: "bootstrap-nonce-0123456789",
    account: "workspace",
    guestOs: "windows",
    architecture: "amd64",
    clientPublicKey: key,
    clientPublicKeyFingerprint: hyperVPublicKeyFingerprint(key),
    ...(toolDisk ? { toolDisk } : {}),
  };
  let stored: HyperVGuestBootstrapReceipt | undefined;
  let applies = 0;
  let loseReply = false;
  let inspectUnknown = false;
  let rewrite = (r: HyperVGuestBootstrapReceipt) => r;
  const guest = {
    inspect: async () =>
      inspectUnknown
        ? { status: "unknown", reason: "transport_unavailable" }
        : (stored ?? { status: "not_applied" }),
    apply: async (req: HyperVGuestBootstrapRequest) => {
      applies++;
      const manifests = await readdir(f.options.manifestDirectory);
      const saved = JSON.parse(
        await readFile(
          join(f.options.manifestDirectory, manifests[0]!),
          "utf8",
        ),
      );
      expect(saved.bootstrapRequest).toEqual(req);
      expect(saved.bootstrapState).toBe("pending");
      const { clientPublicKey: _, ...fields } = req;
      stored = rewrite({
        ...fields,
        status: "applied",
        hostPublicKey: host,
        hostKeyFingerprint: hyperVPublicKeyFingerprint(host),
        observedAt: new Date().toISOString(),
      });
      if (loseReply) {
        loseReply = false;
        throw Error("reply lost");
      }
      return stored;
    },
  };
  const driver = new HyperVLocalDriver({ ...options, guestBootstrap: guest });
  return {
    ...f,
    options,
    input,
    driver,
    guest,
    get applies() {
      return applies;
    },
    lose() {
      loseReply = true;
    },
    unknown() {
      inspectUnknown = true;
    },
    rewrite(fn: typeof rewrite) {
      rewrite = fn;
    },
  };
}
it("does not invent guest initialization when no template channel exists", async () => {
  const f = await bootstrapFixture();
  const without = new HyperVLocalDriver(f.options);
  expect(await without.bootstrapApply(f.input)).toMatchObject({
    presence: "present",
    bootstrapStatus: "not_implemented",
  });
  expect(f.applies).toBe(0);
});

it("checks an old receipt read-only and repairs only the original guest on bootstrap replay", async () => {
  const toolDisk = {
    digest: "sha256:" + "a".repeat(64),
    mode: "read_only" as const,
  };
  const f = await bootstrapFixture(toolDisk);
  const receipt = (await f.driver.bootstrapApply(f.input)).bootstrapReceipt!;
  let mounted = false;
  let replacedKey = true;
  let repairs = 0;
  const recovery = new HyperVLocalDriver({
    ...f.options,
    guestBootstrap: {
      inspect: async () =>
        mounted ? receipt : { status: "unknown", reason: "volume unavailable" },
      apply: async (_req, _deadline, pin) => {
        expect(pin).toBe(receipt.hostKeyFingerprint);
        repairs++;
        if (replacedKey) {
          const key = publicKey(9);
          return {
            ...receipt,
            hostPublicKey: key,
            hostKeyFingerprint: hyperVPublicKeyFingerprint(key),
          };
        }
        mounted = true;
        return receipt;
      },
    },
  });
  expect((await recovery.inspect(identity)).reason).toBe(
    "guest_tool_volume_unconfirmed",
  );
  expect(repairs).toBe(0);
  expect(await recovery.bootstrapApply(f.input)).not.toHaveProperty(
    "bootstrapReceipt",
  );
  replacedKey = false;
  expect((await recovery.bootstrapApply(f.input)).bootstrapReceipt).toEqual(
    receipt,
  );
  expect((await recovery.inspect(identity)).bootstrapReceipt).toEqual(receipt);
  expect(count(f.native, "import")).toBe(1);
});

it("waits for the existing guest channel on restart before acknowledging its tool volume", async () => {
  const f = await bootstrapFixture({
    digest: "sha256:" + "c".repeat(64),
    mode: "read_only",
  });
  const receipt = (await f.driver.bootstrapApply(f.input)).bootstrapReceipt!;
  let attempts = 0;
  const cold = new HyperVLocalDriver({
    ...f.options,
    guestBootstrap: {
      inspect: async () => receipt,
      apply: async (req, _deadline, pin) => {
        expect(req.vmId).toBe(f.input.vmId);
        expect(pin).toBe(receipt.hostKeyFingerprint);
        if (++attempts === 1) throw Error("PowerShell Direct is starting");
        return receipt;
      },
    },
  });
  const result = await withCommandDeadline(Date.now() + 4_000, () =>
    cold.power(identity, receipt.vmId, "restart"),
  );
  expect(result).toMatchObject({
    vm: { id: receipt.vmId, state: "running" },
    bootstrapReceipt: receipt,
  });
  expect(attempts).toBe(2);
  expect(count(f.native, "import")).toBe(1);
  expect(count(f.native, "shutdown")).toBe(1);
});
it("persists public bootstrap intent before apply and recovers lost reply via same VM/nonce readback", async () => {
  const f = await bootstrapFixture();
  f.lose();
  expect(await f.driver.bootstrapApply(f.input)).toMatchObject({
    presence: "present",
    bootstrapStatus: "unknown",
  });
  expect(f.applies).toBe(1);
  const restarted = new HyperVLocalDriver({
    ...f.options,
    guestBootstrap: f.guest,
  });
  expect(await restarted.bootstrapApply(f.input)).toMatchObject({
    bootstrapStatus: "applied",
    bootstrapReceipt: { nonce: f.input.nonce, vmId: f.input.vmId },
  });
  expect(f.applies).toBe(1);
  expect(count(f.native, "import")).toBe(1);
  await restarted.bootstrapApply(f.input);
  expect(f.applies).toBe(1);
});
it("does not repeat guest mutations when initialization observation is unknown", async () => {
  const f = await bootstrapFixture();
  f.unknown();
  expect(await f.driver.bootstrapApply(f.input)).toMatchObject({
    bootstrapStatus: "unknown",
  });
  expect(f.applies).toBe(0);
});
it("reports the failed bootstrap phase without exposing channel diagnostics and recovers the original intent", async () => {
  const f = await bootstrapFixture();
  const failing = new HyperVLocalDriver({
    ...f.options,
    guestBootstrap: {
      ...f.guest,
      inspect: async () => {
        throw Error("private credential diagnostic");
      },
    },
  });
  const result = await failing.bootstrapApply(f.input);
  expect(result).toMatchObject({
    presence: "present",
    bootstrapStatus: "unknown",
    reason: "guest_bootstrap_inspect_unclassified",
  });
  expect(JSON.stringify(result)).not.toContain("private credential diagnostic");
  expect(f.applies).toBe(0);
  const recovered = await f.driver.bootstrapApply(f.input);
  expect(recovered.bootstrapStatus).toBe("applied");
  expect(recovered.reason).toBeUndefined();
  expect(f.applies).toBe(1);
  expect(count(f.native, "import")).toBe(1);
});
it.each([
  "vmId",
  "nonce",
  "clientPublicKeyFingerprint",
  "hostKeyFingerprint",
] as const)(
  "does not accept mismatched bootstrap receipt %s",
  async (field) => {
    const f = await bootstrapFixture();
    f.rewrite((r) => ({
      ...r,
      [field]:
        field === "vmId"
          ? "00000000-0000-4000-8000-000000009999"
          : field === "nonce"
            ? "different-nonce-0123456789"
            : "SHA256:" + "A".repeat(43),
    }));
    expect(await f.driver.bootstrapApply(f.input)).toMatchObject({
      bootstrapStatus: "unknown",
    });
    expect(await f.driver.inspect(identity)).not.toHaveProperty(
      "bootstrapReceipt",
    );
  },
);
it("rejects changed frozen public material and guest environment without altering the clone", async () => {
  const f = await bootstrapFixture();
  await f.driver.bootstrapApply(f.input);
  await expect(
    f.driver.bootstrapApply({ ...f.input, account: "other" }),
  ).rejects.toThrow("request changed");
  await expect(
    f.driver.bootstrapApply({ ...f.input, guestOs: "linux" }),
  ).rejects.toThrow("frozen environment");
  expect(f.applies).toBe(1);
  await f.driver.destroy(cleanup);
  await expect(f.driver.bootstrapApply(f.input)).rejects.toThrow(
    "stale control version",
  );
  expect(f.applies).toBe(1);
});

const consoleRequest = (
  action: import("@hitchlet/contracts").ConsoleAction,
) => ({
  identity,
  commandId: "5a0f42b6-94d1-462c-953a-e8cc1622981c",
  expiresAt: new Date(Date.now() + 60000).toISOString(),
  action,
});
it("console returns a frame only on the exact initialized running Windows allocation", async () => {
  const f = await bootstrapFixture();
  await f.driver.bootstrapApply(f.input);
  const result = await f.driver.console(
    consoleRequest({ kind: "frame", width: 16, height: 16 }),
  );
  expect(result).toMatchObject({
    status: "captured",
    account: "workspace",
    identity,
    frame: { width: 16, height: 16 },
  });
  expect(count(f.native, "import")).toBe(1);
  expect(f.applies).toBe(1);
  f.native.consoleBadFrame = true;
  await expect(
    f.driver.console(consoleRequest({ kind: "frame", width: 16, height: 16 })),
  ).rejects.toThrow("Console read unavailable");
});
it("console input persists before mutation and never replays after a lost reply or restart", async () => {
  const f = await bootstrapFixture();
  await f.driver.bootstrapApply(f.input);
  const request = consoleRequest({
    kind: "text",
    text: "synthetic-private-text-not-a-credential",
  });
  f.native.consoleLost = true;
  expect((await f.driver.console(request)).status).toBe("unknown");
  const commands = count(f.native, "console");
  const restarted = new HyperVLocalDriver({
    ...f.options,
    guestBootstrap: f.guest,
  });
  f.native.consoleLost = false;
  expect((await restarted.console(request)).status).toBe("unknown");
  expect(count(f.native, "console")).toBe(commands);
  await expect(
    restarted.console({ ...request, action: { kind: "key", keyCode: 13 } }),
  ).rejects.toThrow("ID reused");
  const manifestFiles = await readdir(f.options.manifestDirectory);
  const manifest = await readFile(
    join(f.options.manifestDirectory, manifestFiles[0]!),
    "utf8",
  );
  expect(manifest).not.toContain("synthetic-private-text-not-a-credential");
});
it("console completed input is idempotent and cleanup invalidates further access", async () => {
  const f = await bootstrapFixture();
  await f.driver.bootstrapApply(f.input);
  const r = consoleRequest({ kind: "key", keyCode: 13 });
  expect((await f.driver.console(r)).status).toBe("completed");
  expect((await f.driver.console(r)).status).toBe("completed");
  expect(count(f.native, "console")).toBe(1);
  await f.driver.destroy(cleanup);
  await expect(f.driver.console(r)).rejects.toThrow("stale control version");
});
it("console rejects missing bootstrap, expired lease, changed owner and replaced VM before input", async () => {
  const f = await bootstrapFixture();
  const r = consoleRequest({ kind: "key", keyCode: 13 });
  await expect(f.driver.console(r)).rejects.toThrow("not accessible");
  await f.driver.bootstrapApply(f.input);
  await expect(
    f.driver.console({ ...r, expiresAt: new Date(0).toISOString() }),
  ).rejects.toThrow("not accessible");
  await expect(
    f.driver.console({ ...r, identity: { ...identity, operationId: "other" } }),
  ).rejects.toThrow("not accessible");
  await expect(
    f.driver.console({ ...r, identity: { ...identity, generation: 2 } }),
  ).rejects.toThrow();
  vm(f.native).id = "00000000-0000-4000-8000-000000009991";
  await expect(f.driver.console(r)).rejects.toThrow("not accessible");
  expect(count(f.native, "console")).toBe(0);
});

it("console input shares allocation ordering with cleanup and cannot run after deletion", async () => {
  const f = await bootstrapFixture();
  await f.driver.bootstrapApply(f.input);
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    wait = new Promise<void>((r) => (finish = r));
  const original = f.options.run!;
  const driver = new HyperVLocalDriver({
    ...f.options,
    guestBootstrap: f.guest,
    run: async (command, timeout) => {
      if (command.action === "console") {
        entered();
        await wait;
      }
      return original(command, timeout);
    },
  });
  const input = driver.console(consoleRequest({ kind: "key", keyCode: 13 }));
  await started;
  const removal = driver.destroy(cleanup);
  await Promise.resolve();
  expect(count(f.native, "remove")).toBe(0);
  finish();
  expect((await input).status).toBe("completed");
  await removal;
  expect(count(f.native, "remove")).toBe(1);
  await expect(
    driver.console({
      ...consoleRequest({ kind: "key", keyCode: 13 }),
      identity: cleanup,
    }),
  ).rejects.toThrow("not accessible");
});
it("keeps the Linux VMMS configuration path short while retaining full allocation ownership", async (context) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-linux-vm-")),
  );
  roots.push(root);
  const harness = String.raw`
. $env:FIXTURE_NOCLOUD
$directory=Join-Path $env:FIXTURE_ROOT ('a'*64)
$null=New-Item -ItemType Directory -Path $directory
$source=Join-Path $env:FIXTURE_ROOT 'source.vhdx'
[IO.File]::WriteAllText($source,'source')
$r=[pscustomobject]@{owner='hitchlet/v1/full-owner';vmId=$null;spec=@{switchName='isolated';resources=@{memoryMiB=2048}}}
function New-VM($Name,$Generation,$Path,$VHDPath,$SwitchName,$MemoryStartupBytes){
  $config=Join-Path (Join-Path $Path $Name) 'Virtual Machines'
  $length=135+($config.Length-$directory.Length)+1+41
  if($length -ge 260){throw 'VMMS configuration path exceeds MAX_PATH'}
  [pscustomobject]@{Id=[Guid]::NewGuid();Name=$Name;Disk=$VHDPath;Owner=$null}
}
function Write-Marker($Phase,$Id){}
function Set-VM($VM,$Notes,$AutomaticStartAction,$AutomaticCheckpointsEnabled,$SnapshotFileLocation,$SmartPagingFilePath){$VM.Owner=$Notes}
$vm=New-LinuxVm $source
if($vm.Owner -ne $r.owner -or $r.vmId -ne $vm.Id -or $vm.Disk -ne (Join-Path $directory 'root.vhdx')){throw 'wrong owner'}
`;
  const result = spawnSync(
    windowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-Command", harness],
    {
      env: {
        ...process.env,
        FIXTURE_ROOT: root,
        FIXTURE_NOCLOUD: fileURLToPath(
          new URL("../src/drivers/hyperv-nocloud.ps1", import.meta.url),
        ),
      },
      encoding: "utf8",
      timeout: 10000,
    },
  );
  if (result.error && "code" in result.error && result.error.code === "ENOENT")
    context.skip();
  expect(result.status, result.stderr).toBe(0);
});

it("the shipped PowerShell native dispatcher admits console before any VM lookup", async () => {
  const source = await readFile(
    new URL("../src/drivers/hyperv-local.ps1", import.meta.url),
    "utf8",
  );
  const gate = source.match(
    /if\(\$r\.action -notin @\(([^)]+)\)\)\{throw 'hyperv_action_unsupported'\}/,
  );
  expect(gate).not.toBeNull();
  expect(gate![1]!.match(/'[^']+'/g)).toContain("'console'");
  expect(source.indexOf("if($r.action -eq 'console')")).toBeGreaterThan(
    source.indexOf("function Get-OwnedVm"),
  );
  expect(source).not.toMatch(
    /New-LocalUser|Set-LocalUser|AutoAdminLogon|Enable-NetFirewall|Set-ExecutionPolicy/,
  );
});

it.for([
  ["Read", true],
  ["Change", false],
  ["Full", false],
  ["wrong_path", false],
  ["missing", false],
] as const)(
  "checks the actual SMB share path and permissions for %s while retaining Hyper-V facts",
  ([policy, expected], context) => {
    const program = fileURLToPath(
      new URL("../src/drivers/hyperv-local.ps1", import.meta.url),
    );
    const harness = String.raw`
function Get-VM {}
function Get-CimInstance { [pscustomobject]@{NumberOfLogicalProcessors=4;TotalPhysicalMemory=8GB} }
function Get-Module { param($Name,[switch]$ListAvailable); [pscustomobject]@{Version=[version]'2.0'} }
function Get-SmbShare { param($Name); if ($env:FIXTURE_POLICY -eq 'missing') {throw 'missing'}
  $path = if ($env:FIXTURE_POLICY -eq 'wrong_path') {'E:\unrelated'} else {'E:\state\tool-disks'}
  [pscustomobject]@{Path=$path;Name=$Name}
}
function Get-SmbShareAccess { param($Name); [pscustomobject]@{AccessControlType='Allow';AccessRight=$env:FIXTURE_POLICY} }
& $env:FIXTURE_HYPERV
`;
    const result = spawnSync(
      windowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-Command", harness],
      {
        input: JSON.stringify({
          action: "facts",
          toolCache: "E:\\state\\tool-disks",
        }),
        env: {
          ...process.env,
          FIXTURE_POLICY: String(policy),
          FIXTURE_HYPERV: program,
        },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    if (
      result.error &&
      "code" in result.error &&
      result.error.code === "ENOENT"
    )
      context.skip();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.replace(/^\uFEFF/u, ""))).toMatchObject({
      available: true,
      readOnlyToolShare: expected,
    });
  },
);

it("executes the native template import, interrupted slot swap, verified startup and return with controlled Hyper-V cmdlets", async (context) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-hyperv-template-")),
  );
  roots.push(root);
  const fixture = fileURLToPath(
    new URL("./fixtures/hyperv-template-lifecycle.ps1", import.meta.url),
  );
  const result = spawnSync(
    windowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-File", fixture, "-TestRoot", root],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (result.error && "code" in result.error && result.error.code === "ENOENT")
    context.skip();
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("Native template lifecycle verified");
}, 40_000);

it("normalizes native RGB565 thumbnails with an optional verified length prefix", (context) => {
  const fixture = fileURLToPath(
    new URL("./fixtures/hyperv-thumbnail.ps1", import.meta.url),
  );
  const result = spawnSync(
    windowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-File", fixture],
    { encoding: "utf8", timeout: 10000 },
  );
  if (result.error && "code" in result.error && result.error.code === "ENOENT")
    context.skip();
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

async function interactiveFixture() {
  const f = await bootstrapFixture();
  await f.driver.bootstrapApply(f.input);
  let applied = false,
    applies = 0,
    lose = false,
    marker = true;
  const guest = {
    inspect: async (
      r: import("@hitchlet/contracts/internal").HyperVGuestInteractiveRequest,
    ) => ({ ...r, status: applied && marker ? "applied" : "not_applied" }),
    apply: async () => {
      applies++;
      applied = true;
      if (lose) {
        lose = false;
        throw Error("reply lost");
      }
    },
  };
  const options = {
    ...f.options,
    guestBootstrap: f.guest,
    guestInteractive: guest,
  };
  const password = "Aa1!" + "random-fixture-material-".repeat(2);
  const input = {
    identity,
    nonce: randomUUID(),
    passwordHash: createHash("sha256").update(password).digest("hex"),
    password,
    mode: "prepare" as const,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  return {
    ...f,
    input,
    driver: new HyperVLocalDriver(options),
    restart: () => new HyperVLocalDriver(options),
    get applies() {
      return applies;
    },
    lose: () => (lose = true),
    removeMarker: () => (marker = false),
  };
}
it("interactive lost apply reply is recovered from marker across restart without resetting twice", async () => {
  const f = await interactiveFixture();
  f.lose();
  expect((await f.driver.consoleCredentials(f.input)).status).toBe("unknown");
  const { password: _, ...read } = f.input;
  expect(
    (await f.restart().consoleCredentials({ ...read, mode: "inspect" })).status,
  ).toBe("applied");
  expect(f.applies).toBe(1);
  expect((await f.restart().consoleCredentials(f.input)).status).toBe(
    "applied",
  );
  expect(f.applies).toBe(1);
  const manifest = await readFile(
    join(
      f.options.manifestDirectory,
      (await readdir(f.options.manifestDirectory))[0]!,
    ),
    "utf8",
  );
  expect(manifest).not.toContain(f.input.password);
});
it("an attempted interactive command never re-applies when marker is absent or the request changes", async () => {
  const f = await interactiveFixture();
  await f.driver.consoleCredentials(f.input);
  f.removeMarker();
  expect((await f.restart().consoleCredentials(f.input)).status).toBe(
    "unknown",
  );
  expect(f.applies).toBe(1);
  await expect(
    f.driver.consoleCredentials({ ...f.input, nonce: randomUUID() }),
  ).rejects.toThrow("intent changed");
  expect(f.applies).toBe(1);
});
it("interactive inspection is non-mutating and expired, foreign, changed or destroyed clones reject", async () => {
  const f = await interactiveFixture();
  const { password: _, ...read } = f.input;
  expect(
    (await f.driver.consoleCredentials({ ...read, mode: "inspect" })).status,
  ).toBe("not_applied");
  expect(f.applies).toBe(0);
  await expect(
    f.driver.consoleCredentials({
      ...f.input,
      expiresAt: new Date(0).toISOString(),
    }),
  ).rejects.toThrow();
  await expect(
    f.driver.consoleCredentials({
      ...f.input,
      identity: { ...identity, purpose: "validation" },
    }),
  ).rejects.toThrow();
  await expect(
    f.driver.consoleCredentials({
      ...f.input,
      password: "different".repeat(6),
    }),
  ).rejects.toThrow("material mismatch");
  await f.driver.destroy(cleanup);
  await expect(f.driver.consoleCredentials(f.input)).rejects.toThrow();
  expect(f.applies).toBe(0);
});

it("distinguishes graceful shutdown and power-off and restarts only the original Hyper-V VM", async () => {
  const f = await fixture();
  await f.driver.reconcile(request());
  const target = vm(f.native).id;
  expect(
    await f.driver.power(identity, "unrelated", "forceShutdown"),
  ).toMatchObject({ presence: "unknown" });
  expect(count(f.native, "stop")).toBe(0);
  for (const action of [
    "shutdown",
    "wake",
    "restart",
    "forceRestart",
    "forceShutdown",
    "wake",
  ] as const) {
    const state =
      action === "shutdown" || action === "forceShutdown"
        ? "stopped"
        : "running";
    expect(
      await withCommandDeadline(Date.now() + 60_000, () =>
        f.driver.power(identity, target, action),
      ),
    ).toMatchObject({
      presence: "present",
      vm: { id: target, state },
    });
  }
  expect(count(f.native, "shutdown")).toBe(2);
  expect(count(f.native, "stop")).toBe(2);
  const shutdownCalls = f.native.calls.filter(
    ({ command }) => command.action === "shutdown",
  );
  expect(shutdownCalls).toHaveLength(2);
  for (const { timeout } of shutdownCalls) {
    expect(timeout).toBeGreaterThan(40_000);
    expect(timeout).toBeLessThanOrEqual(60_000);
  }
  expect(
    f.native.calls
      .filter(({ command }) => command.action === "stop")
      .map(({ timeout }) => timeout),
  ).toEqual([15_000, 15_000]);
  expect(count(f.native, "import")).toBe(1);
  expect(count(f.native, "remove")).toBe(0);
});
