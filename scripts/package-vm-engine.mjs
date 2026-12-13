import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  link,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { packageRuntime } from "./package-runtime.mjs";

const [provider, directory, nodeBinary, tartBundle] = process.argv.slice(2);
if (
  !["hyperv", "tart"].includes(provider) ||
  !directory ||
  !nodeBinary ||
  (provider !== "tart" && tartBundle)
)
  throw Error(
    "Usage: node scripts/package-vm-engine.mjs <hyperv|tart> <Controller assets dir> <Node 24 binary> [signed Tart.app bundle]",
  );
const platforms = { hyperv: "windows", tart: "darwin" };

async function verifyPlatform(filename, platform) {
  const handle = await open(filename);
  try {
    const header = Buffer.alloc(64);
    if ((await handle.read(header)).bytesRead < 64)
      throw Error("Truncated executable");
    if (
      platform === "darwin" &&
      header.readUInt32LE(0) === 0xfeedfacf &&
      header.readUInt32LE(4) === 0x0100000c
    )
      return;
    if (platform === "windows" && header.toString("ascii", 0, 2) === "MZ") {
      const signature = Buffer.alloc(6);
      await handle.read(
        signature,
        0,
        signature.length,
        header.readUInt32LE(60),
      );
      if (
        signature.readUInt32LE(0) === 0x4550 &&
        signature.readUInt16LE(4) === 0x8664
      )
        return;
    }
    throw Error(
      "Executable architecture does not match the selected VM engine",
    );
  } finally {
    await handle.close();
  }
}

async function publish(filename, extension) {
  const temporary = join(destination, ".asset-" + randomUUID());
  await copyFile(filename, temporary);
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(temporary)) hash.update(chunk);
    const digest = hash.digest("hex");
    const { size: bytes } = await stat(temporary);
    if (bytes < 1 || bytes > 512 * 1024 * 1024)
      throw Error("Unsupported VM engine asset size");
    await link(temporary, join(destination, digest + extension)).catch(
      (error) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
    return { digest, bytes };
  } finally {
    await rm(temporary);
  }
}

await verifyPlatform(nodeBinary, platforms[provider]);
if (tartBundle) {
  if (!(await stat(join(tartBundle, "Contents", "MacOS", "tart"))).isFile())
    throw Error("Expected the vendor Tart application bundle");
  execFileSync("/usr/bin/codesign", [
    "--verify",
    "--strict",
    "--deep",
    resolve(tartBundle),
  ]);
}
const destination = resolve(directory, provider);
await mkdir(destination, { recursive: true });
const stage = await mkdtemp(join(tmpdir(), "hitchlet-vm-engine-"));
try {
  const runtime = join(stage, "runtime");
  await packageRuntime(runtime);
  const executable = join(runtime, provider === "hyperv" ? "node.exe" : "node");
  await copyFile(nodeBinary, executable);
  await chmod(executable, 0o755);
  const archive = join(stage, "runtime.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", runtime, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const manifest = { runtime: await publish(archive, ".tar.gz") };
  if (tartBundle) {
    const bundle = join(stage, "tart.app");
    await cp(tartBundle, bundle, { recursive: true, preserveTimestamps: true });
    const tartArchive = join(stage, "tart.tar.gz");
    execFileSync("tar", ["-czf", tartArchive, "-C", stage, "tart.app"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    manifest.tart = {
      ...(await publish(tartArchive, ".tart")),
      format: "bundle",
    };
  }
  const file = join(destination, ".release-" + randomUUID());
  await writeFile(file, JSON.stringify(manifest, null, 2) + "\n", {
    flag: "wx",
  });
  await rename(file, join(destination, "release.json"));
  console.log(JSON.stringify(manifest));
} finally {
  await rm(stage, { recursive: true, force: true });
}
