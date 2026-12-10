import { readFile, writeFile } from "node:fs/promises";

const workspace = new URL("../", import.meta.url);
function section(source, name) {
  const declaration = "export const " + name;
  const start = source.indexOf(declaration);
  if (start < 0) throw Error("Missing legacy cleanup program");
  const next = source.indexOf("export const ", start + declaration.length);
  const entry = source.slice(start, next < 0 ? undefined : next);
  return [...entry.matchAll(/String\.raw`([\s\S]*?)`/g)].map((item) => item[1]);
}

for (const { name, extension } of [
  { name: "unix", extension: "sh" },
  { name: "windows", extension: "ps1" },
]) {
  const source = await readFile(
    new URL(
      "packages/provider-ssh/src/enrollment-" + name + "-ownership.ts",
      workspace,
    ),
    "utf8",
  );
  const [before, after] = section(source, name + "Cleanup");
  const [ownership] = section(source, name + "Ownership");
  if (!before || !after || !ownership)
    throw Error("Unexpected legacy cleanup source");
  const frame =
    name === "unix"
      ? after.replace(
          /\nclean_local_account\s*$/,
          `
if [ ! -f "$manifest" ] || { [ "$(field username)" = "$expected_user" ] &&
  [ "$(field principal)" = "$expected_principal" ] && [ "$(field marker)" = "$expected_marker" ]; }; then
  clean_local_account
fi
while IFS='|' read -r old_user old_platform old_principal old_marker old_key; do
  if [ -f "$grant" ] && grep -Fxq "$old_key" "$grant"; then exit 4; fi
  if [ -n "$(principal "$old_user")" ]; then
    home=$(account_home "$old_user")
    case "$home" in /*) ;; *) exit 4 ;; esac
    [ ! -L "$home" ] && [ ! -L "$home/.ssh" ] && [ ! -L "$home/.ssh/authorized_keys" ] || exit 4
    if [ -f "$home/.ssh/authorized_keys" ] && grep -Fq "$old_key" "$home/.ssh/authorized_keys"; then exit 4; fi
  fi
done <<HITCHLET_VERIFY_KEYS
$history
HITCHLET_VERIFY_KEYS
if [ -n "$(principal "$expected_user")" ]; then printf '%s\\n' HITCHLET_SSH_PRESERVED
else printf '%s\\n' HITCHLET_SSH_COMPLETED; fi
`,
        )
      : after.replace(
          /\nRemove-ManagedAccount\r?\n/,
          `
$saved = if (Test-Path -LiteralPath $manifest) { Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json }
if (!$saved -or ($saved.username -eq $expectedUser -and $saved.principal -eq $expectedPrincipal -and $saved.marker -eq $expectedMarker)) {
  Remove-ManagedAccount
}
foreach ($line in ($history -split '\\r?\\n')) {
  $old = $line -split '\\|',5
  $oldPath = Join-Path $sshRoot "hitchlet-$($old[3])-authorized_keys"
  if ((Test-Path -LiteralPath $oldPath) -and ([IO.File]::ReadAllText($oldPath).Contains($old[4]))) { throw "Old SSH key remains" }
  if ((Test-Path -LiteralPath $grant) -and ([IO.File]::ReadAllText($grant).Trim() -eq $old[4])) { throw "Old Controller grant remains" }
}
if (Get-LocalUser -Name $expectedUser -ErrorAction SilentlyContinue) { Write-Output HITCHLET_SSH_PRESERVED }
else { Write-Output HITCHLET_SSH_COMPLETED }
`,
        );
  if (frame === after)
    throw Error("Missing cleanup point for exact account fencing");
  const output = new URL(
    "apps/device-agent/legacy_ssh_cleanup." + extension,
    workspace,
  );
  const program = [before, ownership, frame].join("").trim() + "\n";
  if (process.argv.includes("--check")) {
    if (program !== (await readFile(output, "utf8")))
      throw Error("Legacy SSH device cleanup is out of date");
  } else await writeFile(output, program);
}
