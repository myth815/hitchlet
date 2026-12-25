import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { PACKAGE_DIRS, REPO_ROOT } from "./package-provenance.mjs";

const [packageName] = process.argv.slice(2);
const buildDirectories = {
  ...PACKAGE_DIRS,
  "@hitchlet/backend": "apps/backend",
  "@hitchlet/runtime-agent": "apps/runtime-agent",
  "@hitchlet/inventory": "packages/inventory",
  "@hitchlet/device-session": "packages/device-session",
  "@hitchlet/device-remote": "packages/device-remote",
  "@hitchlet/lease-remote": "packages/lease-remote",
  "@hitchlet/power-control": "packages/power-control",
  "@hitchlet/ticket-admission": "packages/ticket-admission",
  "@hitchlet/capacity": "packages/capacity",
  "@hitchlet/sqlite": "packages/sqlite",
};
const packageDirectory = buildDirectories[packageName];
if (!packageDirectory) {
  console.error("Usage: node scripts/clean-package-dist.mjs <package-name>");
  process.exitCode = 2;
} else {
  const expectedCwd = resolve(REPO_ROOT, packageDirectory);
  if (resolve(process.cwd()) !== expectedCwd) {
    console.error(
      `${packageName} dist cleanup must run from ${packageDirectory}`,
    );
    process.exitCode = 1;
  } else {
    rmSync(resolve(expectedCwd, "dist"), { recursive: true, force: true });
    rmSync(resolve(expectedCwd, "tsconfig.tsbuildinfo"), { force: true });
  }
}
