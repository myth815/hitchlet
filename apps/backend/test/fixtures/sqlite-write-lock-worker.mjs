import { registerHooks } from "node:module";

const workerUrl = new URL(
  "../../../../packages/sqlite/dist/worker.js",
  import.meta.url,
);
const hook = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== workerUrl.href) return loaded;
    if (loaded.source == null)
      throw new Error("SQLite test worker source unavailable");
    const source = Buffer.from(loaded.source).toString("utf8");
    return {
      ...loaded,
      // Exercise the production IMMEDIATE transactions with two real connections to this fixture database.
      source: replaceOnce(
        replaceOnce(
          source,
          '"locking_mode = EXCLUSIVE"',
          '"locking_mode = NORMAL"',
        ),
        'lockMode !== "exclusive"',
        'lockMode !== "normal"',
      ),
    };
  },
});
try {
  await import(workerUrl.href);
} finally {
  hook.deregister();
}

/**
 * Replaces exactly one documented fixture seam.
 * @param {string} source - Compiled runtime worker source.
 * @param {string} needle - The production setting checked by the fixture.
 * @param {string} replacement - The equivalent setting permitting competing test connections.
 * @returns {string} The worker source with the fixture setting.
 */
function replaceOnce(source, needle, replacement) {
  const start = source.indexOf(needle);
  if (start < 0 || source.lastIndexOf(needle) !== start) {
    throw new Error(
      `SQLite write-lock test fixture could not locate ${needle}`,
    );
  }
  return source.replace(needle, replacement);
}
