import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const drivers = fileURLToPath(new URL("../src/drivers/", import.meta.url));

it("only seeds a project guest, with a fixed local socket and no extra login rights", (context) => {
  const script = String.raw`
$ErrorActionPreference='Stop'
$hitchletProgram=Join-Path $env:GUEST_ASSETS 'hyperv-local.ps1'
. (Join-Path $env:GUEST_ASSETS 'hyperv-nocloud.ps1')
$r=@{spec=@{linuxBootstrap=@{account='worker'}}}
$ordinary=@{hostname='existing'}
Add-LinuxProjectSeed $ordinary
$r.spec.linuxProjectOwner='a'*64
$project=@{}
Add-LinuxProjectSeed $project
foreach($bad in @('root','user;id','user%I')) {
  $r.spec.linuxBootstrap.account=$bad
  try { Add-LinuxProjectSeed @{} } catch { if($_.Exception.Message -eq 'hyperv_linux_project_invalid'){continue};throw }
  throw 'unsafe account accepted'
}
@{ordinary=$ordinary;project=$project} | ConvertTo-Json -Depth 8 -Compress
`;
  const result = spawnSync(
    process.platform === "win32" ? "powershell.exe" : "pwsh",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", env: { ...process.env, GUEST_ASSETS: drivers } },
  );
  if (result.error && "code" in result.error && result.error.code === "ENOENT")
    context.skip();
  expect(result.status, result.stderr).toBe(0);
  const { ordinary, project } = JSON.parse(result.stdout);
  expect(ordinary).toEqual({ hostname: "existing" });
  const [helper, socket, service] = project.write_files;
  expect(helper.path).toBe("/usr/local/libexec/hitchlet-project.py");
  expect(helper.content).toBe(
    readFileSync(
      new URL("../src/drivers/hyperv-guest-project.py", import.meta.url),
      "utf8",
    ),
  );
  for (const file of project.write_files) {
    expect(file.owner).toBe("root:root");
    expect(file.permissions).toBe("0644");
  }
  expect(socket.content).toContain("ListenStream=/run/hitchlet-project.sock");
  expect(socket.content).toContain("SocketUser=worker");
  expect(socket.content).toContain("SocketMode=0600");
  expect(socket.content).toContain("Accept=yes");
  expect(service.content).toContain(
    "ExecStart=/usr/bin/python3 -I " +
      helper.path +
      " --serve worker " +
      "a".repeat(64),
  );
  expect(project.runcmd).toEqual([
    "/usr/bin/systemctl daemon-reload",
    "/usr/bin/systemctl enable --now hitchlet-project.socket",
  ]);
});

it.skipIf(process.platform === "win32")(
  "checks first use, identity and resolver on the actual Unix socket protocol",
  (context) => {
    const fixture = fileURLToPath(
      new URL("./fixtures/hyperv-guest-project.py", import.meta.url),
    );
    const result = spawnSync(
      process.env.PYTHON ?? "python3",
      ["-I", "-B", fixture],
      {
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
  },
);
