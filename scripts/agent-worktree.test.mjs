import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./agent-worktree.mjs", import.meta.url));
const edit =
  "diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n@@ -1,8 +1,9 @@\n first\n-old\n+new\n last\n";

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "hitchlet-agent-patch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "--quiet");
  await writeFile(join(cwd, "example.txt"), "first\nold\nlast\n");
  await writeFile(join(cwd, "another.txt"), "original\n");
  git("add", ".");
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-qm",
    "baseline",
  );
  await writeFile(join(cwd, "another.txt"), "already staged\n");
  git("add", "another.txt");
  await writeFile(join(cwd, "another.txt"), "unstaged on top\n");
  const apply = (patch) =>
    spawnSync(process.execPath, [entry, "apply-patch", patch], {
      cwd,
      encoding: "utf8",
    });
  return { cwd, git, apply };
}

test("a tracked edit recounts hunks and preserves every existing index entry", async (t) => {
  const { cwd, git, apply } = await fixture(t);
  const index = git("ls-files", "--stage");
  const result = apply(edit);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git("ls-files", "--stage"), index);
  assert.equal(
    await readFile(join(cwd, "example.txt"), "utf8"),
    "first\nnew\nlast\n",
  );
  assert.equal(
    await readFile(join(cwd, "another.txt"), "utf8"),
    "unstaged on top\n",
  );
  assert.equal(git("show", ":another.txt"), "already staged\n");
  assert.notEqual(apply(edit).status, 0, "stale context must still fail");
  assert.equal(git("ls-files", "--stage"), index);
});

test("a unified diff accepts a single closing marker and keeps literal hunk lines", async (t) => {
  const { cwd, apply } = await fixture(t);
  const file = join(cwd, "example.txt");
  const marker = "*** End Patch";
  const inline = "literal\u2028*** End Patch\u2028text";
  const original = [marker, "old", marker, "last", ""].join("\n");
  const diff = [
    "--- a/example.txt",
    "+++ b/example.txt",
    "@@ -1,4 +1,4 @@",
    " " + marker,
    "-old",
    "+" + inline,
    "-" + marker,
    " last",
    "+" + marker,
    "",
  ].join("\n");
  for (const ending of ["", "\n", "\r\n"]) {
    await writeFile(file, original);
    const result = apply("Index: example.txt\n" + diff + marker + ending);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      await readFile(file, "utf8"),
      [marker, inline, "last", marker, ""].join("\n"),
    );
  }
});

test("misplaced markers, other patch syntax and stale Git context cannot modify the worktree", async (t) => {
  const { cwd, apply, git } = await fixture(t);
  const index = git("ls-files", "--stage");
  const marker = "*** End Patch\n";
  for (const invalid of [
    edit.replace("+new\n", "+new\n" + marker),
    edit + marker + marker,
    "*** Begin Patch\n*** Update File: example.txt\n@@\n-old\n+new\n" + marker,
    edit.replace("-old\n", "-stale\n") + marker,
  ]) {
    assert.notEqual(apply(invalid).status, 0);
    assert.equal(
      await readFile(join(cwd, "example.txt"), "utf8"),
      "first\nold\nlast\n",
    );
    assert.equal(git("ls-files", "--stage"), index);
  }
});

test("a failed mixed patch can be corrected and marks only its actual new paths intent-to-add", async (t) => {
  const { cwd, git, apply } = await fixture(t);
  const initial = git("ls-files", "--stage");
  await writeFile(join(cwd, "unrelated.txt"), "other work\n");
  const add =
    "diff --git a/new path.txt b/new path.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new path.txt\n@@ -0,0 +1 @@\n+new file\n";
  assert.notEqual(apply(add + edit.replace("-old\n", "-stale\n")).status, 0);
  assert.equal(git("ls-files", "--stage"), initial);
  await assert.rejects(readFile(join(cwd, "new path.txt")), { code: "ENOENT" });
  assert.equal(
    await readFile(join(cwd, "example.txt"), "utf8"),
    "first\nold\nlast\n",
  );

  const retry = apply(add + edit);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(
    git("ls-files", "--stage", "--", "example.txt", "another.txt"),
    initial,
  );
  assert.equal(git("ls-files", "-z", "--", "new path.txt"), "new path.txt\0");
  assert.equal(
    git("show", ":new path.txt"),
    "",
    "new file contents remain unstaged",
  );
  assert.equal(await readFile(join(cwd, "new path.txt"), "utf8"), "new file\n");
  assert.equal(git("diff", "--cached", "--name-only"), "another.txt\n");
  assert.equal(git("ls-files", "--", "unrelated.txt"), "");

  const del =
    "diff --git a/example.txt b/example.txt\ndeleted file mode 100644\n--- a/example.txt\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-first\n-new\n-last\n";
  const beforeDelete = git("ls-files", "--stage");
  const deleted = apply(del);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.equal(
    git("ls-files", "--stage"),
    beforeDelete,
    "deletion belongs to the worktree",
  );
});

test("Git's quoted rename destination with a tab and a newline is kept as one path", async (t) => {
  const { cwd, git, apply } = await fixture(t);
  const renamed = "renamed\tentry\nname.txt";
  const quoted = '"renamed\\tentry\\nname.txt"';
  const patch =
    'diff --git a/example.txt "b/renamed\\tentry\\nname.txt"\nsimilarity index 100%\nrename from example.txt\nrename to ' +
    quoted +
    "\n";
  const index = git("ls-files", "--stage", "--", "example.txt", "another.txt");
  const result = apply(patch + "*** End Patch\n");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    git("ls-files", "--stage", "--", "example.txt", "another.txt"),
    index,
  );
  assert.equal(git("ls-files", "-z", "--", renamed), renamed + "\0");
  assert.equal(git("show", ":" + renamed), "");
  assert.equal(
    await readFile(join(cwd, renamed), "utf8"),
    "first\nold\nlast\n",
  );
  assert.equal(git("ls-files", "-z", "--others"), "");
});

test("failure to persist an intent tells the caller the working patch was applied", async (t) => {
  const { cwd, apply, git } = await fixture(t);
  const newPath = "locked.txt";
  const patch =
    "diff --git a/locked.txt b/locked.txt\nnew file mode 100644\n--- /dev/null\n+++ b/locked.txt\n@@ -0,0 +1 @@\n+written\n";
  const index = git("ls-files", "--stage");
  await writeFile(join(cwd, ".git", "index.lock"), "fixture lock");
  const result = apply(patch);
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Patch applied to the worktree; Git could not register the new files/,
  );
  assert.equal(git("ls-files", "--stage"), index);
  assert.equal(await readFile(join(cwd, newPath), "utf8"), "written\n");
});

test("find-feature checks the committed module's globs, keeps overlaps, and separates test commands from write sets", async (t) => {
  const { cwd, git } = await fixture(t);
  const folder = join(cwd, "apps/sample/.turbocli/features");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(cwd, "apps/sample/package.json"),
    JSON.stringify({
      name: "@sample/core",
      scripts: { verify: "vitest run test/x.test.ts" },
    }),
  );
  await writeFile(
    join(folder, "../project.json"),
    JSON.stringify({
      protocolVersion: "1.0",
      featureRoom: {
        scope: { tests: ["test/**"] },
        shared: ["test/shared.ts"],
      },
    }),
  );
  const declare = (name, tests, entries = []) =>
    writeFile(
      join(folder, name + ".json"),
      JSON.stringify({ id: name, writeSet: { tests }, testEntries: entries }),
    );
  await declare("broad", ["test/**/*.test.ts", "!test/skip.test.ts"]);
  await declare("specific", ["test/x.test.ts"]);
  await declare("hint", ["src/none.ts"], [{ script: "verify" }]);
  await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
  git("add", "apps", "pnpm-workspace.yaml");
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-qm",
    "feature declarations",
  );
  const head = git("rev-parse", "HEAD").trim();
  await declare("specific", ["test/not-this-file.ts"]);
  await declare("untracked", ["test/x.test.ts"]);
  const find = (file) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [entry, "find-feature", "apps/sample/" + file],
        { cwd, encoding: "utf8" },
      ),
    );
  const x = find("test/x.test.ts");
  assert.equal(x.revision, head);
  assert.deepEqual(x.module, {
    directory: "apps/sample",
    name: "@sample/core",
  });
  assert.deepEqual(
    x.matches.map((m) => [m.feature, m.rules[0].pattern]),
    [
      ["broad", "test/**/*.test.ts"],
      ["specific", "test/x.test.ts"],
    ],
  );
  assert.deepEqual(x.testReferences, [
    {
      feature: "hint",
      source: "apps/sample/.turbocli/features/hint.json",
      commands: ["vitest run test/x.test.ts"],
    },
  ]);
  assert.deepEqual(find("test/skip.test.ts").matches, []);
  assert.deepEqual(
    find("test/shared.ts").roomRules.map((x) => x.name),
    ["shared"],
  );
  assert.deepEqual(find("src/missing.ts").matches, []);
  await writeFile(join(folder, "broken.json"), "{");
  git("add", "apps/sample/.turbocli/features/broken.json");
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-qm",
    "damaged declaration",
  );
  const partial = find("test/x.test.ts");
  assert.equal(partial.matches.length, 2);
  assert.deepEqual(
    partial.unavailable.map((x) => x.source),
    ["apps/sample/.turbocli/features/broken.json"],
  );
});

test("find-feature follows the committed pnpm member set and reports conflicting identities across the whole module", async (t) => {
  const { cwd, git } = await fixture(t);
  const manifest = join(cwd, "pnpm-workspace.yaml");
  await writeFile(
    manifest,
    "members: &members\n  - 'apps/(included|excluded)'\n  - '!apps/excluded'\npackages: *members\n",
  );
  const moduleRoot = join(cwd, "apps/included");
  async function put(module, path, value) {
    const destination = join(cwd, module, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, JSON.stringify(value));
  }
  const declaration = (id, path, testEntries = []) => ({
    id,
    writeSet: { tests: [path] },
    testEntries,
  });
  for (const folder of [
    "apps/included",
    "apps/excluded",
    "apps/included/test/nested",
  ]) {
    await put(folder, "package.json", {
      name: folder.split("/").at(-1),
      version: "1.0.0",
    });
    await put(
      folder,
      ".turbocli/features/valid.json",
      declaration("valid", "test/**"),
    );
  }
  await put(
    "apps/included",
    ".turbocli/features/one.json",
    declaration("repeated", "test/x.ts"),
  );
  await put(
    "apps/included",
    ".turbocli/features/two.json",
    declaration("repeated", "test/y.ts"),
  );
  await put(
    "apps/included",
    ".turbocli/features/invalid.json",
    declaration("bad/id", "test/x.ts"),
  );
  await put(
    "apps/included",
    ".turbocli/features/invalid-entry.json",
    declaration("valid", "test/x.ts", [{ command: "test", script: "test" }]),
  );
  await put(
    "apps/included",
    ".turbocli/features/no-script.json",
    declaration("untested", "other/**", [{ script: "absent" }]),
  );
  git("add", "apps", "pnpm-workspace.yaml");
  git(
    "-c",
    "user.email=fixture@localhost",
    "-c",
    "user.name=fixture",
    "commit",
    "-qm",
    "member ownership",
  );
  await writeFile(manifest, "packages: ['apps/excluded']\n");
  await writeFile(join(moduleRoot, "package.json"), '{"name":"dirty"}\n');
  const find = (path) =>
    JSON.parse(
      execFileSync(process.execPath, [entry, "find-feature", path], {
        cwd,
        encoding: "utf8",
      }),
    );
  const owner = find("apps/included/test/x.ts");
  assert.deepEqual(owner.module, {
    name: "included",
    directory: "apps/included",
  });
  assert.deepEqual(
    owner.matches.map((x) => x.feature),
    ["valid"],
  );
  assert.deepEqual(
    owner.unavailable
      .map(({ source, error }) => [source.split("/").at(-1), error])
      .sort(),
    [
      ["invalid-entry.json", "feature_definition_invalid"],
      ["invalid.json", "feature_definition_invalid"],
      ["no-script.json", "feature_test_script_missing"],
      ["one.json", "feature_id_conflict"],
      ["project.json", "feature_room_scope_missing"],
      ["two.json", "feature_id_conflict"],
    ],
  );
  assert.deepEqual(find("apps/excluded/test/x.ts").matches, []);
  const nested = find("apps/included/test/nested/src/x.ts");
  assert.deepEqual(nested.module, owner.module);
  assert.deepEqual(
    nested.matches.map((x) => x.feature),
    ["valid"],
  );
});

test("nested YAML and JSON5 packages belong to their own module, including when the local parser cannot read its name", async (t) => {
  const { cwd, git } = await fixture(t);
  await writeFile(join(cwd, "pnpm-workspace.yaml"), 'packages: ["apps/**"]\n');
  const modules = [
    ["apps/outer", "package.json", '{"name":"outer"}'],
    ["apps/outer/y", "package.yaml", "name: nested-yaml"],
    ["apps/outer/j", "package.json5", '{"name":"nested-json5"}'],
    ["apps/outer/extended", "package.json5", "{name:'extended',}"],
  ];
  for (const [dir, manifest, body] of modules) {
    const folder = join(cwd, dir, ".turbocli/features");
    await mkdir(folder, { recursive: true });
    await writeFile(join(cwd, dir, manifest), body);
    await writeFile(
      join(folder, "f.json"),
      JSON.stringify({
        id: "owned",
        writeSet: { implementation: ["**"] },
        testEntries: [],
      }),
    );
  }
  git("add", "apps", "pnpm-workspace.yaml");
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-qm",
    "alternative manifests",
  );
  const find = (dir) =>
    JSON.parse(
      execFileSync(process.execPath, [entry, "find-feature", dir + "/x.ts"], {
        cwd,
        encoding: "utf8",
      }),
    );
  for (const [dir, name] of [
    ["apps/outer/y", "nested-yaml"],
    ["apps/outer/j", "nested-json5"],
  ]) {
    const found = find(dir);
    assert.deepEqual(found.module, { directory: dir, name });
    assert.deepEqual(
      found.matches.map((x) => x.source),
      [dir + "/.turbocli/features/f.json"],
    );
  }
  const unavailable = find("apps/outer/extended");
  assert.equal(unavailable.module, null);
  assert.deepEqual(unavailable.matches, []);
  assert.deepEqual(unavailable.unavailable, [
    {
      source: "apps/outer/extended/package.json5",
      error: "package_json5_unavailable",
    },
  ]);
});

test("a bare worker installs and builds the member dependency closure before running tests", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hitchlet-worker-package-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const member = "@hitchlet/contracts";
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({ packageManager: "pnpm@10.28.2" }),
  );
  const calls = join(cwd, "calls.jsonl");
  await writeFile(
    join(cwd, "npm"),
    [
      "#!" + process.execPath,
      'const fs=require("node:fs");',
      "const args=process.argv.slice(2);",
      'fs.appendFileSync(process.env.HITCHLET_TOOL_CALLS, JSON.stringify(args)+"\\n");',
      'if (process.env.FAIL_INSTALL && args.includes("install")) process.exit(19);',
      'if (process.env.FAIL_BUILD && args.includes("build")) process.exit(20);',
    ].join("\n"),
    { mode: 0o755 },
  );
  const env = { ...process.env, PATH: cwd, HITCHLET_TOOL_CALLS: calls };
  const invoke = (childEnv) =>
    spawnSync(process.execPath, [entry, "package-test", member], {
      cwd,
      env: childEnv,
      encoding: "utf8",
    });
  const readCalls = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const success = invoke(env);
  assert.equal(success.status, 0, success.stderr);
  const [install, build, test] = await readCalls();
  assert.ok(install.includes("--package=pnpm@10.28.2"));
  assert.ok(install.includes("--frozen-lockfile"));
  assert.equal(install[install.indexOf("--filter") + 1], member + "...");
  assert.deepEqual(build.slice(-5), [
    "--filter",
    member + "...",
    "--fail-if-no-match",
    "run",
    "build",
  ]);
  assert.deepEqual(test.slice(-5), [
    "--filter",
    member,
    "--fail-if-no-match",
    "run",
    "test",
  ]);
  assert.equal(invoke({ ...env, FAIL_INSTALL: "1" }).status, 19);
  assert.equal(invoke({ ...env, FAIL_BUILD: "1" }).status, 20);
  assert.deepEqual(await readCalls(), [
    install,
    build,
    test,
    install,
    install,
    build,
  ]);
});
