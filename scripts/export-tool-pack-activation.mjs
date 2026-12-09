import { readFile, writeFile } from "node:fs/promises";

const [, , destination] = process.argv;
if (!destination)
  throw new Error("Supply the toolpacks builder/tool-pack-activation.ts path");
const source = new URL(
  "../packages/contracts/src/tool-pack-activation.ts",
  import.meta.url,
);
await writeFile(
  destination,
  "// Generated from Hitchlet by scripts/export-tool-pack-activation.mjs.\n" +
    (await readFile(source, "utf8")),
);
