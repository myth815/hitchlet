import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
await copyFile(
  resolve("src/drivers/tart-guest-bootstrap.cjs"),
  resolve("dist/drivers/tart-guest-bootstrap.cjs"),
);

await copyFile(
  resolve("src/drivers/hyperv-local.ps1"),
  resolve("dist/drivers/hyperv-local.ps1"),
);

for (const file of [
  "tart-guest-project.cjs",
  "tart-usernet.py",
  "hyperv-inspect-worker.ps1",
  "hyperv-nocloud.ps1",
  "hyperv-checkout.ps1",
  "hyperv-retained-content.ps1",
  "hyperv-vhdx-header.cs",
  "hyperv-workspace-gpt.cs",
  "hyperv-linux-workspaces.py",
  "hyperv-windows-workspaces.ps1",
  "hyperv-guest-project.py",
  "hyperv-powershell-direct.ps1",
  "hyperv-guest-pwsh.ps1",
  "hyperv-windows-first-boot.ps1",
  "hyperv-standby-lock.ps1",
  "hyperv-standby-guest-worker.ps1",
  "hyperv-windows-guest.ps1",
  "hyperv-windows-interactive.ps1",
]) {
  await copyFile(resolve("src/drivers", file), resolve("dist/drivers", file));
}
